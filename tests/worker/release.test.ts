import { applyD1Migrations, createScheduledController } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { expect, test, vi } from 'vitest'
import { requireRecentSession } from '../../src/server/auth/session'
import { claim, setupState } from '../../src/server/auth/setup'
import { createToken, randomSecret } from '../../src/server/auth/tokens'
import { AppKeys } from '../../src/server/quark/app-keys'
import worker from '../../src/worker'

test('fresh install, password session, personal REST and MCP access, scheduled check', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const origin = 'https://install.fixture.workers.dev'
  const request = new Request(origin, { method: 'POST', headers: { origin } })
  const fetchWorker = (path: string, init?: RequestInit) =>
    exports.default.fetch(origin + path, init)
  const page = await fetchWorker('/reference')
  expect(page.status).toBe(200)
  expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'")
  expect((await setupState(request, env)).installed).toBe(false)
  const credentials = { email: 'owner@example.org', password: randomSecret() }
  expect((await claim(request, env, credentials)).status).toBe('created')
  const signIn = await fetchWorker('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  })
  expect(signIn.status).toBe(200)
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')
  await requireRecentSession(new Request(origin, { headers: { origin, cookie } }))
  const { token } = await createToken(env.DB, { name: 'release', scopes: ['drive.read'] })
  const authorization = `Bearer ${token}`
  const path = '/api/v1/account/status'
  expect((await fetchWorker(path, { headers: { cookie } })).status).toBe(401)
  const disconnected = { data: { phase: 'disconnected' } }
  expect(await (await fetchWorker(path, { headers: { authorization } })).json()).toMatchObject(
    disconnected,
  )
  const response = await fetchWorker('/mcp', {
    method: 'POST',
    headers: {
      authorization,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'quark_account', arguments: { request: { action: 'status' } } },
    }),
  })
  expect(response.status).toBe(200)
  const raw = await response.text()
  const reply = JSON.parse(
    raw
      .split('\n')
      .find((s) => s.startsWith('data:'))
      ?.slice(5) ?? raw,
  )
  expect(reply.result.structuredContent).toMatchObject(disconnected)
  const keys = new AppKeys(env.DB)
  const before = await keys.diagnostics()
  expect(before.lastCheckedAt).toBeNull()
  const network = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json({ data: { config: { qkPanVersion: before.version } } }),
    )
  try {
    await worker.scheduled(createScheduledController({ cron: '0 19 * * *' }), env)
    expect(network.mock.calls.length).toBe(1)
    expect(await keys.diagnostics()).toMatchObject({
      lastCheckedAt: expect.any(Number),
      lastError: null,
    })
  } finally {
    network.mockRestore()
  }
})
