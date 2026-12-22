import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { crc32 } from 'node:zlib'
import { skillEntry } from '@modelcontextprotocol/server/ext/skills'
import { type Plugin, runnerImport } from 'vite'
import type { OperationDef } from '../src/server/registry'

const root = 'skills/quark-drive'
export function operationTable(ops: OperationDef[]) {
  const rows = [
    '# Operations / 操作',
    '',
    'Use /api/v1 as the REST prefix. See /openapi.json for schemas. REST 路径前加 /api/v1，参数格式见 /openapi.json。',
    '',
    '| ID | REST | MCP | Scope / 权限 | Inputs / 参数 |',
    '|---|---|---|---|---|',
  ]
  for (const op of ops) {
    const mcp = 'tool' in op.mcp ? `${op.mcp.tool}.${op.mcp.action}` : 'REST only'
    const keys = Object.keys(op.input.shape)
    if (op.confirm) keys.push('confirmationId')
    rows.push(
      ['', op.id, `${op.rest.method} ${op.rest.path}`, mcp, op.scope, keys.join(', '), '']
        .join(' | ')
        .trim(),
    )
  }
  return `${rows.join('\n')}\n`
}

// ZIP32, stored, UTF-8, fixed DOS date. No host paths, permissions or timestamps.
function archive(files: Record<string, string>) {
  const local: Buffer[] = [],
    central: Buffer[] = []
  let offset = 0
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(`quark-drive/${path}`),
      data = Buffer.from(text)
    const h = Buffer.alloc(30),
      c = Buffer.alloc(46)
    h.writeUInt32LE(0x04034b50)
    h.writeUInt16LE(20, 4)
    h.writeUInt16LE(0x800, 6)
    h.writeUInt16LE(33, 12)
    h.writeUInt32LE(crc32(data), 14)
    h.writeUInt32LE(data.length, 18)
    h.writeUInt32LE(data.length, 22)
    h.writeUInt16LE(name.length, 26)
    c.writeUInt32LE(0x02014b50)
    c.writeUInt16LE(20, 4)
    h.copy(c, 6, 4)
    c.writeUInt32LE(offset, 42)
    local.push(h, name, data)
    central.push(c, name)
    offset += h.length + name.length + data.length
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(local.length / 3, 8)
  end.writeUInt16LE(local.length / 3, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

export async function publish(ops: OperationDef[], watch?: (path: string) => void) {
  const files: Record<string, string> = {}
  const paths = ['SKILL.md']
  for (const dir of ['references', 'scripts']) {
    const folder = resolve(root, dir)
    watch?.(folder)
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      if (item.isFile() && /^[a-z0-9_-]+\.(md|py)$/.test(item.name))
        paths.push(`${dir}/${item.name}`)
    }
  }
  for (const path of paths.sort()) {
    const source = resolve(root, path)
    watch?.(source)
    files[path] = readFileSync(source, 'utf8').replace(/\r\n?/g, '\n')
  }
  files['references/operations.md'] = operationTable(ops)
  const entry = await skillEntry('quark-drive', files)
  const bytes = archive(files)
  return {
    files,
    entry,
    zip: bytes.toString('base64'),
    etag: `"${createHash('sha256').update(bytes).digest('hex')}"`,
  }
}
export function buildSkills(): Plugin {
  return {
    name: 'build-skills',
    async transform(_, id) {
      if (!id.endsWith('/src/server/mcp/skills-data.ts')) return
      const { module } = await runnerImport<typeof import('../src/server/registry')>(
        './src/server/registry/index.ts',
      )
      this.addWatchFile(resolve('src/server/domain'))
      const data = await publish(module.operations, (path) => this.addWatchFile(path))
      return `export const published=${JSON.stringify(data)}`
    },
  }
}
