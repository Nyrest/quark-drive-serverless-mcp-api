import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { publish } from '../../scripts/build-skills'
import { published } from '../../src/server/mcp/skills-data'
import { operations } from '../../src/server/registry'

test('the normalized Skill archive is reproducible and covers every registry operation', async () => {
  const { files, entry, zip, etag } = published
  expect(entry.frontmatter.metadata).toMatchObject({ version: '1.0.8' })
  expect(await publish(operations)).toEqual(published)
  const table = files['references/operations.md']
  for (const op of operations) expect(table).toContain(`| ${op.id} |`)
  expect(entry.resources).toHaveLength(Object.keys(files).length)
  const bytes = Buffer.from(zip, 'base64')
  expect(etag).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`)
  for (const [path, text] of Object.entries(files)) {
    expect(text).not.toContain('\r')
    expect(entry.resources).toContainEqual({
      uri: `skill://quark-drive/${path}`,
      size: Buffer.byteLength(text),
      digest: `sha256:${createHash('sha256').update(text).digest('hex')}`,
    })
  }
  const result = spawnSync(
    process.env.PYTHON || 'python',
    [
      '-c',
      `import io,sys,json,zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    assert z.testzip() is None
    assert all(p.startswith("quark-drive/") for p in z.namelist())
    print(json.dumps({p[12:]:z.read(p).decode("utf8") for p in z.namelist()}))`,
    ],
    { input: bytes },
  )
  expect(result.status).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual(files)
})
