import { env } from 'cloudflare:workers'
import { applyD1Migrations, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test'
import { jobs as renameJobs } from '../../src/server/domain/rename/jobs'
import type { JobContext } from '../../src/server/durable/jobs'
import { test, expect, beforeEach, beforeAll } from 'vitest'
import { fixture, principal } from './files-fixture'
import { storage } from '../../src/server/domain/rename/store'
import { rest } from '../../src/server/http/rest'
import { mcp } from '../../src/server/mcp/tools'
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const items = [{ fid: 'one', old_name: 'a', new_name: 'b' }]
let batchId = ''
const input = { items, batchId }
beforeEach(() => {
  batchId = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
  input.batchId = batchId
})
function approval(data: Record<string, unknown>) {
  return {
    batchId: data.batchId,
    planId: data.planId,
    confirmationId: (data.confirmation as { confirmationId: string }).confirmationId,
  }
}
async function submit(f: ReturnType<typeof fixture>) {
  const pre = await f.call('rename.preview', input)
  await f.call('rename.submit', approval(pre.data))
  await f.step()
}
test('14001 cannot replay unchanged or bypass the new approval', async () => {
  const f = fixture(
    { status: -1, errno: 14001 },
    { status: 0, data: { finish: true, success_count: 1 } },
  )
  await submit(f)
  expect((await f.call('rename.status', { batchId })).data.status).toBe('needs_correction')
  await expect(f.call('rename.preview', input)).rejects.toMatchObject({ code: 'conflict' })
  const change = async (new_name: string) =>
    approval((await f.call('rename.preview', { batchId, items: [{ ...items[0], new_name }] })).data)
  const old = await change('c')
  const edit = await change('d')
  await expect(
    f.call('rename.correct', { ...edit, confirmationId: old.confirmationId }),
  ).rejects.toMatchObject({ code: 'confirmation_required' })
  await expect(f.call('rename.correct', old)).rejects.toMatchObject({
    code: 'confirmation_changed',
  })
  await f.call('rename.correct', edit)
  await f.step()
  expect(f.sent).toHaveLength(2)
  expect(f.sent[1].body).toEqual({
    batch_id: batchId,
    operation: 'RENAME',
    rename_list: [{ fid: 'one', origin_file_name: 'a', file_name: 'd' }],
  })
})
test('poll deadline survives restart and resume only queries the existing task', async () => {
  const f = fixture(
    { status: -1, errno: 14001, data: { task_id: 'accepted' } },
    { status: 0, data: { finish: 1, fail_count: 1, failed_results: [{ fid: 'one', errno: 17 }] } },
  )
  await submit(f)
  await expect(f.call('rename.revert', { batchId })).rejects.toMatchObject({ code: 'conflict' })
  async function clock(timeout: boolean) {
    const store = storage(env, principal, 'fixture', batchId)
    const record = await store.load()
    if (!record.forward) throw Error()
    record.forward.pollAfter = 1
    if (timeout) record.forward.deadline = 1
    await store.save(record)
  }
  await clock(true)
  expect(await f.step(0, true)).toMatchObject({ status: 'paused', summary: 'POLL_TIMEOUT' })
  await f.call('rename.resume', { batchId })
  await clock(false)
  await f.step(1, true)
  expect(f.sent).toHaveLength(2)
  expect(f.sent[1]).toMatchObject({ path: '/open/v1/task/query', body: { task_id: 'accepted' } })
  expect((await f.call('rename.resume', { batchId })).data).toMatchObject({
    status: 'success',
    cached: true,
    failCount: 1,
    failedResults: [{ fid: 'one', errno: 17 }],
  })
  expect(f.jobs).toHaveLength(2)
})
test('unknown outcome is cached and cannot be reverted or submitted again', async () => {
  const f = fixture({ status: 0, data: { finish: false } })
  await submit(f)
  expect((await f.call('rename.resume', { batchId })).data).toMatchObject({
    status: 'outcome_unknown',
    cached: true,
    unknownCount: 1,
  })
  await expect(f.call('rename.revert', { batchId })).rejects.toMatchObject({ code: 'conflict' })
  await expect(f.call('rename.preview', input)).rejects.toMatchObject({ code: 'conflict' })
  expect(f.jobs).toHaveLength(1)
})
test('revert uses the same batch, omits names, blocks forward work and caches completion', async () => {
  const f = fixture(
    { status: 0, data: { finish: true, success_count: 1 } },
    { status: 0, data: { finish: 1, success_count: 1 } },
  )
  await submit(f)
  const confirm = await f.call('rename.revert', { batchId }).then(
    () => {
      throw Error('approval required')
    },
    (e) => e.options.preview,
  )
  await f.call('rename.revert', { batchId, confirmationId: confirm.confirmationId })
  await f.step()
  expect(f.sent[1].body).toEqual({ batch_id: batchId, operation: 'REVERT' })
  expect((await f.call('rename.resume', { batchId })).data).toMatchObject({
    targetCount: 1,
    restoredCount: 1,
    cached: true,
  })
  await expect(f.call('rename.preview', input)).rejects.toMatchObject({ code: 'conflict' })
})
test('only one automatic same-ID retry on ambiguous transport status', async () => {
  const f = fixture({ status: -1, errno: 20001 }, { status: -1, errno: 53000 })
  await submit(f)
  expect(await f.step()).toMatchObject({ status: 'paused' })
  expect(f.sent[1]).toEqual(f.sent[0])
  expect((await f.call('rename.resume', { batchId })).data.status).toBe('running')
})
test('large REST and MCP previews and one approved 5000-entry upstream request', async () => {
  const f = fixture({ status: 0, data: { finish: 1, success_count: 5000 } })
  const rows = Array.from({ length: 5001 }, (_, i) => ({
    fid: String(i),
    old_name: 'a'.repeat(60),
    new_name: String(i),
  }))
  const req = (path: string, body: unknown) =>
    new Request(new URL(path, 'https://example.org'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    })
  const response = await rest(req('/api/v1/rename/preview', { items: rows }), f.ctx)
  const { data } = await response.json<{ data: Record<string, unknown> }>()
  expect(data).toMatchObject({ remaining: 1, askBeforeNext: true, executable: 5000 })
  const rpc = await mcp(
    req('/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'quark_rename_read',
        arguments: { request: { action: 'preview', items: rows.slice(0, 5000) } },
      },
    }),
    f.ctx,
  )
  const text = await rpc.text()
  expect(text.includes('"executable":5000')).toBe(true)
  await f.call('rename.submit', approval(data))
  await f.step()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].body?.rename_list).toHaveLength(5000)
  expect(f.jobs).toHaveLength(1)
  expect(
    await env.DB.prepare('SELECT count(*) FROM file_snapshots WHERE id=? AND expires IS NULL')
      .bind(data.planId)
      .first('count(*)'),
  ).toBeGreaterThan(1)
}, 30000)

test('a crashed submit with no persisted task is never replayed', async () => {
  const f = fixture()
  const r = await f.call('rename.preview', input)
  await f.call('rename.submit', approval(r.data))
  await f.step(0, true)
  expect((await f.call('rename.status', { batchId })).data.status).toBe('outcome_unknown')
  expect(f.sent).toHaveLength(0)
})
test('the same approval cannot start two jobs, including concurrent calls', async () => {
  const f = fixture()
  const r = await f.call('rename.preview', input)
  const attempts = await Promise.allSettled(
    [1, 2].map(() => f.call('rename.submit', approval(r.data))),
  )
  expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1)
  expect(f.jobs).toHaveLength(1)
})

test('the batch owns its job ID before a scheduling failure and resume reuses it', async () => {
  const f = fixture({ status: 0, data: { finish: true, success_count: 1 } })
  const pre = await f.call('rename.preview', input)
  const start = f.ctx.jobs.start
  let reserved: string | undefined
  f.ctx.jobs.start = async (_kind, _state, id) => {
    reserved = id
    throw Error('interrupted')
  }
  await expect(f.call('rename.submit', approval(pre.data))).rejects.toThrow('interrupted')
  expect(reserved).toBeTypeOf('string')
  expect((await f.call('rename.status', { batchId })).data.jobId).toBe(reserved)
  f.ctx.jobs.start = start
  await f.call('rename.resume', { batchId })
  expect(f.jobs[0].id).toBe(reserved)
  expect((await f.step()).status).toBe('completed')
  expect(f.sent.length).toBe(1)
})

test('accepted batch keeps polling after a write retry and several pauses', async () => {
  const f = fixture(
    { status: -1, errno: 53000 },
    { status: 0, data: { task_id: 'existing' } },
    { status: -1, errno: 429 },
    { status: -1, errno: 20001 },
    { status: 0, data: { finish: true, success_count: 1 } },
  )
  await submit(f)
  expect((await f.call('rename.status', { batchId })).data).toMatchObject({
    retries: 1,
    status: 'running',
  })
  await f.step()
  async function due() {
    const store = storage(env, principal, 'fixture', batchId)
    const record = await store.load()
    if (!record.forward) throw Error()
    record.forward.pollAfter = 1
    await store.save(record)
  }
  for (let i = 0; i < 2; i++) {
    await due()
    const paused = await f.step()
    expect(paused.status).toBe('paused')
    const status = await f.call('rename.status', { batchId })
    expect(status.data).toMatchObject({ taskId: 'existing', canResume: true })
    const resumed = await f.call('rename.resume', { batchId })
    expect(resumed.data.taskId).toBe('existing')
    expect(Number(resumed.data.pollAfter)).toBeGreaterThan(Date.now())
  }
  await due()
  expect((await f.step()).status).toBe('completed')
  expect(f.sent.slice(2).map((s) => s.body)).toEqual(Array(3).fill({ task_id: 'existing' }))
  expect(f.sent[0].body).toEqual(f.sent[1].body)
})
test('job projection keeps an unknown mutation distinct from a definite rejection', async () => {
  const f = fixture({ status: 0, data: { finish: false } })
  const pre = await f.call('rename.preview', input)
  await f.call('rename.submit', approval(pre.data))
  expect(await f.step()).toMatchObject({ status: 'unknown', resumable: false })
})
test('correction is a choice and cannot resume the rejected payload', async () => {
  const f = fixture({ status: -1, errno: 14001 })
  const pre = await f.call('rename.preview', input)
  await f.call('rename.submit', approval(pre.data))
  expect(await f.step()).toMatchObject({
    status: 'paused',
    pauseReason: 'needs_choice',
    resumable: false,
  })
})

test('a changed account spends the approval without dispatching any batch', async () => {
  const f = fixture()
  const pre = await f.call('rename.preview', input)
  const request = approval(pre.data)
  f.ctx.quark.accountKey = async () => 'other'
  await expect(f.call('rename.submit', request)).rejects.toMatchObject({
    code: 'confirmation_changed',
  })
  f.ctx.quark.accountKey = async () => 'fixture'
  await expect(f.call('rename.submit', request)).rejects.toMatchObject({
    code: 'confirmation_required',
  })
  expect(f.jobs).toHaveLength(0)
})
test('job-level continuation cannot resend an ambiguous write', async () => {
  const f = fixture({ status: -1, errno: 20001 }, { status: -1, errno: 20001 })
  await submit(f)
  await f.step()
  const status = (await f.call('rename.status', { batchId })).data
  expect(status).toMatchObject({
    unknownCount: 1,
    pendingCount: 0,
    resumable: false,
    canResume: true,
  })
  expect(await f.step()).toMatchObject({ status: 'paused', resumable: false })
  expect(f.sent).toHaveLength(2)
})
test('job-level resume of an accepted task backs off and queries without submitting', async () => {
  const f = fixture(
    { status: 0, data: { task_id: 'existing' } },
    { status: -1, errno: 11000 },
    { status: 0, data: { finish: 1, success_count: 1 } },
  )
  await submit(f)
  const due = async () => {
    const store = storage(env, principal, 'fixture', batchId)
    const r = await store.load()
    if (!r.forward) throw Error()
    r.forward.pollAfter = 1
    await store.save(r)
  }
  await due()
  expect(await f.step()).toMatchObject({
    status: 'paused',
    resumable: true,
    pauseReason: 'reconnect',
  })
  expect(await f.step()).toMatchObject({ status: 'running' })
  await due()
  expect(await f.step()).toMatchObject({ status: 'completed' })
  expect(f.sent.slice(1).map((r) => r.body)).toEqual([
    { task_id: 'existing' },
    { task_id: 'existing' },
  ])
})

test('public resume polls the same task through the alarm journal after reconnect', async () => {
  const f = fixture(
    { status: 0, data: { task_id: 'accepted' } },
    { status: -1, errno: 11000 },
    { status: 0, data: { finish: true, success_count: 1 } },
  )
  const pre = await f.call('rename.preview', input)
  await f.call('rename.submit', approval(pre.data))
  const { id, kind, state } = f.jobs[0]
  const stub = env.JOBS.getByName(id)
  await runInDurableObject(stub, async (instance) => {
    const handler = renameJobs[0]
    Object.defineProperty(instance, 'handlers', {
      value: [
        {
          ...handler,
          run: (ctx: JobContext, raw: unknown) => handler.run({ ...ctx, quark: f.ctx.quark }, raw),
        },
      ],
    })
    await instance.start(id, kind, state, principal)
  })
  async function advance() {
    await runInDurableObject(stub, async (_, object) => {
      const journal = await object.storage.get<Record<string, unknown>>('journal')
      await object.storage.put('journal', { ...journal, due: 0 })
      await object.storage.setAlarm(Date.now() + 60000)
    })
    expect(await runDurableObjectAlarm(stub)).toBe(true)
  }
  async function due() {
    const store = storage(env, principal, 'fixture', batchId)
    const record = await store.load()
    if (!record.forward) throw Error()
    record.forward.pollAfter = 1
    await store.save(record)
  }
  await advance()
  await due()
  await advance()
  expect(await f.ctx.jobs.get(id)).toMatchObject({
    status: 'paused',
    resumable: true,
    pauseReason: 'reconnect',
  })
  await f.call('jobs.resume', { id })
  await advance()
  await due()
  await advance()
  expect(await f.ctx.jobs.get(id)).toMatchObject({ status: 'completed', resumable: false })
  expect(f.sent.map((s) => s.path)).toEqual([
    '/open/v1/file/rename/batch',
    '/open/v1/task/query',
    '/open/v1/task/query',
  ])
})

test('a stopped job can continue a persisted task but cannot dispatch again without one', async () => {
  const f = fixture({ status: 0, data: { task_id: 'known' } })
  await submit(f)
  f.ctx.jobs.get = async (id) => ({
    id,
    kind: 'rename.run',
    status: 'unknown',
    updatedAt: Date.now(),
    resumable: false,
  })
  const r = await f.call('rename.resume', { batchId })
  expect(r.data).toMatchObject({ taskId: 'known', status: 'running' })
  expect(f.jobs).toHaveLength(2)
  const other = fixture()
  const pre = await other.call('rename.preview', { items })
  await other.call('rename.submit', approval(pre.data))
  other.ctx.jobs.get = f.ctx.jobs.get
  expect((await other.call('rename.resume', { batchId: pre.data.batchId })).data).toMatchObject({
    status: 'outcome_unknown',
    canResume: false,
  })
  expect(other.jobs).toHaveLength(1)
  expect(other.sent).toHaveLength(0)
})

test('local account refusal before dispatch allows safe continuation without spending a write retry', async () => {
  const f = fixture({ status: 0, data: { finish: true, success_count: 1 } })
  const { AppError } = await import('../../src/shared/errors')
  const send = f.ctx.quark.request
  f.ctx.quark.request = async () => {
    throw new AppError('account_changed')
  }
  const pre = await f.call('rename.preview', input)
  await f.call('rename.submit', approval(pre.data))
  expect(await f.step()).toMatchObject({
    status: 'paused',
    pauseReason: 'reconnect',
    resumable: true,
  })
  f.ctx.quark.request = send
  expect(await f.step()).toMatchObject({ status: 'completed' })
  expect((await f.call('rename.status', { batchId })).data.retries).toBe(0)
  expect(f.sent).toHaveLength(1)
})

test('preview reports all zero-based issues without allocating a batch', async () => {
  const f = fixture()
  const result = await f.call('rename.preview', {
    batchId: '',
    items: [...items, { fid: 'one', new_name: 'x'.repeat(256) }, null],
  })
  expect(result.data).toEqual({
    result_status: 'NEEDS_REWORK',
    error_count: 5,
    errors: [
      { field: 'batch_id', reason: 'INVALID_BATCH_ID' },
      { item_index: 1, field: 'old_name', reason: 'MISSING_FIELD' },
      { item_index: 1, field: 'new_name', reason: 'FILE_NAME_TOO_LONG' },
      { item_index: 1, field: 'fid', reason: 'DUPLICATE_FID', first_index: 0 },
      { item_index: 2, field: 'item', reason: 'INVALID_FIELD_TYPE' },
    ],
  })
  expect(f.sent).toHaveLength(0)
  expect(f.jobs).toHaveLength(0)
})
test.each(['RENAME', 'REVERT'])(
  '%s keeps its full retry allowance through repeated throttling',
  async (kind) => {
    const f = fixture(
      ...(kind === 'REVERT' ? [{ status: 0, data: { finish: true, total: 12 } }] : []),
      { status: -1, errno: 429 },
      { status: -1, errno: 42900 },
      { status: -1, errno: 53000 },
      { status: -1, errno: 53000 },
      { status: 0, data: { finish: true, total: 12 } },
    )
    await submit(f)
    if (kind === 'REVERT') {
      expect((await f.call('rename.status', { batchId })).data.total).toBe(1)
      const preview = await f.call('rename.revert', { batchId }).catch((e) => e.options.preview)
      expect(
        (await f.call('rename.revert', { batchId, confirmationId: preview.confirmationId })).data
          .targetCount,
      ).toBe(1)
      await f.step()
    }
    for (let i = 0; i < 2; i++) {
      expect((await f.call('rename.status', { batchId })).data).toMatchObject({
        reason: 'THROTTLED',
        retries: 0,
        canResume: true,
      })
      await f.call('rename.resume', { batchId })
      await f.step()
    }
    expect((await f.step()).status).toBe('paused')
    expect((await f.call('rename.status', { batchId })).data).toMatchObject({
      retries: 1,
      canResume: true,
    })
    await f.call('rename.resume', { batchId })
    expect((await f.step()).status).toBe('completed')
    const attempts = f.sent.filter((r) => r.body?.operation === kind)
    expect(attempts).toEqual(Array(5).fill(attempts[0]))
  },
)

test('validation pages cover every issue in input order', async () => {
  const f = fixture()
  const items = Array(121).fill(null)
  const first = await f.call('rename.preview', { items })
  expect(first.data.error_count).toBe(121)
  const next = await f.call('rename.preview', { items, cursor: first.nextCursor })
  expect(next.nextCursor).toBeUndefined()
  expect(
    [first, next].flatMap((r) =>
      (r.data.errors as { item_index: number }[]).map((e) => e.item_index),
    ),
  ).toEqual(items.map((_, i) => i))
})
