import { env, exports } from 'cloudflare:workers'
import { makeAuth } from '../../src/server/auth/config'
import { registerManual, unlink } from '../../src/server/auth/apps'
import { sha256 } from '../../src/server/crypto'
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { toJSON } from 'seroval'
import { beforeAll, expect, test } from 'vitest'
import { base64url, createToken, randomSecret, revokeToken } from '../../src/server/auth/tokens'
import { examples } from '../../src/server/http/examples'
import { operations } from '../../src/server/registry'
import { bundled } from '../../src/server/quark/bundled.server'
import { scopes } from '../../src/shared/scopes'

const origin = 'https://drive.fixture.workers.dev'
const owner = { email: 'security@example.org', password: randomSecret() }
const worker = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(origin + path, { redirect: 'manual', ...init })
const json = { origin, 'content-type': 'application/json', accept: 'application/json' }
function auth(path: string, data: unknown, cookie = '') {
  return worker(`/api/auth/${path}`, {
    method: 'POST',
    headers: { ...json, cookie },
    body: JSON.stringify(data),
  })
}

// Resolve the generated RPC identifiers in the same production build as the test Worker.
const resolver = Object.values(
  import.meta.glob<string>('/dist/server/assets/*server-fn-resolver*.js', {
    eager: true,
    query: '?raw',
    import: 'default',
  }),
).join('\n')
const functions = new Map(
  Array.from(
    resolver.matchAll(/"([\da-f]+)":\s*\{\s*functionName: "(\w+)_createServerFn_handler"/g),
    ([, id, name]) => [name, `/_serverFn/${id}`] as const,
  ),
)
function rpc(name: string, data: unknown, cookie = '') {
  const path = functions.get(name)
  if (!path) throw Error(`Missing production function ${name}`)
  return worker(path, {
    method: 'POST',
    headers: { ...json, cookie, 'x-tsr-serverfn': 'true' },
    body: JSON.stringify(toJSON({ data })),
  })
}
function privateResponse(response: Response) {
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(response.headers.get('x-frame-options')).toBe('DENY')
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
}
function sessionCookie(response: Response) {
  const value = response.headers
    .getSetCookie()
    .find((c) => c.split('=')[0].endsWith('session_token'))
  if (!value) throw Error('Missing session cookie')
  const flags = value.toLowerCase().split(/;\s*/).slice(1)
  for (const flag of ['secure', 'httponly', 'samesite=lax', 'path=/'])
    expect(flags.includes(flag)).toBe(true)
  return value.split(';')[0]
}
async function login(cookie = '') {
  const response = await auth('sign-in/email', owner, cookie)
  expect(response.status).toBe(200)
  privateResponse(response)
  expect(Object.hasOwn(await response.json<object>(), 'token')).toBe(false)
  return sessionCookie(response)
}
async function session(cookie: string) {
  const response = await worker('/api/auth/get-session', { headers: { cookie } })
  expect(response.status).toBe(200)
  privateResponse(response)
  return response.json<{ session: { id: string } } | null>()
}
let cookie: string
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const results = await Promise.all(
    Array.from({ length: 4 }, async () => {
      const result = await rpc('claimOwner', owner)
      expect(result.status).toBe(200)
      const raw = await result.text()
      return raw.includes('already_setup')
        ? 'claimed'
        : raw.includes('created')
          ? 'created'
          : 'error'
    }),
  )
  expect(results.sort()).toEqual(['claimed', 'claimed', 'claimed', 'created'])
  cookie = await login()
})

test('claimed installation keeps the signup gate closed', async () => {
  const provider = makeAuth(env, origin)
  expect(provider.options.emailAndPassword?.disableSignUp).toBe(true)
  const paths = Object.values(provider.api).flatMap((endpoint) =>
    'path' in endpoint && typeof endpoint.path === 'string' ? [endpoint.path] : [],
  )
  expect(paths).toContain('/sign-in/email')
  expect(paths).toContain('/passkey/verify-authentication')
  expect(paths.filter((path) => path.startsWith('/sign-up/'))).toEqual(['/sign-up/email'])
  expect(paths.filter((path) => path.startsWith('/sign-in/')).sort()).toEqual([
    '/sign-in/email',
    '/sign-in/social',
  ])
  for (const path of ['/sign-in/social', '/verify-email', '/callback/:id']) {
    expect(paths, path).toContain(path)
    const response = await worker(
      `/api/auth${path.replace(':id', 'fixture')}`,
      path === '/sign-in/social' ? { method: 'POST', headers: json, body: '{}' } : {},
    )
    expect(response.status, path).toBe(404)
  }
  const again = await rpc('claimOwner', owner)
  expect((await again.text()).includes('already_setup')).toBe(true)
  expect((await auth('sign-up/email', { ...owner, name: 'fixture' })).status).toBe(403)
  for (const table of ['installation', 'user', 'account', 'session']) {
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')).toBe(1)
  }
})

test('provider metadata uses the installed origin and advertises only S256', async () => {
  const issuer = `${origin}/api/auth`
  for (const path of [
    '/.well-known/oauth-authorization-server/api/auth',
    '/api/auth/.well-known/oauth-authorization-server',
  ]) {
    const response = await worker(path, {
      headers: { 'x-forwarded-host': 'proxy.example.org', 'x-forwarded-proto': 'http' },
    })
    privateResponse(response)
    expect(await response.json()).toMatchObject({
      issuer,
      authorization_endpoint: `${issuer}/oauth2/authorize`,
      token_endpoint: `${issuer}/oauth2/token`,
      registration_endpoint: `${issuer}/oauth2/register`,
      code_challenge_methods_supported: ['S256'],
    })
  }
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
  ]) {
    const response = await worker(path)
    expect(await response.json()).toMatchObject({
      resource: `${origin}/mcp`,
      authorization_servers: [issuer],
    })
  }
})

const routes = [
  'sign-in/email',
  'sign-out',
  'change-password',
  'passkey/verify-registration',
  'passkey/verify-authentication',
  'passkey/delete-passkey',
  'passkey/update-passkey',
  'oauth2/consent',
]
test('registration metadata limits, body size and request budget', async () => {
  const register = (extra: Record<string, unknown>) =>
    auth('oauth2/register', {
      redirect_uris: ['https://app.example.org/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      ...extra,
    })
  expect((await register({ client_name: 'x'.repeat(65537) })).status).toBe(413)
  for (const input of [
    { client_name: 'x'.repeat(129) },
    { client_name: 'x'.repeat(10000) },
    { redirect_uris: Array(11).fill('https://app.example.org/callback') },
    { skip_consent: true },
  ])
    expect((await register(input)).status).toBe(400)
  for (let i = 4; i < 12; i++) {
    const res = await register({ client_name: `Fixture ${i}` })
    expect(res.status).toBe(201)
    await res.body?.cancel()
  }
  expect((await register({ client_name: 'Over budget' })).status).toBe(429)
})
// Exclude rate counters and keep database contents out of failure diffs.
async function snapshot() {
  const tables = [
    'installation',
    'user',
    'account',
    'session',
    'passkey',
    'personal_tokens',
    'settings',
    'oauthClient',
    'oauthConsent',
    'oauthAccessToken',
    'oauthRefreshToken',
    'approved_hosts',
    'transfers',
    'app_keys',
  ]
  const rows = await env.DB.batch(tables.map((name) => env.DB.prepare(`SELECT * FROM "${name}"`)))
  const account = await runInDurableObject(env.ACCOUNT.getByName('account'), async (_, state) => [
    Array.from((await state.storage.list()).entries()),
    await state.storage.getAlarm(),
  ])
  return JSON.stringify([rows.map((row) => row.results), account])
}
const rejectedOrigins: Record<string, string>[] = [
  {},
  { origin: 'https://other.example.org' },
  { origin: 'http://drive.fixture.workers.dev' },
  { origin: 'https://drive.fixture.workers.dev:8443' },
]
test.each(routes)('dashboard auth POST contract for %s', async (path) => {
  const url = `/api/auth/${path}`
  const before = await snapshot()
  for (const headers of rejectedOrigins) {
    const response = await worker(url, {
      method: 'POST',
      headers: { ...headers, cookie, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(403)
  }
  expect((await snapshot()) === before, path).toBe(true)
  const read = await worker(url, { headers: { cookie } })
  expect([400, 404, 405]).toContain(read.status)
  const invalid = await worker(url, {
    method: 'POST',
    headers: { origin, 'content-type': 'text/plain' },
    body: 'fixture',
  })
  expect(invalid.status).toBeGreaterThanOrEqual(400)
  expect(invalid.status).toBeLessThan(500)
  if (!['sign-in/email', 'sign-out', 'passkey/verify-authentication'].includes(path)) {
    expect((await auth(path, {})).status).toBe(401)
  }
})

const sources = Object.values(
  import.meta.glob<string>('/src/server/functions/*.ts', {
    eager: true,
    query: '?raw',
    import: 'default',
  }),
)
const writes = sources.flatMap((source) =>
  Array.from(
    source.matchAll(/export const (\w+) = createServerFn\(\{ method: 'POST'/g),
    (m) => m[1],
  ),
)
test('dashboard POST functions require a browser origin, method and session', async () => {
  const id = crypto.randomUUID()
  const inputs: Record<string, unknown> = {
    setAppKeyUpdates: { enabled: false },
    createManualClient: { name: 'fixture', callback: 'https://example.org/callback' },
    disconnectApp: { clientId: id },
    submitConnectionCode: { code: 'fixture' },
    renewConnection: { generation: 1 },
    disconnectQuark: { generation: 1, confirm: true },
    decommissionQuark: { generation: 1, confirm: true, nickname: 'fixture' },
    getConsent: { query: 'fixture' },
    decideConsent: { query: 'fixture', accept: false },
    approveHost: { host: 'storage.example.org', confirm: true },
    removeHost: { host: 'storage.example.org' },
    revokeSession: { id },
    changePassword: { currentPassword: randomSecret(), newPassword: randomSecret() },
    renamePasskey: { id, name: 'fixture' },
    removePasskey: { id },
    issueToken: { name: 'fixture', scopes: ['drive.read'] },
    revokePersonalToken: { id },
    resumeTransfer: { id },
    cancelTransfer: { id },
    deleteTransferRecord: { id },
    changeTransfer: { id, action: 'resume' },
  }
  expect(writes).toContain('renewConnection')
  for (const name of writes) {
    const path = functions.get(name)
    expect(path, name).toBeDefined()
    if (!path) continue
    const get = await worker(path, { headers: { origin, cookie, 'x-tsr-serverfn': 'true' } })
    expect(get.status, name).toBe(405)
    const before = await snapshot()
    for (const headers of rejectedOrigins) {
      const res = await worker(path, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/json',
          'x-tsr-serverfn': 'true',
          ...headers,
        },
        body: JSON.stringify(toJSON({ data: inputs[name] })),
      })
      expect(res.status, name).toBe(403)
    }
    expect((await snapshot()) === before, name).toBe(true)
    if (['claimOwner', 'signIn', 'signOut'].includes(name)) continue
    const anon = await rpc(name, inputs[name])
    const payload = await anon.text()
    expect(payload.includes('error') && !payload.includes('result'), name).toBe(true)
    const plain = await worker(path, {
      method: 'POST',
      headers: { origin, 'content-type': 'text/plain', 'x-tsr-serverfn': 'true' },
      body: 'fixture',
    })
    expect(plain.status === 415 || (await plain.text()).includes('error'), name).toBe(true)
  }
}, 30000)

test('a PAT cannot open a dashboard session and session expiry takes effect immediately', async () => {
  const pat = await createToken(env.DB, { name: 'dashboard isolation', scopes: [...scopes] })
  const name = cookie.split('=')[0]
  expect((await session(`${name}=${pat.token}`)) === null).toBe(true)
  const res = await worker('/settings/security', {
    headers: { authorization: `Bearer ${pat.token}` },
  })
  expect(res.headers.get('location')?.includes('/login')).toBe(true)
  const temporary = await login()
  const id = (await session(temporary))?.session.id
  if (!id) throw Error('Missing fixture session')
  await env.DB.prepare('UPDATE session SET expiresAt=? WHERE id=?')
    .bind(new Date(Date.now() - 60000).toISOString(), id)
    .run()
  expect((await session(temporary)) === null).toBe(true)
  expect(Boolean(await session(cookie))).toBe(true)
})

test('owner sign-in rotates cookies, targeted revocation and password change invalidate sessions', async () => {
  const second = await login(cookie)
  expect(second === cookie).toBe(false)
  const id = (await session(second))?.session.id
  expect(Boolean(id)).toBe(true)
  expect((await rpc('revokeSession', { id }, cookie)).status).toBe(200)
  expect((await session(second)) === null).toBe(true)
  expect(Boolean(await session(cookie))).toBe(true)
  const third = await login()
  const fourth = await login()
  expect(Boolean(await session(third)) && Boolean(await session(fourth))).toBe(true)
  const changed = await auth(
    'change-password',
    {
      currentPassword: owner.password,
      newPassword: randomSecret(),
      revokeOtherSessions: false,
    },
    cookie,
  )
  expect(changed.status).toBe(200)
  const replacement = sessionCookie(changed)
  expect(replacement === cookie).toBe(false)
  expect((await session(third)) === null).toBe(true)
  expect((await session(fourth)) === null).toBe(true)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM session').first('n')).toBe(1)
  expect((await session(cookie)) === null).toBe(true)
  expect(Boolean(await session(replacement))).toBe(true)
  cookie = replacement
})

test('renewal with a stale generation reports the current disconnected state', async () => {
  expect(Boolean(await session(cookie))).toBe(true)
  const response = await rpc('renewConnection', { generation: 1 }, cookie)
  expect(response.status).toBe(200)
  const raw = await response.text()
  expect(raw.match(/disconnected|reconnect|unauthorized|error|status/g)).toContain('disconnected')
})

test('owner pages and subsequent anonymous requests are private and omit credentials', async () => {
  const { token } = await createToken(env.DB, { name: 'page fixture', scopes: ['drive.read'] })
  for (const path of [
    '/',
    '/apps',
    '/apps/codex',
    '/connect',
    '/consent',
    '/settings',
    '/settings/advanced',
    '/settings/general',
    '/settings/quark',
    '/settings/security',
    '/transfers',
    '/login',
    '/setup',
    '/reference',
    '/openapi.json',
  ]) {
    for (const signedIn of [true, false]) {
      const res = await worker(path, {
        headers: { cookie: signedIn ? cookie : '', accept: 'text/html' },
      })
      privateResponse(res)
      expect([200, 302, 307, 308], path).toContain(res.status)
      if (signedIn && path === '/') expect(res.status).toBe(200)
      const text = await res.text()
      const secrets = [
        env.BETTER_AUTH_SECRET,
        bundled.signKey,
        bundled.clientId,
        owner.password,
        token,
        cookie.split('=')[1],
      ]
      if (!signedIn) secrets.push(owner.email)
      expect(
        secrets.some((s) => text.includes(s)),
        path,
      ).toBe(false)
      if (!signedIn && !['/login', '/reference', '/openapi.json'].includes(path))
        expect(res.headers.get('location')?.includes('/login'), path).toBe(true)
    }
  }
})

const sample = examples(false)
async function oauthCredentials(scope = 'drive.read offline_access') {
  const callback = 'https://app.example.org/callback'
  const { clientId, clientSecret } = await registerManual(
    new Request(origin, { headers: { cookie, origin } }),
    env,
    {
      name: 'REST isolation',
      callback,
      method: 'client_secret_post',
    },
  )
  const verifier = randomSecret()
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  )
  const resource = `${origin}/mcp`
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    scope,
    prompt: 'consent',
    response_type: 'code',
    resource,
    state: crypto.randomUUID(),
  })
  const authorize = () =>
    worker(`/api/auth/oauth2/authorize?${params}`, { headers: { cookie, accept: 'text/html' } })
  expect((await authorize()).status).toBe(400)
  params.set('code_challenge_method', 'S256')
  params.set('code_challenge', challenge)
  for (const other of [
    callback.replace('/callback', '/Callback'),
    `${callback}/`,
    `${callback}?view=1`,
    callback.replace('.org/', '.org:8443/'),
  ]) {
    params.set('redirect_uri', other)
    const res = await authorize()
    expect(res.headers.get('location')?.includes('/consent') ?? false).toBe(false)
  }
  params.set('redirect_uri', callback)
  const authorizeResult = await authorize()
  expect(authorizeResult.status).toBe(302)
  const location = new URL(authorizeResult.headers.get('location') ?? '', origin)
  expect(location.pathname).toBe('/consent')
  const approved = await auth(
    'oauth2/consent',
    { oauth_query: location.search.slice(1), accept: true },
    cookie,
  )
  expect(approved.status).toBe(200)
  const code = new URL((await approved.json<{ url: string }>()).url).searchParams.get('code')
  if (!code) throw Error('Missing authorization code')
  const issued = await worker('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: verifier,
      resource,
      redirect_uri: callback,
    }).toString(),
  })
  expect(issued.status).toBe(200)
  const grant = await issued.json<{ access_token: string; refresh_token: string }>()
  expect(Boolean(grant.refresh_token)).toBe(true)
  expect((await catalogue(grant.access_token)).has('quark_browse')).toBe(true)
  return { ...grant, clientId }
}
test('a paired script moves files for its app only while the app has access', async () => {
  const grant = await oauthCredentials('drive.read transfer offline_access')
  const other = await oauthCredentials()
  const secret = `qdm_${randomSecret()}`
  const code = await sha256(secret)
  async function call(token: string, name: string, request: Record<string, unknown>) {
    const res = await worker('/mcp', {
      method: 'POST',
      headers: {
        ...json,
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { request } },
      }),
    })
    return { status: res.status, frame: frameOf(await res.text()) }
  }
  const pair = (token: string, value = code) =>
    call(token, 'quark_transfers_change', { action: 'pair_script', code: value })
  const rest = async (path: string, init: RequestInit = {}) =>
    (
      await worker(`/api/v1${path}`, {
        ...init,
        headers: { ...json, authorization: `Bearer ${secret}` },
      })
    ).status

  const guide = await call(other.access_token, 'quark_guide', { action: 'get' })
  const { setup, files } = guide.frame.result.structuredContent.data
  expect(setup.connect).toContain(`--url ${origin}`)
  expect(setup.install).toContain(setup.sha256)
  for (const { path } of files) {
    const read = await call(other.access_token, 'quark_guide', { action: 'get', path })
    expect(read.frame.result.isError, path).toBeFalsy()
  }

  expect(await rest('/transfers')).toBe(401)
  const refused = await pair(other.access_token)
  expect(refused.frame.error ?? refused.frame.result.isError).toBeTruthy()
  expect(await rest('/transfers')).toBe(401)
  expect(
    (await pair(grant.access_token)).frame.result.structuredContent.data.expiresAt,
  ).toBeGreaterThan(Date.now())
  const id = crypto.randomUUID()
  await env.DB.prepare(
    "INSERT INTO transfers(id,principal,direction,name,status,size,created_at,updated_at,details) VALUES(?,?,'upload','a','pending',1,1,1,?)",
  )
    .bind(
      id,
      `oauth:${grant.clientId}`,
      JSON.stringify({
        id,
        direction: 'upload',
        name: 'a',
        size: 1,
        directory: false,
        createdAt: 1,
      }),
    )
    .run()
  expect(await rest(`/transfers/${id}`)).toBe(200)
  expect(await rest('/files')).toBe(403)
  expect(await rest(`/downloads/${id}/grant`, { method: 'POST', body: '{}' })).toBe(403)
  // It cannot extend itself or act as an MCP client.
  const body = JSON.stringify({ code: '1'.repeat(64) })
  expect(await rest('/transfers/pair', { method: 'POST', body })).toBe(403)
  expect((await pair(secret, '1'.repeat(64))).status).toBe(401)

  await env.DB.prepare('UPDATE script_keys SET expires_at=? WHERE digest=?')
    .bind(Date.now() - 1, code)
    .run()
  expect(await rest('/transfers')).toBe(401)
  await pair(grant.access_token)
  expect(await rest('/transfers')).toBe(200)
  await unlink(env.DB, grant.clientId)
  expect(await rest('/transfers')).toBe(401)
})
test('MCP OAuth access and refresh credentials never authenticate REST operations', async () => {
  const grant = await oauthCredentials()
  for (const op of operations) {
    const path = op.rest.path.replace(/\{(\w+)\}/g, (_, key) =>
      encodeURIComponent(String(sample[op.id][key])),
    )
    for (const token of [grant.access_token, grant.refresh_token]) {
      const response = await worker(`/api/v1${path}`, {
        method: op.rest.method,
        headers: { authorization: `Bearer ${token}` },
      })
      expect(response.status, op.id).toBe(401)
      await response.body?.cancel()
    }
  }
}, 30000)
function frameOf(raw: string) {
  return JSON.parse(
    raw
      .split('\n')
      .find((line) => line.startsWith('data:'))
      ?.slice(5) ?? raw,
  )
}
async function catalogue(token: string) {
  const result = await worker('/mcp', {
    method: 'POST',
    headers: {
      ...json,
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  expect(result.status).toBe(200)
  const tools: { name: string; inputSchema: unknown }[] = frameOf(await result.text()).result.tools
  return new Map(tools.map((t) => [t.name, JSON.stringify(t.inputSchema)]))
}
function containsAction(schema: string | undefined, action: string) {
  return (
    !!schema && (schema.includes(`"const":"${action}"`) || schema.includes(`"enum":["${action}"]`))
  )
}
test('job resume remains discoverable but needs the original scope', async () => {
  const jobId = crypto.randomUUID()
  const pat = await createToken(env.DB, {
    name: 'job control',
    scopes: scopes.filter((s) => s !== 'ai'),
  })
  const stub = env.JOBS.getByName(jobId)
  const journal = {
    info: {
      id: jobId,
      kind: 'assistant.ask',
      status: 'paused',
      resumable: true,
      updatedAt: Date.now(),
    },
    state: { accountKey: 'fixture', taskId: 'existing', attempts: 1, time: 1 },
    step: 1,
    pending: false,
    due: Date.now(),
    principal: { kind: 'pat', id: pat.id, scopes: new Set(scopes) },
  }
  await runInDurableObject(stub, async (_, state) => state.storage.put('journal', journal))
  expect(containsAction((await catalogue(pat.token)).get('quark_jobs_change'), 'resume')).toBe(true)
  const headers = {
    ...json,
    authorization: `Bearer ${pat.token}`,
    accept: 'application/json, text/event-stream',
  }
  const res = await worker('/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'quark_jobs_change',
        arguments: { request: { action: 'resume', id: jobId } },
      },
    }),
  })
  expect(res.status).toBe(200)
  const frame = frameOf(await res.text())
  expect(frame.result?.isError).toBe(true)
  expect(JSON.parse(frame.result.content[0].text).error.code).toBe('forbidden')
  expect((await worker(`/api/v1/jobs/${jobId}/resume`, { method: 'POST', headers })).status).toBe(
    403,
  )
  await runInDurableObject(stub, async (_, state) => {
    expect(await state.storage.get('journal')).toEqual(journal)
    expect(await state.storage.getAlarm()).toBeNull()
  })
})
test('registry HTTP routes enforce bearer authentication and scope before dispatch', async () => {
  const full = await createToken(env.DB, { name: 'positive control', scopes: [...scopes] })
  const positive = await catalogue(full.token)
  const clients = new Map<string, { token: string; tools: Map<string, string> }>()
  for (const scope of [...scopes, 'job']) {
    // A public job can require drive.write, share or ai. Test its dynamic scope separately.
    const granted = scopes.filter((s) =>
      scope === 'job' ? !['drive.write', 'share', 'ai'].includes(s) : s !== scope,
    )
    const { token } = await createToken(env.DB, { name: `without ${scope}`, scopes: granted })
    clients.set(scope, { token, tools: await catalogue(token) })
  }
  const revoked = await createToken(env.DB, { name: 'former', scopes: ['drive.read'] })
  const expired = await createToken(env.DB, { name: 'expired', scopes: ['drive.read'] })
  await env.DB.prepare('UPDATE personal_tokens SET created_at=?, expires_at=? WHERE id=?')
    .bind(Date.now() - 86400001, Date.now() - 1, expired.id)
    .run()
  await revokeToken(env.DB, revoked.id)
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
  for (const op of operations) {
    const values = { ...sample[op.id] }
    const path =
      '/api/v1' +
      op.rest.path.replace(/\{(\w+)\}/g, (_, key) => {
        const value = values[key]
        delete values[key]
        return encodeURIComponent(String(value))
      })
    const { method } = op.rest
    const rest = (headers: Record<string, string>) =>
      worker(path, {
        method,
        headers: { ...json, ...headers },
        body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(values),
      })
    const mcp = op.mcp
    const tool = (headers: Record<string, string>) => {
      if (!('tool' in mcp)) throw Error('REST only')
      return worker('/mcp', {
        method: 'POST',
        headers: { ...json, ...headers, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: mcp.tool,
            arguments: { request: { action: mcp.action, ...sample[op.id] } },
          },
        }),
      })
    }
    const denied: Record<string, string>[] = [
      {},
      { cookie },
      bearer(revoked.token),
      bearer(expired.token),
    ]
    for (const headers of denied) {
      for (const send of 'tool' in mcp ? [rest, tool] : [rest]) {
        const res = await send(headers)
        expect(res.status, op.id).toBe(401)
        privateResponse(res)
        await res.body?.cancel()
      }
    }
    // Status and the public guide accept any non-empty granted scope.
    const client = clients.get(op.scope)
    if (!client) throw Error('Unknown operation scope')
    const headers = bearer(client.token)
    const status = op.id === 'account.status' || op.id === 'guide.get'
    const response = await rest(headers)
    expect(response.status, op.id).toBe(status ? 200 : 403)
    await response.body?.cancel()
    if ('tool' in mcp) {
      expect(op.input.safeParse(sample[op.id]).success, op.id).toBe(true)
      expect(containsAction(positive.get(mcp.tool), mcp.action), op.id).toBe(true)
      expect(containsAction(client.tools.get(mcp.tool), mcp.action), op.id).toBe(status)
      const result = await tool(headers)
      expect(result.status, op.id).toBe(200)
      const raw = await result.text()
      const frame = frameOf(raw)
      if (op.id === 'guide.get')
        expect(frame.result?.structuredContent?.data?.text).toContain('Transfers')
      else if (status) expect(frame.result?.structuredContent?.data?.phase).toBe('disconnected')
      else if (frame.error) expect([-32601, -32602], op.id).toContain(frame.error.code)
      else {
        expect(frame.result?.isError, op.id).toBe(true)
        expect(frame.result?.structuredContent, op.id).toBeUndefined()
      }
    }
  }
}, 30000)
