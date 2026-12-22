import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeAll, expect, test } from 'vitest'
import { AppError } from '../../src/shared/errors'
import { run } from '../../src/server/domain/organize/jobs'
import { digest } from '../../src/server/domain/organize/plan'
import { storage } from '../../src/server/domain/organize/store'
import type { JobContext } from '../../src/server/durable/jobs'
import { execute, operations } from '../../src/server/registry'
import { fixture, principal } from './organize-fixture'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const item = { fid: 'file', parent_fid: 'home', origin_name: 'name' }
const raw = {
  version: 4,
  new_folders: [{ plan_id: 's_a', parent_fid: 'parent', path: 'a//b' }],
  operations: [{ op: 'move', to: 's_a', items: [item] }],
}
const created = {
  status: 0,
  data: { finish: true, dir_results: { '/a/b': { status: 'success', fid: 'new' } } },
}
const success = { status: 0, data: { finish: true } }
const partial = {
  status: 0,
  data: {
    success_count: 3,
    fail_count: 2,
    skip_count: 1,
    result_page_url: 'https://pan.quark.cn/detail',
  },
}
const accepted = { status: 0, data: { task_id: 'quark' } }
test('the alarm journal preserves coordinates and resolves encrypted bodies across steps', async () => {
  const { ctx, call, input, jobs, responses } = await draft()
  await call('organize.apply', input)
  const { id, kind, state } = jobs[0]
  const stub = env.JOBS.getByName(id)
  responses.push(accepted)
  await runInDurableObject(stub, async (instance, object) => {
    Object.defineProperty(instance, 'handlers', {
      value: [
        {
          kind,
          run: (context: JobContext, raw: unknown) => run({ ...context, quark: ctx.quark }, raw),
        },
      ],
    })
    await instance.start(id, kind, state, principal)
    const j = await object.storage.get<Record<string, unknown>>('journal')
    await object.storage.put('journal', { ...j, due: 0 })
    await object.storage.setAlarm(Date.now() + 60000)
  })
  for (let i = 0; i < 2; i++) {
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    await runInDurableObject(stub, async (_, object) => {
      const j = await object.storage.get<Record<string, unknown>>('journal')
      if (i === 0) {
        await object.storage.put('journal', { ...j, due: 0 })
        await object.storage.setAlarm(Date.now() + 60000)
      } else {
        await object.storage.deleteAlarm()
        expect(j).toMatchObject({
          pending: false,
          state: {
            journal: [
              { kind: 'plan' },
              { kind: 'intent', request: { seq: 1 } },
              { kind: 'accepted', task_id: 'quark' },
            ],
          },
        })
      }
    })
  }
})
async function draft(proposal: unknown = raw, f = fixture()) {
  const { call } = f
  const taskId = String((await call('organize.init')).data.taskId)
  const input = { taskId, candidateId: 'good', digest: await digest(proposal) }
  const candidates = [
    { candidateId: 'bad', proposal: { version: 3 } },
    { candidateId: 'good', proposal },
  ]
  await call('organize.propose', { taskId, candidates })
  const checked = await call('organize.check', { taskId })
  expect(checked.data).toMatchObject({
    code: 'PROPOSAL_INVALID',
    results: [{ valid: false }, { valid: true, preview: { plan_digest: input.digest } }],
  })
  expect((await call('organize.preview', { taskId, candidateId: 'good' })).data.plan_digest).toBe(
    input.digest,
  )
  await call('organize.approve', input)
  const store = storage(env, principal, taskId, 'account')
  async function undo() {
    const confirmation = await call('organize.undo', { taskId }).catch((e) => e.options.preview)
    return call('organize.undo', { taskId, confirmationId: confirmation.confirmationId })
  }
  return { ...f, input, taskId, store, undo }
}
test.each(['CREATE', 'MOVE', 'undo CREATE', 'undo MOVE'])(
  'interrupted %s never automatically resubmits an intent, and a stored task only polls',
  async (kind) => {
    const { call, step, input, taskId, responses, sent, store, undo } = await draft()
    await call('organize.apply', input)
    await step()
    if (kind.endsWith('MOVE')) {
      responses.push(created)
      await step()
      await step()
    }
    if (kind.startsWith('undo')) {
      responses.push(Error('ambiguous forward'))
      await step()
      await undo()
      await step()
    }
    const intent = (await store.journal()).at(-1)
    if (intent?.kind !== 'intent') throw Error('expected intent')
    expect(intent.request.operation).toBe(kind.startsWith('undo') ? 'REVERT' : kind)
    const count = sent.length
    // The pending alarm may have crashed immediately before dispatch.
    expect(await step(true)).toMatchObject({
      status: 'paused',
      pauseReason: 'needs_choice',
      resumable: false,
    })
    expect(sent).toHaveLength(count)
    const status = (await call('organize.status', { taskId })).data
    expect(status.error).toMatchObject({
      code: 'DISPATCH_UNCERTAIN',
      batch_id: intent.batch_id,
      recovery: expect.stringMatching(/unverified/),
    })
    if (kind.startsWith('undo')) await expect(undo()).rejects.toMatchObject({ code: 'conflict' })
    else await expect(call('organize.apply', input)).rejects.toMatchObject({ code: 'conflict' })
    await call('organize.resume', { taskId })
    // Quark accepted the request, but no D1 write could commit its response.
    await env.DB.prepare(
      "CREATE TRIGGER stop_accept BEFORE UPDATE ON organize_tasks BEGIN SELECT RAISE(ABORT,'interruption'); END",
    ).run()
    responses.push(accepted)
    await expect(step()).rejects.toThrow()
    await env.DB.prepare('DROP TRIGGER stop_accept').run()
    expect(sent.at(-1)?.body).toEqual(intent.request)
    expect((await step(true)).status).toBe('paused')
    expect(sent).toHaveLength(count + 1)
    expect((await store.journal()).at(-1)).toEqual(intent)
    await call('organize.resume', { taskId })
    responses.push(accepted, success)
    await step()
    expect(sent.at(-1)?.body).toEqual(intent.request)
    expect((await store.journal()).at(-1)).toMatchObject({ kind: 'accepted', task_id: 'quark' })
    await step(true)
    expect(sent.at(-1)).toMatchObject({ path: '/open/v1/task/query', body: { task_id: 'quark' } })
    expect(sent).toHaveLength(count + 3)
  },
)
test('jobs.resume refuses an ambiguous organisation alarm', async () => {
  const { call, step, input, attach, sent } = await draft()
  const { jobId } = (await call('organize.apply', input)).data
  await step()
  const alarm = await attach()
  expect(await alarm(true)).toMatchObject({
    status: 'paused',
    pauseReason: 'needs_choice',
    resumable: false,
  })
  await expect(call('jobs.resume', { id: jobId })).rejects.toMatchObject({
    code: 'job_not_resumable',
  })
  expect(sent).toHaveLength(0)
})
test('undo approval is spent if the set of attempted batches grows', async () => {
  const { call, step, input, taskId, responses } = await draft()
  await call('organize.apply', input)
  await step()
  const preview = await call('organize.undo', { taskId }).catch((e) => e.options.preview)
  responses.push(created, Error('lost'))
  await step()
  await step()
  await step()
  await expect(
    call('organize.undo', { taskId, confirmationId: preview.confirmationId }),
  ).rejects.toMatchObject({
    code: 'confirmation_changed',
    options: { preview: { summary: expect.stringContaining('2 attempted') } },
  })
  expect((await call('organize.status', { taskId })).data.phase).toBe('forward')
})
test('a public resume after a failed query polls the stored task and never submits again', async () => {
  const { ctx, call, step, input, taskId, responses, sent } = await draft()
  const { jobId } = (await call('organize.apply', input)).data
  responses.push(accepted, Error('lost query'), created)
  await step()
  await step()
  expect(await step()).toMatchObject({
    status: 'paused',
    pauseReason: 'temporary',
    resumable: true,
  })
  expect((await call('organize.status', { taskId })).data).toMatchObject({
    status: 'paused',
    resumable: true,
  })
  await ctx.jobs.resume(String(jobId), 'public')
  await step()
  expect(sent.map((s) => s.path)).toEqual([
    '/open/v1/dir/batch',
    '/open/v1/task/query',
    '/open/v1/task/query',
  ])
  expect(sent[1].body).toEqual(sent[2].body)
})
test('edited drafts and changed destination parents cannot execute an approval', async () => {
  const f = fixture()
  const root = { status: 0, data: { filename: 'top' } }
  f.responses.push(root, {
    status: 0,
    data: { filename: 'child', parent_fid: 'top', full_path: [{ file_name: 'top' }] },
  })
  const { call, taskId, input } = await draft(
    { ...raw, target_root: 'top', target_path: '/top' },
    f,
  )
  f.responses.push(root, { status: 0, data: { filename: 'child', parent_fid: '0', full_path: [] } })
  await expect(call('organize.apply', input)).rejects.toThrow(/TARGET_OUT_OF_SCOPE/)
  await call('organize.propose', { taskId, candidates: [{ candidateId: 'good', proposal: raw }] })
  await expect(call('organize.apply', input)).rejects.toThrow(/APPROVAL_REQUIRED/)
  expect(f.jobs).toHaveLength(0)
})
test('simultaneous freeze and replay of stale object checkpoints across dispatch, accept, result and summary', async () => {
  const { call, step, jobs, input, taskId, responses, sent, store, undo } = await draft()
  const race = await Promise.allSettled([
    call('organize.apply', input),
    call('organize.apply', input),
  ])
  expect(race.some((r) => r.status === 'fulfilled')).toBe(true)
  expect(jobs).toHaveLength(1)
  await expect(
    call('organize.propose', { taskId, candidates: [{ candidateId: 'x', proposal: raw }] }),
  ).rejects.toThrow(/PLAN_CHANGED/)
  const stale = jobs[0].state
  responses.push(accepted, created, success, new Error('lost summary'), partial)
  await step()
  expect(sent).toHaveLength(0)
  expect((await step(true, stale)).status).toBe('paused')
  await call('organize.resume', { taskId })
  await step()
  expect(sent[0]).toMatchObject({
    accountKey: 'account',
    transportRetry: false,
    queryMode: 'organize',
    body: { dir_paths: ['a//b'], conflict_mode: 'REUSE', should_create: true },
  })
  await step(true, stale)
  expect(sent[1].body).toEqual({ task_id: 'quark' })
  await step(true, stale)
  expect((await step(true, stale)).status).toBe('paused')
  await call('organize.resume', { taskId })
  await step()
  expect(sent[2].body).toMatchObject({ action_type: 3, to_pdir_fid: 'new', move_list: [item] })
  await step(true, stale)
  expect((await store.load()).finished).toBe(true)
  expect((await step(true, stale)).status).toBe('paused')
  await call('organize.resume', { taskId })
  expect((await step()).status).toBe('completed')
  const result = (await call('organize.status', { taskId })).data
  expect(result.summary).toEqual({ success_count: 3, fail_count: 2, skip_count: 1 })
  expect(result.detail_url).toBe(partial.data.result_page_url)
  expect(sent[3]).toEqual(sent[4])
  expect((await store.journal()).map((e) => e.kind)).toEqual([
    'plan',
    'intent',
    'accepted',
    'result',
    'intent',
    'result',
    'summary',
  ])
  await undo()
  responses.push({ errno: 43202 }, success, { status: 0, data: { skip_count: 2 } })
  for (let i = 0; i < 6; i++) await step()
  expect(sent[5].body).toEqual({
    batch_id: sent[2].body?.batch_id,
    operation: 'REVERT',
    action_type: 3,
  })
  expect(sent[6].body).toEqual({ batch_id: sent[0].body?.batch_id, operation: 'REVERT' })
  expect(sent[7].body?.operation).toBe('REVERT')
  expect((await call('organize.status', { taskId })).data.summary).toEqual({ skip_count: 2 })
  await expect(call('organize.apply', input)).rejects.toThrow(/TASK_REVERTED/)
})
test('task before business code, 43202, same-batch replay, undo of ambiguous partial work', async () => {
  const { call, step, input, taskId, responses, sent, undo } = await draft()
  await call('organize.apply', input)
  responses.push(
    { errno: 43202 },
    { errno: 77, data: { task_id: 'first' } },
    { errno: 43202 },
    created,
    Error('ambiguous'),
  )
  await step()
  await step()
  for (let i = 0; i < 3; i++) {
    await call('organize.resume', { taskId })
    await step()
  }
  expect(sent[1]).toEqual(sent[0])
  expect(sent[2].body).toEqual({ task_id: 'first' })
  expect(sent[3]).toEqual(sent[0])
  await step()
  expect((await step()).status).toBe('unknown')
  expect((await step()).status).toBe('unknown')
  expect(sent).toHaveLength(5)
  expect((await call('organize.status', { taskId })).data).toMatchObject({
    resumable: true,
    error: { code: 'outcome_unknown' },
  })
  await call('organize.resume', { taskId })
  responses.push(Error('lost again'))
  expect((await step()).status).toBe('unknown')
  expect(sent[5]).toEqual(sent[4])
  await undo()
  responses.push(Error('lost undo'), success, success, partial)
  await step()
  expect((await step()).status).toBe('unknown')
  await call('organize.resume', { taskId })
  for (let i = 0; i < 5; i++) await step()
  expect(sent[6].body?.batch_id).toBe(sent[4].body?.batch_id)
  expect(sent[7]).toEqual(sent[6])
  expect(sent[8].body?.batch_id).toBe(sent[0].body?.batch_id)
  expect((await call('organize.status', { taskId })).data.status).toBe('completed')
})
test('account switch stops work, timeout pauses, backoff tops out at 30 seconds', async () => {
  const { ctx, call, step, input, taskId, responses, sent, store } = await draft()
  await call('organize.apply', input)
  await step()
  ctx.quark.accountKey = async () => 'different'
  expect((await step()).summary).toBe('account_changed')
  expect(sent).toHaveLength(0)
  ctx.quark.accountKey = async () => 'account'
  await call('organize.resume', { taskId })
  responses.push(accepted, ...Array(6).fill({ status: 0, data: { finish: false } }))
  await step()
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000])
    expect((await step()).delayMs).toBe(delay)
  const task = await store.load()
  task.deadline = 1
  await store.save(task)
  expect((await step()).summary).toBe('PAUSED_AFTER_24H')
})
test('failed directory dependency never moves to an invented destination', async () => {
  const { call, step, input, responses, sent } = await draft()
  await call('organize.apply', input)
  responses.push({
    status: 0,
    data: {
      finish: true,
      dir_results: {
        '/a/b': { status: 'failed', msg: 'blocked', token: 'private' },
      },
    },
  })
  await step()
  await step()
  expect((await step()).summary).toBe('DEPENDENCY_UNAVAILABLE')
  const result = await call('organize.status', { taskId: input.taskId })
  expect(result.data.error).toMatchObject({
    api_path: '/open/v1/dir/batch',
    dir_result: { status: 'failed', msg: 'blocked' },
  })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(sent).toHaveLength(1)
})

test.each([true, false])(
  'proposal replacement and approval, proposal commits first %s',
  async (proposeFirst) => {
    const f = fixture()
    const { ctx, call } = f
    ctx.idempotencyKey = crypto.randomUUID()
    const init = await call('organize.init')
    expect(await call('organize.init')).toEqual(init)
    const taskId = String(init.data.taskId)
    const propose = (proposal: unknown) =>
      call('organize.propose', { taskId, candidates: [{ candidateId: 'good', proposal }] })
    await propose(raw)
    await call('organize.check', { taskId })
    const input = { taskId, candidateId: 'good', digest: await digest(raw) }
    const store = storage(env, principal, taskId, 'account')
    const approve = operations.find((o) => o.id === 'organize.approve')
    if (!approve) throw Error('missing approve')
    const change = async () => {
      ctx.idempotencyKey = crypto.randomUUID()
      const next = { ...raw, version: 3 }
      expect(await propose(next)).toEqual(await propose(next))
    }
    const approvalCtx = { ...ctx }
    if (proposeFirst) {
      await expect(
        execute(
          {
            ...approve,
            async run(c, i) {
              const result = await approve.run(c, i)
              await change()
              return result
            },
          },
          approvalCtx,
          input,
        ),
      ).rejects.toMatchObject({ code: 'conflict' })
    } else {
      const approved = await execute(approve, approvalCtx, input)
      expect(await execute(approve, approvalCtx, input)).toEqual(approved)
      expect((await store.load()).approval?.digest).toBe(input.digest)
      await change()
    }
    expect((await store.load()).approval).toBeUndefined()
    await expect(call('organize.apply', input)).rejects.toThrow('APPROVAL_REQUIRED')
  },
)
test('failed proposal receipt leaves only expiring chunks, retry promotes all chunks together', async () => {
  const { ctx, call, taskId, store } = await draft()
  const before = await store.load()
  const proposal = { ...raw, notes: 'x'.repeat(900000) }
  const input = { taskId, candidates: [{ candidateId: 'large', proposal }] }
  ctx.idempotencyKey = crypto.randomUUID()
  await env.DB.prepare(
    "CREATE TRIGGER stop_proposal BEFORE UPDATE ON idempotency BEGIN SELECT RAISE(ABORT,'failure'); END",
  ).run()
  await expect(call('organize.propose', input)).rejects.toThrow()
  await env.DB.prepare('DROP TRIGGER stop_proposal').run()
  expect(await store.load()).toEqual(before)
  expect(
    await env.DB.prepare('SELECT count(*) n FROM file_snapshots WHERE expires IS NOT NULL').first(
      'n',
    ),
  ).toBeGreaterThan(1)
  const receipt = await call('organize.propose', input)
  expect(await call('organize.propose', input)).toEqual(receipt)
  const [candidate] = (await store.load()).candidates
  expect(
    await env.DB.prepare('SELECT count(*) n FROM file_snapshots WHERE id=? AND expires IS NULL')
      .bind(candidate.snapshot)
      .first('n'),
  ).toBeGreaterThan(1)
  await store.candidate(candidate)
})

test('unbound draft checks more than 100 proposals and pins the account on approval', async () => {
  const { ctx, call, sent } = fixture()
  ctx.quark.accountKey = async () => {
    throw new AppError('disconnected')
  }
  const { taskId } = (await call('organize.init')).data
  const candidates = Array.from({ length: 101 }, (_, i) => ({
    candidateId: String(i),
    proposal: raw,
  }))
  await call('organize.propose', { taskId, candidates })
  const input = { taskId, candidateIds: candidates.map((c) => c.candidateId) }
  const first = await call('organize.check', input)
  expect(first.nextCursor).toBe('100')
  expect((await call('organize.check', { ...input, cursor: first.nextCursor })).data).toMatchObject(
    { proposal_count: 101, results: [{ valid: true }] },
  )
  expect(sent).toHaveLength(0)
  ctx.quark.accountKey = async () => 'bound'
  const approval = { taskId, candidateId: '100', digest: await digest(raw) }
  await call('organize.approve', approval)
  await call('organize.apply', approval)
  ctx.quark.accountKey = async () => 'different'
  await expect(call('organize.status', { taskId })).rejects.toMatchObject({
    code: 'account_changed',
  })
})
test('folder check retains Quark diagnostics without exposing unsafe text', async () => {
  const f = fixture()
  const { taskId } = (await f.call('organize.init')).data
  await f.call('organize.propose', {
    taskId,
    candidates: [
      { candidateId: 'one', proposal: { ...raw, source_scope: [{ fid: 'a', path: '/a' }] } },
    ],
  })
  f.responses.push({ status: -1, errno: 35, error_info: 'folder unavailable', req_id: 'trace' })
  expect((await f.call('organize.check', { taskId })).data).toMatchObject({
    results: [
      {
        valid: false,
        errors: [
          {
            source: 'server',
            code: 35,
            api_path: '/open/v1/file/info',
            msg: 'folder unavailable',
            req_id: 'trace',
            hint: expect.any(String),
          },
        ],
      },
    ],
  })
})
test('organization retains business details and redacts unsafe hints', async () => {
  const f = await draft()
  await f.call('organize.apply', f.input)
  f.responses.push({
    errno: 77,
    error_info: 'folder blocked',
    data: { hint: 'token=private' },
  })
  await f.step()
  await f.step()
  expect((await f.call('organize.status', { taskId: f.taskId })).data.error).toMatchObject({
    source: 'server',
    code: 77,
    msg: 'folder blocked',
    hint: '[redacted]',
    api_path: '/open/v1/dir/batch',
  })
})
