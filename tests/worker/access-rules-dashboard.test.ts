import { env, exports } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { beforeAll, describe, expect, test } from 'vitest'
import { claim } from '../../src/server/auth/setup'
import { base64url, randomSecret } from '../../src/server/auth/tokens'
import { content } from '../../src/server/domain/transfer/download'
import { fixture } from './organize-fixture'

const origin = 'https://drive.fixture.workers.dev'
const resource = `${origin}/mcp`
const owner = { email: 'access@example.org', password: randomSecret() }
const callback = 'https://oauth-redirect.googleusercontent.com/r/fixture'
const request = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(`${origin}/api/auth/${path}`, { redirect: 'manual', ...init })
function post(path: string, data: unknown, cookie = '') {
  return request(path, {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  })
}
async function signIn(previous = '') {
  const response = await post('sign-in/email', owner, previous)
  expect(response.status).toBe(200)
  const value = response.headers
    .getSetCookie()
    .find((line) => line.split('=')[0].endsWith('session_token'))
  if (!value) throw Error('Session cookie missing')
  return value.split(';')[0]
}
let cookie: string
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  expect((await claim(new Request(origin, { headers: { origin } }), env, owner)).status).toBe(
    'created',
  )
  cookie = await signIn()
})
// Rate counters may advance on a denial. Never put raw D1 rows in an assertion diff.
async function state() {
  const tables = [
    'installation',
    'user',
    'account',
    'session',
    'passkey',
    'verification',
    'oauthClient',
    'oauthConsent',
    'oauthAccessToken',
    'oauthRefreshToken',
    'google_clients',
    'app_activity',
    'personal_tokens',
    'transfers',
  ]
  const rows = await env.DB.batch(
    tables.map((t) => env.DB.prepare(`SELECT * FROM "${t}" ORDER BY rowid`)),
  )
  return JSON.stringify(rows.map((r) => r.results))
}
test.each([
  'null',
  `${origin}.other.example`,
  'https://other-drive.fixture.workers.dev',
  origin.replace('https:', 'http:'),
  `${origin}:8443`,
  undefined,
])('logout requires the dashboard origin %s', async (source) => {
  const before = await state()
  const response = await request('sign-out', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', ...(source ? { origin: source } : {}) },
    body: '{}',
  })
  expect(response.status).toBe(403)
  expect((await state()) === before).toBe(true)
})
test.each(['text/plain', 'application/x-www-form-urlencoded'])(
  'dashboard logout refuses %s',
  async (type) => {
    const current = await signIn()
    const before = await state()
    const response = await request('sign-out', {
      method: 'POST',
      headers: { origin, cookie: current, 'content-type': type },
      body: type === 'text/plain' ? '{}' : 'action=logout',
    })
    const unchanged = (await state()) === before
    expect({ status: response.status, unchanged }).toEqual({
      status: expect.toBeOneOf([400, 403, 415]),
      unchanged: true,
    })
  },
)
test('a pre-login value is replaced and does not identify a session', async () => {
  const prior = `${cookie.split('=')[0]}=guest`
  const read = async (value: string) => {
    const response = await request('get-session', { headers: { cookie: value } })
    expect(response.status).toBe(200)
    return Boolean(await response.json())
  }
  const before = await state()
  expect(await read(prior)).toBe(false)
  expect((await state()) === before).toBe(true)
  const current = await signIn(prior)
  expect(current === prior).toBe(false)
  expect(await read(current)).toBe(true)
  const after = await state()
  expect(await read(prior)).toBe(false)
  expect((await state()) === after).toBe(true)
})
test('download response uses one constant attachment disposition for every filename', async () => {
  const before = await state()
  for (const name of [
    '"June".txt',
    'a\rb.txt',
    'c\nd.txt',
    'e\0f.txt',
    '../report.txt',
    '旅行.txt',
    '<b>Photo</b>',
  ]) {
    const { ctx, responses } = fixture()
    responses.push({
      status: 0,
      data: {
        fid: 'one',
        file_name: name,
        size: 3,
        download_url: 'https://storage.quark.cn/fixture',
      },
    })
    ctx.quark.stream = async () => new Response('abc', { headers: { 'content-length': '3' } })
    const response = await content(ctx, 'one')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe('attachment')
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('abc')
  }
  expect((await state()) === before).toBe(true)
})

async function registration() {
  const response = await post('oauth2/register', {
    client_name: 'Google',
    redirect_uris: [callback],
    token_endpoint_auth_method: 'client_secret_post',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  })
  expect(response.status).toBe(201)
  const client = await response.json<{ client_id: string; client_secret: string }>()
  expect(Boolean(client.client_secret)).toBe(true)
  const verifier = randomSecret()
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  )
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: callback,
    resource,
    response_type: 'code',
    prompt: 'consent',
    scope: 'drive.read offline_access',
    state: crypto.randomUUID(),
    code_challenge_method: 'S256',
    code_challenge: challenge,
  })
  const authorize = () =>
    request(`oauth2/authorize?${query}`, { headers: { cookie, accept: 'text/html' } })
  async function issue(fields: Record<string, string>) {
    const result = await request('oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        resource,
        client_id: client.client_id,
        client_secret: client.client_secret,
        ...fields,
      }).toString(),
    })
    expect(result.status).toBe(200)
    const grant = await result.json<{ refresh_token: string; access_token: string }>()
    expect(Boolean(grant.refresh_token && grant.access_token)).toBe(true)
    return grant.refresh_token
  }
  return { query, authorize, issue, verifier }
}
test('only S256 with a challenge opens consent', async () => {
  const { query, authorize } = await registration()
  const before = await state()
  for (const method of ['plain', 'S256']) {
    query.set('code_challenge_method', method)
    if (method === 'S256') query.delete('code_challenge')
    const response = await authorize()
    expect(response.status).toBe(400)
    expect(response.headers.has('location')).toBe(false)
    expect((await state()) === before).toBe(true)
  }
})
test('automatic Google registration with a Google callback rotates the refresh token', async () => {
  const { authorize, issue, verifier } = await registration()
  const response = await authorize()
  expect(response.status).toBe(302)
  const location = new URL(response.headers.get('location') ?? '', origin)
  expect(location.origin + location.pathname).toBe(`${origin}/consent`)
  const approved = await post(
    'oauth2/consent',
    { accept: true, oauth_query: location.search.slice(1) },
    cookie,
  )
  expect(approved.status).toBe(200)
  const result = new URL((await approved.json<{ url: string }>()).url)
  const code = result.searchParams.get('code')
  if (!code) throw Error('Missing authorization code')
  const first = await issue({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: callback,
  })
  const second = await issue({ grant_type: 'refresh_token', refresh_token: first })
  expect(second === first).toBe(false)
  expect(await env.DB.prepare('SELECT count(*) AS n FROM google_clients').first('n')).toBe(0)
})
describe('public redirect URI matching', () => {
  const mismatches = [
    callback.replace('fixture', 'Fixture'),
    `${callback}/`,
    `${callback}?view=1`,
    callback.replace('.com/', '.com:8443/'),
    callback.replace('fixture', '%66ixture'),
    callback.replace('https://', 'https://user@'),
  ]
  const responses = new Map<string, { status: number; location: string | null }>()
  beforeAll(async () => {
    const { query, authorize } = await registration()
    for (const value of mismatches) {
      query.set('redirect_uri', value)
      const before = await state()
      const response = await authorize()
      responses.set(value, { status: response.status, location: response.headers.get('location') })
      expect((await state()) === before).toBe(true)
      await response.body?.cancel()
    }
  })
  test.each(mismatches)('never returns to a mismatched address %s', (value) => {
    const response = responses.get(value)
    expect(response).toBeDefined()
    if (response?.location) {
      const target = new URL(response.location, origin)
      expect(target.origin === origin && target.pathname === '/api/auth/error').toBe(true)
      expect(target.searchParams.has('error') && !target.searchParams.has('code')).toBe(true)
    } else expect(response?.status).toBe(400)
  })
  // Better Auth currently issues a 302 to its own error page instead of a direct rejection.
  test.fails.each(mismatches)('returns a direct error without Location for %s', (value) => {
    const response = responses.get(value)
    expect(response?.status === 400 && response.location === null).toBe(true)
  })
})
