import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('publication scanning rejects staged and untracked samples without displaying their contents', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'publication-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' })
  const put = (name: string, data: string) => writeFileSync(join(cwd, name), data)
  const scan = () =>
    spawnSync(process.execPath, ['scripts/verify-publish.mjs'], { cwd, encoding: 'utf8' })
  try {
    git('init', '-q')
    mkdirSync(join(cwd, 'scripts'))
    mkdirSync(join(cwd, 'src/server/quark'), { recursive: true })
    copyFileSync('scripts/verify-publish.mjs', join(cwd, 'scripts/verify-publish.mjs'))
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID())
    put(
      'src/server/quark/bundled.server.ts',
      'export const bundled=' +
        JSON.stringify({ signKey: ids[0], clientId: ids[1], deviceId: ids[2] }),
    )
    expect(scan().status).toBe(0)
    const cases = [
      ['internal material', ['do', 'cs', '/private.md'].join('')],
      ['internal material', ['.orches', 'trator', '/notes'].join('')],
      ['vendor package or code', 'quarkcloud' + 'drive-0.0.0.zip'],
      ['vendor package or code', 'hash-worker' + '.cjs'],
      ['credential', `qdm_${'x'.repeat(43)}`],
      ['credential', `Bearer ${'b'.repeat(36)}`],
      ['private key', ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ')],
      ['email', 'sample' + '@' + 'mail.com'],
      ['machine path', ['C:', 'Users', 'sample', 'file'].join(String.fromCharCode(92))],
      ['machine path', ['', 'home', 'sample', 'source'].join('/')],
      ...ids.map((id) => ['app identifier', id]),
    ]
    for (const [i, [, value]] of cases.entries()) put(`sample${i}`, value)
    git('add', 'sample0')
    put('sample0', 'clean')
    const result = scan()
    expect(result.status).toBe(1)
    for (const [i, [label, value]] of cases.entries()) {
      expect(result.stderr).toContain(`sample${i} (${label})`)
      expect(result.stderr.includes(value)).toBe(false)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 4 })
  }
})
