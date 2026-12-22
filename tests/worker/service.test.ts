import { env, exports } from 'cloudflare:workers'
import {
  applyD1Migrations,
  type D1Migration,
  runInDurableObject,
  runDurableObjectAlarm,
} from 'cloudflare:test'
import { test, expect, beforeAll } from 'vitest'
import { z } from 'zod'
import { sha256, seal } from '../../src/server/crypto'
import { defineOperation, execute, operations } from '../../src/server/registry'
import { context } from '../../src/server/registry/context'
import { wireInput } from '../../src/server/registry/operation'
import { confirmations } from '../../src/server/registry/confirmations'
import type { Principal } from '../../src/server/registry/principal'
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[]
    }
  }
}
const url = 'https://example.org'
const path = '/api/v1/account/status'
const token = `qdm_${'a'.repeat(43)}`
const authorization = `Bearer ${token}`
const p: Principal = { kind: 'pat', id: 'test', scopes: new Set(['drive.write']) }
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO personal_tokens(id,name,digest,last_four,scopes,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
  )
    .bind('test', 'fixture', await sha256(token), 'aaaa', '["share"]', now, now + 600000)
    .run()
})
test('REST accepts PAT with any scope for status, rejects sessions and OAuth', async () => {
  for (const headers of [
    new Headers({ cookie: 'session=demo' }),
    new Headers({ authorization: 'Bearer oauth' }),
  ]) {
    const r = await exports.default.fetch(url + path, { headers })
    expect(r.status).toBe(401)
  }
  const r = await exports.default.fetch(url + path, { headers: { authorization } })
  expect(r.status).toBe(200)
  expect(await r.json()).toMatchObject({
    data: { phase: 'disconnected', generation: 0, expiresAt: null },
  })
  expect(r.headers.get('cache-control')).toContain('no-store')
  expect(
    await env.DB.prepare('SELECT last_used_at FROM personal_tokens').first('last_used_at'),
  ).toBeTypeOf('number')
})
test('reserved prefixes never fall through to Start', async () => {
  for (const prefix of [
    '/api/v1',
    '/api/auth',
    '/mcp',
    '/.well-known',
    '/reference',
    '/skill',
    '/healthz',
    '/openapi.json',
  ]) {
    const r = await exports.default.fetch(`${url + prefix}/missing`)
    expect(r.status).toBe(404)
    expect(await r.json()).toMatchObject({ error: { code: 'not_found' } })
  }
})
test.each(['2025-11-25', '2026-07-28'])('MCP %s lists and runs account.status', async (version) => {
  const modern = version === '2026-07-28'
  async function send(method: string, args: Record<string, unknown> = {}) {
    const params = modern
      ? {
          ...args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        }
      : args
    const response = await exports.default.fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(modern ? { 'MCP-Protocol-Version': version, 'MCP-Method': method } : {}),
        ...(method === 'tools/call' ? { 'MCP-Name': 'quark_account' } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const raw = await response.text()
    expect(response.status).toBe(200)
    const json = JSON.parse(
      raw
        .split('\n')
        .find((s) => s.startsWith('data:'))
        ?.slice(5) ?? raw,
    )
    expect(json.error).toBeUndefined()
    return json.result
  }
  if (modern) expect((await send('server/discover')).supportedVersions).toContain(version)
  else
    expect(
      (
        await send('initialize', {
          protocolVersion: version,
          clientInfo: { name: 'test', version: '1' },
          capabilities: {},
        })
      ).protocolVersion,
    ).toBe(version)
  const list = await send('tools/list')
  expect(list.tools).toContainEqual(
    expect.objectContaining({
      name: 'quark_account',
      annotations: expect.objectContaining({ readOnlyHint: true }),
    }),
  )
  const result = await send('tools/call', {
    name: 'quark_account',
    arguments: { request: { action: 'status' } },
  })
  expect(result.structuredContent).toMatchObject({ data: { phase: 'disconnected' } })
})
test('published tool patterns avoid syntax that Python clients reject', () => {
  const patterns: string[] = []
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (key === 'pattern' && typeof item === 'string') patterns.push(item)
      else walk(item)
    }
  }
  for (const op of operations) walk(z.toJSONSchema(wireInput(op), { io: 'input' }))
  expect(patterns.length).toBeGreaterThan(0)
  expect(patterns.filter((pattern) => /\\p\{/i.test(pattern))).toEqual([])
})
test('confirmation binds principal, operation and canonical input, expires, and cannot race', async () => {
  let clock = 0
  const c = confirmations(env, p, () => clock)
  const { confirmationId: id } = await c.issue('op', { a: 1, b: 2 }, 'Preview')
  expect(await c.consume(id, 'op', { a: 2, b: 1 })).toBe(false)
  expect(await c.consume(id, 'other', { a: 1, b: 2 })).toBe(false)
  expect(
    await confirmations(env, { ...p, id: 'other' }, () => clock).consume(id, 'op', { a: 1, b: 2 }),
  ).toBe(false)
  expect(
    (
      await Promise.all([c.consume(id, 'op', { b: 2, a: 1 }), c.consume(id, 'op', { a: 1, b: 2 })])
    ).sort(),
  ).toEqual([false, true])
  const second = await c.issue('op', {}, 'Preview')
  clock = second.expiresAt
  expect(await c.consume(second.confirmationId, 'op', {})).toBe(false)
})
test('scope check precedes dispatch, approval precedes mutation, replay does not consume twice', async () => {
  let calls = 0
  const op = defineOperation({
    id: 'demo',
    scope: 'drive.write',
    summary: 'Apply',
    description: 'Apply',
    effect: 'write',
    confirm: 'token',
    idempotent: false,
    input: z.object({ n: z.number() }),
    output: z.number(),
    rest: { method: 'POST', path: '/demo' },
    mcp: { tool: 'quark_files_change', action: 'demo' },
    skill: [],
    async run(_, input) {
      calls++
      return { data: input.n }
    },
  })
  const ctx = context(env, p, new Request(url, { headers: { 'Idempotency-Key': 'test' } }), 'id')
  await expect(
    execute(op, { ...ctx, principal: { ...p, scopes: new Set() } }, { n: 1 }),
  ).rejects.toMatchObject({ code: 'forbidden' })
  await expect(execute(op, ctx, { n: 1 })).rejects.toMatchObject({
    code: 'confirmation_required',
    options: { preview: { summary: 'Apply' } },
  })
  const { confirmationId } = await ctx.confirmations.issue('demo', { n: 1 }, 'Apply')
  expect(await execute(op, ctx, { n: 1, confirmationId })).toEqual({ data: 1 })
  expect(await execute(op, ctx, { n: 1, confirmationId })).toEqual({ data: 1 })
  await expect(execute(op, ctx, { n: 2 })).rejects.toMatchObject({ code: 'conflict' })
  expect(calls).toBe(1)
})
test('conditional approval asks only when preview returns a summary and frees the key', async () => {
  const runs: number[] = []
  const op = defineOperation({
    id: 'demo.conditional',
    scope: 'drive.write',
    summary: 'Apply',
    description: 'Apply',
    effect: 'write',
    confirm: 'conditional',
    idempotent: false,
    input: z.object({ n: z.number() }),
    output: z.number(),
    rest: { method: 'POST', path: '/demo-conditional' },
    mcp: { tool: 'quark_files_change', action: 'demo_conditional' },
    skill: [],
    async preview(_, input) {
      if (input.n < 0) throw new Error('preview failed')
      return input.n > 10 ? `Apply ${input.n}` : null
    },
    async run(_, input) {
      runs.push(input.n)
      return { data: input.n }
    },
  })
  const ctx = (key: string) =>
    context(env, p, new Request(url, { headers: { 'Idempotency-Key': key } }), 'id')
  expect(await execute(op, ctx('small'), { n: 1 })).toEqual({ data: 1 })
  const large = ctx('large')
  const refusal = await execute(op, large, { n: 11 }).catch((e) => e)
  expect(refusal).toMatchObject({
    code: 'confirmation_required',
    options: { preview: { summary: 'Apply 11' } },
  })
  expect(runs).toEqual([1])
  const { confirmationId } = refusal.options.preview
  expect(await execute(op, large, { n: 11, confirmationId })).toEqual({ data: 11 })
  expect(await execute(op, large, { n: 11 })).toEqual({ data: 11 })
  await expect(execute(op, ctx('other'), { n: 11, confirmationId })).rejects.toMatchObject({
    code: 'confirmation_required',
  })
  await expect(execute(op, ctx('retry'), { n: -1 })).rejects.toThrow('preview failed')
  expect(await execute(op, ctx('retry'), { n: 2 })).toEqual({ data: 2 })
  expect(runs).toEqual([1, 11, 2])
})
test('account persists identity and decrypts only the matching credential generation', async () => {
  const stub = env.ACCOUNT.getByName('fixture')
  expect(await stub.clientDeviceId()).toEqual(await stub.clientDeviceId())
  const cipher = await seal(
    env.BETTER_AUTH_SECRET,
    'quark-credentials',
    '1',
    JSON.stringify({ expiresAt: null, userId: 'dummy', accessToken: 'fake' }),
  )
  await runInDurableObject(stub, async (_, state) => {
    await state.storage.put({
      generation: 1,
      credentials: { generation: 1, cipher, lastSuccessAt: 123 },
    })
  })
  expect(await stub.status()).toMatchObject({ phase: 'connected', expiresAt: null, generation: 1 })
})

test('alarm commits intent before dispatch and publishes only to the owner', async () => {
  const stub = env.JOBS.getByName('fixture')
  const kind = 'test-job'
  let intent = false
  await runInDurableObject(stub, async (instance, state) => {
    Object.defineProperty(instance, 'handlers', {
      value: [
        {
          kind,
          async run() {
            intent = !!(await state.storage.get<{ pending: boolean }>('journal'))?.pending
            return { state: { done: true }, status: 'completed', summary: 'finished' }
          },
        },
      ],
    })
    await instance.start('fixture', kind, {}, p)
    const journal = await state.storage.get<Record<string, unknown>>('journal')
    await state.storage.put('journal', { ...journal, due: 0 })
    await state.storage.setAlarm(Date.now() + 60000)
  })
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(intent).toBe(true)
  expect(await runDurableObjectAlarm(stub)).toBe(false)
  const ctx = context(env, p, new Request(url), 'id')
  expect(await ctx.jobs.get('fixture')).toMatchObject({ status: 'completed', summary: 'finished' })
  const other = context(env, { ...p, id: 'another' }, new Request(url), 'id')
  await expect(other.jobs.get('fixture')).rejects.toMatchObject({ code: 'not_found' })
})
test('OpenAPI serves both production languages', async () => {
  for (const locale of ['en', 'zh']) {
    const response = await exports.default.fetch(`${url}/openapi.json`, {
      headers: { 'accept-language': locale },
    })
    expect(await response.json()).toMatchObject({
      openapi: '3.1.0',
      paths: {
        [path]: {
          get: {
            operationId: 'account.status',
            summary: locale === 'zh' ? '连接状态' : 'Connection status',
          },
        },
      },
    })
  }
})
