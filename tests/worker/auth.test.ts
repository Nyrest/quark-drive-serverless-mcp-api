import { env, exports } from 'cloudflare:workers'
import { authenticator } from './auth-webauthn'
import { applyD1Migrations } from 'cloudflare:test'
import { beforeAll, expect, test, vi } from 'vitest'
import { authRoute } from '../../src/server/auth/router'
import { claim } from '../../src/server/auth/setup'
import { security, revoke } from '../../src/server/auth/dashboard'
import { requireSession, requireRecentSession } from '../../src/server/auth/session'
import {
  registerManual,
  consentDetails,
  unlink,
  listApps,
  connection,
} from '../../src/server/auth/apps'
import {
  base64url,
  createToken,
  revokeToken,
  listTokens,
  randomSecret,
} from '../../src/server/auth/tokens'

const origin = 'https://drive.fixture.workers.dev'
const resource = `${origin}/mcp`
const issuer = `${origin}/api/auth`
const callback = 'http://localhost:9182/oauth/callback'
const password = randomSecret(),
  email = 'admin@example.org'
let cookie = ''
const fetchWorker = (path: string, init?: RequestInit) => exports.default.fetch(origin + path, init)
function json(path: string, body: unknown, session = '') {
  return fetchWorker(`/api/auth/${path}`, {
    method: 'POST',
    headers: {
      origin,
      cookie: session,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
  })
}
function ownerRequest() {
  return new Request(origin, { headers: { cookie, origin } })
}
function sessionCookie(response: Response) {
  const cookies = response.headers.getSetCookie()
  return cookies.map((c) => c.split(';')[0]).join('; ')
}
async function signIn() {
  const response = await json('sign-in/email', { email, password })
  expect(response.status).toBe(200)
  expect(Object.hasOwn(await response.json<object>(), 'token')).toBe(false)
  return sessionCookie(response)
}
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  expect((await json('sign-up/email', { email, password, name: 'owner' })).status).toBe(403)
  expect((await claim(ownerRequest(), env, { email, password })).status).toBe('created')
  cookie = await signIn()
})

test('installation, session and host checks', async () => {
  expect((await json('sign-up/email', { email, password, name: 'owner' })).status).toBe(403)
  expect((await claim(ownerRequest(), env, { email, password })).status).toBe('already_setup')
  expect((await requireRecentSession(ownerRequest())).sessionId).toBeTruthy()
  await expect(requireSession(new Request(origin))).rejects.toMatchObject({ code: 'unauthorized' })
  for (const headers of [
    new Headers({ host: 'other.workers.dev' }),
    new Headers({ origin: 'https://other.example' }),
  ]) {
    expect((await fetchWorker('/api/auth/get-session', { headers })).status).toBe(403)
  }
  expect(
    (
      await exports.default.fetch('https://another.fixture.workers.dev/api/auth/get-session', {
        headers: { cookie, 'x-forwarded-host': new URL(origin).host },
      })
    ).status,
  ).toBe(403)
  expect(
    (await fetchWorker('/api/auth/passkey/generate-register-options', { headers: { cookie } }))
      .status,
  ).toBe(200)
  expect((await fetchWorker('/api/v1/account/status', { headers: { cookie } })).status).toBe(401)
})
test('metadata and challenge', async () => {
  const denied = await fetchWorker('/mcp')
  expect(denied.status).toBe(401)
  expect(denied.headers.get('www-authenticate')).toContain(
    '/.well-known/oauth-protected-resource/mcp',
  )
  const protectedResource = await fetchWorker('/.well-known/oauth-protected-resource/mcp')
  expect(await protectedResource.json()).toMatchObject({
    resource,
    authorization_servers: [issuer],
  })
  const metadata = await fetchWorker('/.well-known/oauth-authorization-server/api/auth')
  expect(await metadata.json()).toMatchObject({
    issuer,
    registration_endpoint: `${issuer}/oauth2/register`,
    code_challenge_methods_supported: ['S256'],
  })
})
test('WebAuthn registration, rename, sign-in and removal', async () => {
  const virtual = authenticator(origin)
  const options = await fetchWorker('/api/auth/passkey/generate-register-options', {
    headers: { cookie },
  })
  const registration = await options.json<{ rp: { id: string }; challenge: string }>()
  expect(registration.rp.id).toBe(new URL(origin).hostname)
  const created = await json(
    'passkey/verify-registration',
    { name: 'Test', response: virtual.registration(registration.challenge) },
    `${cookie}; ${sessionCookie(options)}`,
  )
  expect(created.status).toBe(200)
  const { id } = await created.json<{ id: string }>()
  expect((await json('passkey/update-passkey', { id, name: 'Renamed' }, cookie)).status).toBe(200)
  const prompt = await fetchWorker('/api/auth/passkey/generate-authenticate-options')
  const { challenge } = await prompt.json<{ challenge: string }>()
  const signed = await json(
    'passkey/verify-authentication',
    { response: virtual.assertion(challenge) },
    sessionCookie(prompt),
  )
  expect(signed.status).toBe(200)
  expect(
    (await requireSession(new Request(origin, { headers: { cookie: sessionCookie(signed) } })))
      .userId,
  ).toBe((await requireSession(ownerRequest())).userId)
  expect((await json('passkey/delete-passkey', { id }, cookie)).status).toBe(200)
  expect(await env.DB.prepare('SELECT id FROM passkey WHERE id=?').bind(id).first()).toBeNull()
  expect(
    (await fetchWorker('/api/auth/unlink-account', { method: 'POST', headers: { cookie, origin } }))
      .status,
  ).toBe(404)
})
test('revocation endpoint invalidates live access immediately', async () => {
  const client = await register()
  const grant = await issue(client, await code(client))
  expect(await bearer(grant.access_token)).toBe(200)
  expect(
    (await form(client, { token: grant.access_token, token_type_hint: 'access_token' }, 'revoke'))
      .ok,
  ).toBe(true)
  expect(await bearer(grant.access_token)).toBe(401)
  const next = await issue(client, refresh(grant))
  expect(
    (await form(client, { token: next.refresh_token, token_type_hint: 'refresh_token' }, 'revoke'))
      .ok,
  ).toBe(true)
  expect(await bearer(next.access_token)).toBe(401)
  expect((await form(client, refresh(next))).ok).toBe(false)
})
async function bearer(token: string) {
  const response = await fetchWorker('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  await response.body?.cancel()
  return response.status
}
function status(token: string) {
  return fetchWorker('/api/v1/account/status', { headers: { authorization: `Bearer ${token}` } })
}
test('PAT disclosure, expiry, scopes, coalescing and revocation', async () => {
  const { token, id } = await createToken(env.DB, { name: 'test', scopes: ['share'] })
  expect((await status(token)).status).toBe(200)
  expect(
    (await fetchWorker('/api/v1/account', { headers: { authorization: `Bearer ${token}` } }))
      .status,
  ).toBe(403)
  expect(await bearer(token)).toBe(200)
  const list = await listTokens(env.DB)
  expect(JSON.stringify(list).includes(token)).toBe(false)
  expect(list[0].lastFour === token.slice(-4)).toBe(true)
  expect((await connection(env.DB, { tokenId: id, since: 1 })).connected).toBe(true)
  expect((await status(token)).status).toBe(200)
  expect((await listTokens(env.DB))[0].lastUsedAt).toBe(list[0].lastUsedAt)
  await revokeToken(env.DB, id)
  expect((await status(token)).status).toBe(401)
  expect(await bearer(token)).toBe(401)
  const expired = await createToken(env.DB, { name: 'test', scopes: ['drive.read'] })
  await env.DB.prepare('UPDATE personal_tokens SET created_at=1,expires_at=2 WHERE id=?')
    .bind(expired.id)
    .run()
  expect((await status(expired.token)).status).toBe(401)
})
interface Client {
  clientId: string
  clientSecret?: string
  callback: string
}
async function register(confidential = false): Promise<Client> {
  const response = await json('oauth2/register', {
    client_name: 'Google',
    google: true,
    redirect_uris: [callback],
    token_endpoint_auth_method: confidential ? 'client_secret_post' : 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  })
  expect(response.status).toBe(201)
  const data = await response.json<{ client_id: string; client_secret?: string }>()
  return { clientId: data.client_id, clientSecret: data.client_secret, callback }
}
function form(client: Client, data: Record<string, string>, path = 'token') {
  const body = new URLSearchParams({
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    ...data,
  })
  return fetchWorker(`/api/auth/oauth2/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
}
const verifier = randomSecret()
async function authorize(client: Client, overrides: Record<string, string> = {}, session = cookie) {
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  )
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: client.callback,
    scope: 'drive.read offline_access',
    state: 'example-state',
    resource,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'consent',
    ...overrides,
  })
  return fetchWorker(`/api/auth/oauth2/authorize?${query}`, {
    headers: { cookie: session, accept: 'text/html' },
    redirect: 'manual',
  })
}
async function code(client: Client, overrides: Record<string, string> = {}) {
  const response = await authorize(client, overrides)
  expect(response.status).toBe(302)
  const location = new URL(response.headers.get('location') ?? '', origin)
  expect(location.pathname).toBe('/consent')
  const query = location.search.slice(1)
  const details = await consentDetails(ownerRequest(), env, query)
  expect(details.scopes).toContain('drive.read')
  const consent = await json('oauth2/consent', { accept: true, oauth_query: query }, cookie)
  expect(consent.status).toBe(200)
  const data = await consent.json<{ url: string }>()
  const result = new URL(data.url)
  expect(result.searchParams.get('iss')).toBe(issuer)
  expect(result.searchParams.get('state')).toBe('example-state')
  const code = result.searchParams.get('code')
  if (!code) throw Error('authorization code missing')
  return {
    grant_type: 'authorization_code',
    code,
    redirect_uri: client.callback,
    code_verifier: verifier,
    resource,
  }
}
interface Grant {
  access_token: string
  refresh_token: string
}
async function issue(client: Client, data: Record<string, string>) {
  const response = await form(client, data)
  expect(response.status).toBe(200)
  const grant = await response.json<Grant>()
  expect(!!grant.refresh_token && !!grant.access_token).toBe(true)
  return grant
}
function refresh(grant: Grant) {
  return { grant_type: 'refresh_token', refresh_token: grant.refresh_token, resource }
}
test('exact loopback, PKCE, audience, code reuse and REST isolation', async () => {
  const client = await register()
  const rejected: Record<string, string>[] = [
    { code_challenge_method: 'plain' },
    { resource: origin },
    { scope: 'transfer.direct' },
  ]
  for (const bad of rejected) {
    expect((await authorize(client, bad)).status).toBe(400)
  }
  const nearby = await authorize(client, { redirect_uri: callback.replace('9182', '9183') })
  expect(nearby.headers.get('location')?.includes('/consent')).toBeFalsy()
  const input = await code(client)
  for (const bad of [
    { code_verifier: randomSecret() },
    { resource: origin },
    { redirect_uri: `${callback}/` },
  ]) {
    expect((await form(client, { ...input, ...bad })).status).toBe(400)
  }
  const grant = await issue(client, input)
  expect(await bearer(grant.access_token)).toBe(200)
  expect((await status(grant.access_token)).status).toBe(401)
  expect((await form(client, input)).status).toBe(400)
  expect(await bearer(grant.access_token)).toBe(401)
})
test('access without offline permission is never refreshable and can be unlinked', async () => {
  const client = await register()
  const response = await form(client, await code(client, { scope: 'drive.read' }))
  expect(response.status).toBe(200)
  const data = await response.json<Grant>()
  expect(!!data.refresh_token).toBe(false)
  expect(await bearer(data.access_token)).toBe(200)
  await unlink(env.DB, client.clientId)
  expect(await bearer(data.access_token)).toBe(401)
})
test.each([true, false])(
  'DCR rotation and replay invalidation, confidential=%s',
  async (confidential) => {
    const client = await register(confidential)
    const first = await issue(client, await code(client))
    const second = await issue(client, refresh(first))
    expect(second.refresh_token === first.refresh_token).toBe(false)
    expect(await bearer(second.access_token)).toBe(200)
    expect((await form(client, refresh(first))).status).toBe(400)
    expect((await form(client, refresh(second))).status).toBe(400)
    expect(await bearer(second.access_token)).toBe(401)
  },
)
test('verified Google client extends a persistent refresh grant and unlink is immediate', async () => {
  const callback = 'https://oauth-redirect.googleusercontent.com/r/fixture'
  const client = {
    ...(await registerManual(ownerRequest(), env, { google: true, name: 'Gemini', callback })),
    callback,
  }
  const first = await issue(client, await code(client))
  const expiry = async () =>
    env.DB.prepare('SELECT expiresAt FROM oauthRefreshToken WHERE clientId=?')
      .bind(client.clientId)
      .first<string>('expiresAt')
  const before = await expiry()
  expect((await form({ ...client, clientSecret: randomSecret() }, refresh(first))).status).toBe(401)
  expect((await form(client, { ...refresh(first), scope: 'drive.write' })).status).toBe(400)
  const second = await issue(client, refresh(first))
  expect(first.refresh_token === second.refresh_token).toBe(true)
  expect(String(await expiry()) > String(before)).toBe(true)
  expect(await bearer(second.access_token)).toBe(200)
  expect((await connection(env.DB, { clientId: client.clientId, since: 1 })).connected).toBe(true)
  expect((await listApps(env.DB)).some((app) => app.google && app.connected)).toBe(true)
  await unlink(env.DB, client.clientId)
  expect(await bearer(second.access_token)).toBe(401)
  expect((await form(client, refresh(first))).ok).toBe(false)
})
test('signed login continuation, consent integrity and denial', async () => {
  const client = await register()
  const response = await authorize(client, {}, '')
  const login = new URL(response.headers.get('location') ?? '', origin)
  expect(login.pathname).toBe('/login')
  const signed = await json('sign-in/email', {
    email,
    password,
    oauth_query: login.search.slice(1),
  })
  expect(signed.status).toBe(200)
  const data = await signed.json<{ url: string }>()
  const consent = new URL(data.url, origin)
  expect(consent.pathname).toBe('/consent')
  const query = consent.search.slice(1)
  await expect(
    consentDetails(ownerRequest(), env, query.replace('drive.read', 'drive.write')),
  ).rejects.toMatchObject({ code: 'invalid_input' })
  const denied = await json(
    'oauth2/consent',
    { accept: false, oauth_query: query },
    sessionCookie(signed),
  )
  expect(denied.status).toBe(200)
  const redirect = new URL((await denied.json<{ url: string }>()).url)
  expect(redirect.searchParams.get('error')).toBe('access_denied')
  expect(redirect.searchParams.has('code')).toBe(false)
})
test('abandoned registrations expire, dashboard ownership cannot be self-asserted', async () => {
  const abandoned = await register()
  await env.DB.prepare('UPDATE oauthClient SET createdAt=? WHERE clientId=?')
    .bind(new Date(0).toISOString(), abandoned.clientId)
    .run()
  const another = await json(
    'oauth2/register',
    {
      client_name: 'Google',
      google: true,
      userId: 'self',
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
    },
    cookie,
  )
  expect(another.status).toBe(201)
  const id = (await another.json<{ client_id: string }>()).client_id
  expect(
    await env.DB.prepare('SELECT id FROM oauthClient WHERE clientId=?')
      .bind(abandoned.clientId)
      .first(),
  ).toBeNull()
  expect(
    await env.DB.prepare('SELECT userId FROM oauthClient WHERE clientId=?').bind(id).first(),
  ).toEqual({ userId: null })
  expect(
    await env.DB.prepare('SELECT client_id FROM google_clients WHERE client_id=?').bind(id).first(),
  ).toBeNull()
})
test('failed authentication is rate limited and does not log credentials', async () => {
  const attempt = randomSecret()
  let leaked = false
  const logger = (...args: unknown[]) => {
    if (
      args.some(
        (value) => String(value).includes(attempt) || JSON.stringify(value)?.includes(attempt),
      )
    )
      leaked = true
  }
  const spies = (['log', 'debug', 'info', 'warn', 'error'] as const).map((key) =>
    vi.spyOn(console, key).mockImplementation(logger),
  )
  try {
    const send = () =>
      authRoute(
        new Request(`${issuer}/sign-in/email`, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.99' },
          body: JSON.stringify({ email, password: attempt }),
        }),
        env,
      )
    for (let i = 0; i < 10; i++) expect((await send()).status).toBe(401)
    await expect(send()).rejects.toMatchObject({ code: 'rate_limited' })
    expect(leaked).toBe(false)
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}, 15000)
test('new sign-in required for sensitive actions and other sessions invalidated by password change', async () => {
  const other = await signIn()
  const otherRequest = new Request(origin, { headers: { cookie: other } })
  const otherSession = await requireSession(otherRequest)
  expect(
    (await security(ownerRequest())).sessions.some(
      (s) => s.id === otherSession.sessionId && !s.current,
    ),
  ).toBe(true)
  await env.DB.prepare('UPDATE session SET createdAt=? WHERE id=?')
    .bind(new Date(Date.now() - 16 * 60000).toISOString(), otherSession.sessionId)
    .run()
  await expect(requireRecentSession(otherRequest)).rejects.toMatchObject({ code: 'unauthorized' })
  expect((await json('passkey/delete-passkey', { id: 'unused' }, other)).status).toBe(401)
  await revoke(ownerRequest(), otherSession.sessionId)
  await expect(requireSession(otherRequest)).rejects.toMatchObject({ code: 'unauthorized' })
  const again = await signIn()
  const newPassword = randomSecret()
  const changed = await json(
    'change-password',
    { currentPassword: password, newPassword, revokeOtherSessions: false },
    cookie,
  )
  expect(changed.status).toBe(200)
  await expect(
    requireSession(new Request(origin, { headers: { cookie: again } })),
  ).rejects.toMatchObject({ code: 'unauthorized' })
  const current = new Request(origin, { headers: { cookie: sessionCookie(changed) } })
  expect((await security(current)).sessions).toHaveLength(1)
  expect((await json('sign-in/email', { email, password })).ok).toBe(false)
  expect((await json('sign-in/email', { email, password: newPassword })).status).toBe(200)
  await revoke(current)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM session').first('n')).toBe(0)
})
