import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const dir = mkdtempSync(join(tmpdir(), 'reference-'))
const token = `qdm_${randomBytes(32).toString('base64url')}`
const digest = createHash('sha256').update(token).digest('hex')
const cli = 'node_modules/wrangler/bin/wrangler.js'
const config = ['-c', 'dist/server/wrangler.json', '--persist-to', dir, '--local']
const origin = 'http://127.0.0.1:5817'
const opts = { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'ignore' }
const d1 = (args) => execFileSync(process.execPath, [cli, 'd1', ...args, ...config], opts)
let browser, server
try {
  d1(['migrations', 'apply', 'DB'])
  const file = join(dir, 'fixture.sql')
  writeFileSync(
    file,
    `INSERT INTO personal_tokens(id,name,digest,last_four,scopes,created_at,expires_at) VALUES('test','test','${digest}','test','["drive.read"]',${Date.now()},${Date.now() + 600000});`,
  )
  d1(['execute', 'DB', '--file', file])
  const vars = join(dir, '.dev.vars')
  writeFileSync(vars, `BETTER_AUTH_SECRET=${randomBytes(32).toString('hex')}`)
  server = spawn(
    process.execPath,
    [
      cli,
      'dev',
      ...config,
      '--env-file',
      vars,
      '--ip',
      '127.0.0.1',
      '--port',
      '5817',
      '--inspector-port',
      '9617',
    ],
    opts,
  )
  for (let i = 0; i < 100; ++i) {
    if (server.exitCode !== null) throw Error('Local worker stopped')
    if (
      await fetch(`${origin}/healthz`)
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    await new Promise((r) => setTimeout(r, 150))
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  for (const [locale, colorScheme] of [
    ['en', 'light'],
    ['zh-CN', 'dark'],
  ]) {
    const page = await browser.newPage({ locale, colorScheme })
    page.setDefaultTimeout(9000)
    const paths = [],
      external = [],
      errors = []
    await page.route('**/*', (route) => {
      const u = new URL(route.request().url())
      if (u.origin !== origin) {
        external.push(u.hostname)
        return route.abort()
      }
      paths.push(u.pathname)
      return route.continue()
    })
    page.on('console', (m) => {
      if (m.type() === 'error' || m.text().includes(token)) errors.push(m.type())
    })
    page.on('pageerror', (e) => errors.push(e.name))
    await page.goto(`${origin}/reference`)
    await page.locator('input[type=text]').first().fill(token)
    await page.locator('input[type=text]').first().blur()
    await page
      .getByRole('button', { name: /test request|测试请求/i })
      .first()
      .click()
    const outcome = page.waitForResponse((r) => r.url() === `${origin}/api/v1/account/status`)
    await page
      .getByRole('button', { name: /send request|发送请求/i })
      .last()
      .click()
    const r = await outcome
    assert.equal(r.status(), 200)
    assert.ok(r.request().headers().authorization === `Bearer ${token}`)
    assert.equal((await r.json()).data.phase, 'disconnected')
    assert.ok(
      await page
        .locator('body')
        .evaluate((el, mode) => el.classList.contains(`${mode}-mode`), colorScheme),
    )
    assert.equal(await page.locator('html').getAttribute('lang'), locale)
    await page.reload()
    assert.ok((await page.locator('input[type=text]').first().inputValue()) === '')
    assert.deepEqual(
      await page.evaluate(async () => [
        localStorage.length,
        sessionStorage.length,
        (await indexedDB.databases()).length,
        (await caches.keys()).length,
      ]),
      [0, 0, 0, 0],
    )
    assert.equal((await page.context().cookies()).length, 0)
    assert.equal(external.length, 0)
    assert.equal(errors.length, 0)
    console.info(
      locale,
      colorScheme,
      '200, no external requests or stored state',
      Array.from(new Set(paths)),
    )
  }
} finally {
  await browser?.close()
  server?.kill()
  rmSync(dir, { force: true, recursive: true, maxRetries: 10 })
}
