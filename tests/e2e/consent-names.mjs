// Run with node tests/e2e/consent-names.mjs after the production build.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { request } from 'node:https'
import { resolve } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { toJSON } from 'seroval'
import { unstable_splitSqlQuery } from 'wrangler'
import { chromium } from 'playwright'

const root = resolve('dist/server')
const config = JSON.parse(readFileSync(`${root}/wrangler.json`, 'utf8'))
const origin = 'https://drive.fixture.workers.dev'
const host = new URL(origin).host
const mf = new Miniflare(
  convertV4MiniflareOptions({
    host: '127.0.0.1',
    port: 0,
    https: true,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    modulesRoot: root,
    modules: [
      'index.js',
      ...readdirSync(`${root}/assets`)
        .filter((name) => name.endsWith('.js'))
        .map((name) => `assets/${name}`),
    ].map((path) => ({ type: 'ESModule', path: resolve(root, path) })),
    bindings: { BETTER_AUTH_SECRET: randomUUID() + randomUUID() },
    d1Databases: ['DB'],
    durableObjects: {
      ACCOUNT: { className: 'AccountObject', useSQLite: true },
      JOBS: { className: 'JobObject', useSQLite: true },
    },
    outboundService: () => new Response(null, { status: 503 }),
  }),
)
try {
  const { port } = await mf.ready
  const db = await mf.getD1Database('DB')
  for (const file of readdirSync('migrations')
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    const statements = unstable_splitSqlQuery(readFileSync(`migrations/${file}`, 'utf8'))
    await db.batch(statements.map((sql) => db.prepare(sql)))
  }
  // Only this ephemeral loopback socket uses Miniflare's self-signed certificate.
  const send = (path, data, cookie = '', rpc = false) =>
    new Promise((ok, fail) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          agent: false,
          rejectUnauthorized: false,
          method: data ? 'POST' : 'GET',
          headers: {
            host,
            origin,
            cookie,
            'content-type': 'application/json',
            ...(rpc ? { 'x-tsr-serverfn': 'true' } : {}),
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('error', fail)
          res.on('end', () =>
            ok({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          )
        },
      )
      req.on('error', fail)
      req.setTimeout(10000, () => req.destroy(new Error('Local request timed out')))
      req.end(JSON.stringify(data))
    })
  const resolver = readdirSync(`${root}/assets`).find((name) => name.includes('server-fn-resolver'))
  const claim = readFileSync(`${root}/assets/${resolver}`, 'utf8').match(
    /"([a-f0-9]+)":\s*\{\s*functionName: "claimOwner_createServerFn_handler"/,
  )?.[1]
  assert.ok(claim)
  const owner = { email: 'wire@example.org', password: randomUUID() }
  const setup = await send(`/_serverFn/${claim}`, toJSON({ data: owner }), '', true)
  assert.equal(setup.status, 200)
  assert.ok(setup.body.includes('created'))
  async function login(cookie) {
    const res = await send('/api/auth/sign-in/email', owner, cookie)
    assert.equal(res.status, 200)
    const header = res.headers['set-cookie']?.find((line) =>
      line.split('=')[0].endsWith('session_token'),
    )
    assert.ok(header)
    const flags = header.toLowerCase().split(/;\s*/).slice(1)
    for (const flag of ['secure', 'httponly', 'samesite=lax', 'path=/'])
      assert.ok(flags.includes(flag))
    assert.ok(!flags.some((flag) => flag.startsWith('domain=')))
    return header.split(';')[0]
  }
  const cookie = await login()
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' })
    // Fetch signed consent pages only in the fixture. Keep their queries out of browser history and logs.
    let html = ''
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      if (route.request().isNavigationRequest())
        return route.fulfill({ body: html, contentType: 'text/html; charset=utf-8' })
      if (/^\/assets\/[\w.-]+\.(css|woff2)$/.test(url.pathname))
        return route.fulfill({ path: resolve('dist/client', url.pathname.slice(1)) })
      return route.abort()
    })
    async function render(path) {
      const response = await send(path, undefined, cookie)
      assert.equal(response.status, 200)
      assert.equal(response.headers['x-frame-options'], 'DENY')
      assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/)
      assert.match(response.headers['cache-control'], /no-store/)
      html = response.body
      await page.goto(origin + path.split('?')[0])
      await page.evaluate(() => document.fonts.ready.then(() => true))
    }
    const callback = new URL('https://client.example.org/callback')
    const names = [
      ['markup', '<b>Photo</b>'],
      ['quotes', `"Photo" 'Album'`],
      ['lines', 'Photo\r\nAlbum', 'Photo Album'],
      ['rtl', 'Photo\u202eAlbum', 'Photo Album'],
      ['zero', 'Photo\u200b\u200dAlbum', 'Photo Album'],
      ['oversize', 'X'.repeat(10000)],
    ]
    const clients = async () =>
      JSON.stringify((await db.prepare('SELECT * FROM oauthClient ORDER BY id').all()).results)
    for (const [label, name, expected = name] of names) {
      const before = await clients()
      const client = await send('/api/auth/oauth2/register', {
        client_name: name,
        redirect_uris: [callback.href],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      })
      if (client.status === 400 || client.status === 413) {
        assert.ok((await clients()) === before)
        console.log(label, 'registration refused')
        continue
      }
      assert.equal(client.status, 201)
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: JSON.parse(client.body).client_id,
        redirect_uri: callback.href,
        scope: 'drive.read',
        resource: `${origin}/mcp`,
        state: randomUUID(),
        prompt: 'consent',
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256')
          .update(randomUUID() + randomUUID())
          .digest('base64url'),
      })
      const auth = await send(`/api/auth/oauth2/authorize?${query}`, undefined, cookie)
      assert.equal(auth.status, 302)
      const location = new URL(auth.headers.location, origin)
      assert.ok(location.origin === origin && location.pathname === '/consent')
      const registered = await clients()
      await render(location.pathname + location.search)
      assert.ok((await clients()) === registered)
      for (const [device, width, height] of [
        ['desktop', 1200, 900],
        ['phone', 375, 812],
      ]) {
        await page.setViewportSize({ width, height })
        await page.evaluate(() => document.fonts.ready.then(() => true))
        await page.screenshot({
          path: resolve(
            process.env.CONSENT_SHOTS || 'test-results',
            `consent-name-${label}-${device}.png`,
          ),
          fullPage: true,
        })
        assert.equal(await page.locator('h1 b').count(), 0)
        assert.ok((await page.locator('h1').innerText()).includes(expected), label)
        for (const text of ['Name not verified', callback.host]) {
          const target = page.getByText(text, { exact: true })
          assert.ok(await target.isVisible(), label)
          const rect = await target.boundingBox()
          assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width, label)
        }
      }
      console.log(label, 'rendered')
    }
    const files = [
      '"June".txt',
      'a\rb.txt',
      'c\nd.txt',
      'e\0f.txt',
      '../report.txt',
      '旅行.txt',
      '<b>Photo</b>',
    ]
    const now = Date.now()
    await db.batch(
      files.map((name) => {
        const id = randomUUID()
        const details = {
          id,
          name,
          direction: 'download',
          size: 3,
          status: 'completed',
          directory: false,
          transferred: 3,
          createdAt: now,
          updatedAt: now,
        }
        return db
          .prepare(
            "INSERT INTO transfers(id,principal,direction,name,status,size,transferred,created_at,updated_at,details) VALUES(?,'fixture','download',?,'completed',3,3,?,?,?)",
          )
          .bind(id, name, now, now, JSON.stringify(details))
      }),
    )
    const records = async () =>
      JSON.stringify((await db.prepare('SELECT * FROM transfers ORDER BY id').all()).results)
    const before = await records()
    await render(`/transfers?id=${encodeURIComponent('<b>Photo</b>')}`)
    assert.equal(await page.locator('main b').filter({ hasText: 'Photo' }).count(), 0)
    await render('/transfers')
    const shown = await page.locator('.file strong').allTextContents()
    for (const name of files)
      assert.ok(shown.includes(name.replaceAll('\r', '\n').replaceAll('\0', '')), name)
    assert.equal(await page.locator('.file b').count(), 0)
    assert.ok((await records()) === before)
    await render(`/apps/${encodeURIComponent('<b>Photo')}`)
    assert.equal(await page.locator('b').filter({ hasText: 'Photo' }).count(), 0)
    console.log('Transfer names and route text passed')
  } finally {
    await browser.close()
  }
} finally {
  await mf.dispose()
}
