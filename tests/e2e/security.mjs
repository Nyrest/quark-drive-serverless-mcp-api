// Run with node tests/e2e/security.mjs after the production build.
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
  const first = await login()
  const second = await login(first)
  assert.ok(second !== first)
  const status = async (cookie) =>
    JSON.parse((await send('/api/auth/get-session', undefined, cookie)).body)
  assert.ok((await status(second))?.session?.id)
  assert.equal((await send('/api/auth/sign-out', {}, second)).status, 200)
  assert.ok((await status(second)) === null)
  console.log('Local HTTPS session checks passed')
  if (process.env.CONSENT_SHOTS) {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    try {
      const page = await browser.newPage({
        locale: 'en-US',
        viewport: { width: 1100, height: 840 },
      })
      const callback = new URL('https://client.example.org/callback')
      const names = [
        ['unicode', 'Travel “旅行” & Photos'],
        ['long', 'Photo library '.repeat(9).trim()],
      ]
      const warningMissing = []
      for (const [label, name] of names) {
        const client = await send('/api/auth/oauth2/register', {
          client_name: name,
          redirect_uris: [callback.href],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
        })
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
        const auth = await send(`/api/auth/oauth2/authorize?${query}`, undefined, first)
        assert.equal(auth.status, 302)
        const location = new URL(auth.headers.location, origin)
        assert.ok(location.origin === origin && location.pathname === '/consent')
        const screen = await send(location.pathname + location.search, undefined, first)
        assert.equal(screen.status, 200)
        assert.equal(screen.headers['x-frame-options'], 'DENY')
        assert.ok(screen.headers['content-security-policy'].includes("frame-ancestors 'none'"))
        // Render the real SSR response and bundled CSS locally. No browser requests leave the fixture.
        await page.route('**/*', async (route) => {
          const url = new URL(route.request().url())
          if (url.origin !== origin) return route.abort()
          if (url.pathname === '/consent')
            return route.fulfill({ body: screen.body, contentType: 'text/html; charset=utf-8' })
          if (/^\/assets\/[\w.-]+\.(css|woff2)$/.test(url.pathname))
            return route.fulfill({ path: resolve('dist/client', url.pathname.slice(1)) })
          return route.abort()
        })
        await page.goto(`${origin}/consent`)
        await page.evaluate(() => document.fonts.ready.then(() => true))
        await page.screenshot({
          path: resolve(process.env.CONSENT_SHOTS, `consent-hostile-${label}.png`),
          fullPage: true,
        })
        assert.ok(
          await page.getByText(callback.host, { exact: true }).isVisible(),
          'Missing return host',
        )
        assert.ok((await page.locator('h1').innerText()).includes(name), 'Missing app name')
        if (
          !(await page
            .getByText(/name not verified/i)
            .first()
            .isVisible())
        )
          warningMissing.push(label)
        await page.unrouteAll({ behavior: 'wait' })
      }
      assert.equal(warningMissing.length, 0, 'Consent needs a visible Name not verified warning')
    } finally {
      await browser.close()
    }
  }
} finally {
  await mf.dispose()
}
