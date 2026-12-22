import { env } from 'cloudflare:workers'
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { test, expect, beforeAll, vi } from 'vitest'
import { AppError } from '../../src/shared/errors'
import { scopes } from '../../src/shared/scopes'
import { operations, type OpContext, type OperationDef } from '../../src/server/registry'
import { context } from '../../src/server/registry/context'
import { rest } from '../../src/server/http/rest'
import { mcp } from '../../src/server/mcp/tools'
import { examples } from '../../src/server/http/examples'
import { seal } from '../../src/server/crypto'
import { dummy, fakeQuark } from '../fixtures/fake-quark'
import { fixture, ok } from './share-fixture'
import { resolve } from '../../src/server/domain/share/handles'
import { plan, previewRequest, validate } from '../../src/server/domain/rename/plan'
import baseline from '../fixtures/skill-operations.json'
const origin = 'https://example.org'
const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}
const principal = { kind: 'pat' as const, id: 'parity', scopes: new Set(scopes) }
const sample = examples(false)
type Fields = Record<string, unknown>
function request(op: OperationDef, fields: Fields) {
  const values = { ...fields }
  const path = op.rest.path.replace(/\{(\w+)\}/g, (_, key) => {
    const value = values[key]
    delete values[key]
    return encodeURIComponent(String(value))
  })
  const url = new URL(`/api/v1${path}`, origin)
  const method = op.rest.method
  const query = method === 'GET' || method === 'DELETE'
  if (query)
    for (const [key, value] of Object.entries(values)) url.searchParams.set(key, String(value))
  return new Request(url, { method, headers, body: query ? undefined : JSON.stringify(values) })
}
function tool(op: OperationDef, fields: Fields) {
  if (!('tool' in op.mcp)) throw Error(op.id)
  return new Request(`${origin}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: op.mcp.tool,
        arguments: { request: { action: op.mcp.action, ...fields } },
      },
    }),
  })
}
interface Limit {
  min?: number
  max?: number
  minLength?: number
  minItems?: number
  maxItems?: number
  documentedMax?: number
  batchSize?: number
  maxName?: number
  hex?: number
  values?: string[]
}
interface Command {
  id: string
  operation: string
  input: Fields
  defaults: Fields
  limits: Record<string, Limit | undefined>
  variants?: Fields[]
  continuations?: string[]
  continuationInput?: Fields
  effectiveDefaults?: Fields
}
interface Probe {
  fields: Fields
  reject?: boolean
  batchSize?: number
}
function* boundaries(name: string, limit: Limit): Generator<Probe> {
  const at = (value: unknown, reject = false) => ({ fields: { [name]: value }, reject })
  if (limit.min) {
    yield at(limit.min)
    yield at(limit.min - 1, true)
    yield at(1.5, true)
  }
  if (limit.max) {
    yield at(limit.max)
    yield at(limit.max + 1, true)
  }
  if (limit.minLength) {
    yield at('x'.repeat(limit.minLength))
    yield at('x'.repeat(limit.minLength - 1), true)
  }
  // The Skill documents 50 characters but does not enforce a rejection above it.
  if (limit.documentedMax) yield at('x'.repeat(limit.documentedMax))
  if (limit.minItems) yield at([], true)
  if (limit.maxItems) {
    const fids = Array.from({ length: limit.maxItems }, (_, i) => String(i))
    yield at(fids)
    yield at([...fids, 'extra'], true)
  }
  if (limit.hex) {
    yield at('a'.repeat(limit.hex))
    yield at('a'.repeat(limit.hex - 1), true)
    yield at('a'.repeat(limit.hex + 1), true)
    yield at('z'.repeat(limit.hex), true)
  }
  if (limit.values) {
    for (const value of limit.values) yield at(value)
    yield at('invalid-choice', true)
  }
  if (limit.maxName) {
    const item = { fid: 'one', old_name: 'a', new_name: 'b'.repeat(limit.maxName) }
    yield at([item])
    yield at([{ ...item, new_name: `${item.new_name}b` }], true)
  }
  if (limit.batchSize) {
    const items = Array.from({ length: limit.batchSize + 1 }, (_, i) => ({
      fid: String(i),
      old_name: 'a',
      new_name: 'b',
    }))
    yield { ...at(items), batchSize: limit.batchSize }
  }
}
function* probes(item: Command): Generator<Probe> {
  yield { fields: {} }
  for (const fields of item.variants ?? []) yield { fields }
  for (const [name, limit] of Object.entries(item.limits)) if (limit) yield* boundaries(name, limit)
}
async function effectiveDefaults(item: Command, data: Fields) {
  const detail = ok({
    token_info: { stoken: 'fixture' },
    detail_info: { total: 1, list: [{ fid: 'one' }] },
  })
  const f = fixture(detail, detail, ok({ task_id: 'task' }))
  if (item.operation === 'share.detail') {
    const { data: result } = await f.run(item.operation, data)
    const handle = await resolve(f.ctx, 'original', { handle: String(result.handle) })
    expect({ pdirFid: handle.folder }).toEqual(item.effectiveDefaults)
  } else if (item.operation === 'share.save') {
    const approval = await f.run(item.operation, data).catch((e: AppError) => e.options.preview)
    if (!approval || !('confirmationId' in approval)) throw Error('Expected a save-all preview')
    await f.run(item.operation, { ...data, confirmationId: approval.confirmationId })
    await f.step()
    expect({ saveAll: f.calls.at(-1)?.body?.save_all }).toEqual(item.effectiveDefaults)
  } else throw Error(item.id)
}
async function seedAccount() {
  const stub = env.ACCOUNT.getByName('account')
  const cipher = await seal(
    env.BETTER_AUTH_SECRET,
    'quark-credentials',
    '1',
    JSON.stringify({
      accessToken: 'demo-access',
      deviceId: 'demo-device',
      userId: 'example',
      expiresAt: null,
    }),
  )
  await runInDurableObject(stub, async (_, state) => {
    await state.storage.put('account', {
      generation: 1,
      device: 'demo-device',
      grant: {
        epoch: 'demo',
        cipher,
        expiresAt: null,
        lastSuccessAt: Date.now(),
        nextRefreshAt: null,
      },
    })
  })
}
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
async function checkCommand(item: Command) {
  const ctx = context(env, principal, new Request(origin), 'test')
  ctx.quark.accountKey = async () => 'demo'
  ctx.jobs.start = async () => {
    throw Error('Unexpected dispatch')
  }
  const op = operations.find((o) => o.id === item.operation && o.skill.includes(item.id))
  if (!op) throw Error(item.id)
  const calls: Fields[] = []
  if (item.id === 'auth.logout') await seedAccount()
  const initial = { run: op.run, binding: op.binding, preview: op.preview }
  const capture = async (c: OpContext, data: Fields): Promise<never> => {
    // Assistant reports its documented 100-FID error in the handler.
    if (
      item.operation === 'assistant.ask' &&
      Array.isArray(data.fids) &&
      data.fids.length > Number(item.limits.fids?.maxItems)
    ) {
      await initial.run(c, data)
      throw Error('Missing assistant limit')
    }
    // Rename lists every faulty row in its result instead of rejecting the request.
    if (op.id === 'rename.preview' && 'errors' in validate(previewRequest.parse(data)))
      throw new AppError('invalid_input')
    calls.push(data)
    throw new AppError('not_implemented')
  }
  if (op.confirm) {
    op.binding = capture
    op.preview = capture
  } else op.run = capture
  const base: Fields[] = []
  try {
    for (const probe of probes(item)) {
      const fields = { ...item.input, ...probe.fields }
      calls.length = 0
      const code = probe.reject ? 'invalid_input' : 'not_implemented'
      await expect(rest(request(op, fields), ctx)).rejects.toMatchObject({ code })
      const reply = await mcp(tool(op, fields), ctx)
      const text = await reply.text()
      if (probe.reject) {
        expect(text).toMatch(/invalid_input|input validation error|-32602/i)
        expect(calls).toHaveLength(0)
        continue
      }
      expect(text).toContain(code)
      // null denotes an intentionally absent field. No parser computes this oracle.
      const expected = Object.fromEntries(
        Object.entries({ ...item.defaults, ...fields }).filter(([, v]) => v !== null),
      )
      expect(calls, item.id).toStrictEqual([expected, expected])
      if (!base.length) base.push(...calls)
      if (probe.batchSize)
        for (const data of calls) {
          const { counts } = await plan({
            items: data.items as Parameters<typeof plan>[0]['items'],
          })
          expect(counts).toMatchObject({ executable: probe.batchSize, remaining: 1 })
        }
    }
  } finally {
    Object.assign(op, initial)
  }
  if (item.effectiveDefaults) for (const data of base) await effectiveDefaults(item, data)
  for (const operation of item.continuations ?? []) {
    await checkCommand({
      id: item.id,
      operation,
      input: item.continuationInput ?? {},
      defaults: {},
      limits: { batchId: item.limits.batchId },
    })
  }
}
test.each(baseline.operations)('REST and MCP match the Skill for $id', async (item) =>
  checkCommand(item),
)
test('login directs both interfaces to the dashboard without accepting a manual credential', async () => {
  await env.DB.prepare('INSERT INTO installation(id,user_id,origin,created_at) VALUES(1,?,?,1)')
    .bind('admin', origin)
    .run()
  const ctx = context(env, principal, new Request(origin), 'login')
  const login = operations.find((op) => op.skill.includes('auth.login'))
  if (!login) throw Error('Missing login')
  const result = await rest(request(login, {}), ctx)
  expect(await result.json()).toEqual({ data: { url: `${origin}/connect` } })
  expect(await (await mcp(tool(login, {}), ctx)).text()).toContain(`${origin}/connect`)
  await expect(rest(request(login, { token: 'local' }), ctx)).rejects.toMatchObject({
    code: 'invalid_input',
  })
  expect(await (await mcp(tool(login, { token: 'local' }), ctx)).text()).not.toContain(
    `${origin}/connect`,
  )
})
test('search and share creation traverse the account object and signed agent gate', async () => {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO app_keys(slot,client_id,sign_key,version,fetched_at,last_checked_at) VALUES('current',?,?,?,1,1)",
  )
    .bind(dummy.clientId, dummy.signKey, dummy.version)
    .run()
  const ctx = context(env, principal, new Request(origin), 'gate')
  await seedAccount()
  const replies = [{ file_list: [], has_more: false }, { share_url: 'https://pan.quark.cn/s/demo' }]
  const paths: string[] = []
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const data = replies.shift()
    if (!data) throw Error('Unexpected agent request')
    const fake = fakeQuark(Response.json({ status: 0, data }))
    const url = new URL(String(input))
    paths.push(url.pathname)
    return fake.send(url, init ?? {})
  })
  try {
    for (const id of ['files.search', 'share.create']) {
      const op = operations.find((o) => o.id === id)
      if (!op) throw Error(id)
      const response = await rest(request(op, sample[id]), ctx)
      expect(response.status).toBe(200)
    }
    expect(paths).toEqual(['/agent/v1/file/search', '/agent/v1/share/create'])
  } finally {
    mock.mockRestore()
  }
})
