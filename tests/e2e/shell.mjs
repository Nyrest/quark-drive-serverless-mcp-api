import { spawn } from 'node:child_process'
import {
  readFileSync,
  cpSync,
  realpathSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
async function group(lang, port) {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'drive-ui-')))
  try {
    for (const item of [
      'package.json',
      'wrangler.jsonc',
      'tsconfig.json',
      'vite.config.ts',
      'scripts',
      'skills',
      'migrations',
      'tests/e2e',
      'src',
    ])
      cpSync(item, join(cwd, item), { recursive: true })
    // The default Worker inspector port would race between browser groups.
    const config = join(cwd, 'vite.config.ts')
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace('cloudflare({', 'cloudflare({ inspectorPort:false,'),
    )
    symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'junction')
    writeFileSync(join(cwd, '.dev.vars'), `BETTER_AUTH_SECRET=${randomUUID()}${randomUUID()}`)
    function run(args, quiet = false) {
      return new Promise((resolve, reject) =>
        spawn(process.execPath, args, {
          cwd,
          stdio: quiet ? 'ignore' : 'inherit',
          env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
        })
          .on('error', reject)
          .on('exit', (code) => (code ? reject(Error(`${lang} exit ${code}`)) : resolve())),
      )
    }
    await run(
      ['node_modules/wrangler/bin/wrangler.js', 'd1', 'migrations', 'apply', 'DB', '--local'],
      true,
    )
    await run(['tests/e2e/flow.mjs', lang, String(port)])
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 4 })
  }
}
const base = process.env.UI_SWAP ? 5370 : 5372
const results = await Promise.allSettled([group('en', base), group('zh', base + 1)])
for (const r of results) if (r.status === 'rejected') throw r.reason
