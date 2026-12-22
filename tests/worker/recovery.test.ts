import { env } from 'cloudflare:workers'
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { beforeAll, expect, test } from 'vitest'
import { fixture, ok } from './share-fixture'
import { fixture as files } from './files-fixture'
import { jobs as assistant } from '../../src/server/domain/assistant/jobs'
import { jobs as share } from '../../src/server/domain/share/jobs'
import { publish } from '../../src/server/domain/share/results'
import { jobGateway } from '../../src/server/durable/job'
import type { JobContext } from '../../src/server/durable/jobs'
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const ask = { intent: 'summary', query: 'brief', fids: ['demo'] }
const answer = ok(
  { task_id: 't', finish: 1, finish_reason: 'STOP', text_block: { text: 'answered' } },
  'notice',
)
test.each(['assistant', 'share'])(
  'two stale %s intents preserve the terminal answer and notice',
  async (area) => {
    const ai = area === 'assistant'
    const f = ai
      ? fixture(answer)
      : fixture(
          ok({
            token_info: { stoken: 'private' },
            detail_info: { list: [{ fid: 'one', share_fid_token: 'item' }] },
          }),
          ok({ task_id: 'task' }),
          ok({ status: 2 }, 'notice'),
        )
    let pending: unknown
    const orig = f.ctx.jobs.start
    f.ctx.jobs.start = async (kind, state, id) => {
      pending = structuredClone(state)
      return orig(kind, state, id)
    }
    const { data } = ai
      ? await f.run('assistant.ask', ask)
      : await f.run('share.save', { url: 'https://pan.quark.cn/s/demo', fids: ['one'] })
    await f.step()
    if (!ai) await f.step()
    const saved = await f.result()
    expect(saved).toMatchObject({
      data: { outcome: 'completed', status: 'completed' },
      notice: { text: 'notice' },
    })
    const ctx = {
      env,
      principal: f.ctx.principal,
      id: String(data.jobId),
      quark: f.ctx.quark,
      replay: true,
      step: 0,
    }
    for (let i = 0; i < 2; i++) {
      const result = await (ai ? assistant : share)[0].run(ctx, pending)
      expect(result.status).toBe('completed')
      await publish(ctx, { outcome: i ? 'unknown' : 'failed' })
      expect(await f.result()).toEqual(saved)
    }
    expect(f.calls).toHaveLength(ai ? 1 : 3)
  },
)
test.each([
  'INSERT ON idempotency',
  'INSERT ON job_starts',
  'INSERT ON jobs',
  'UPDATE ON job_starts',
  'rpc',
  'reply',
])('start recovery after failure at %s', async (fault) => {
  const f = fixture(answer)
  f.ctx.idempotencyKey = crypto.randomUUID()
  const p = f.ctx.principal
  f.ctx.jobs = jobGateway(env, p)
  const ids = new Set<string>()
  let attempts = 0
  f.ctx.jobs.start = async (kind, state, id) => {
    if (!id) throw Error('missing reserved id')
    ids.add(id)
    attempts++
    if (fault === 'rpc' && attempts === 1) throw Error('before journal')
    const info = await runInDurableObject(env.JOBS.getByName(id), async (instance, obj) => {
      Object.defineProperty(instance, 'handlers', {
        configurable: true,
        value: [
          {
            kind,
            run: (ctx: JobContext, s: unknown) =>
              assistant[0].run({ ...ctx, quark: f.ctx.quark }, s),
          },
        ],
      })
      const info = await instance.start(id, kind, state, p)
      if (info.status === 'running') await obj.storage.setAlarm(Date.now() + 60000)
      return info
    })
    if (fault === 'reply' && attempts === 1) throw Error('after journal')
    return info
  }
  const call = () => f.run('assistant.ask', ask)
  const trigger = fault.includes(' ON ')
  if (trigger)
    await env.DB.prepare(
      `CREATE TRIGGER stop_write BEFORE ${fault} BEGIN SELECT RAISE(ABORT,'injected failure'); END`,
    ).run()
  let first: Awaited<ReturnType<typeof call>> | undefined
  if (fault === 'INSERT ON idempotency' || fault === 'INSERT ON job_starts') {
    await expect(call()).rejects.toThrow()
    expect(ids.size).toBe(0)
  } else first = await call()
  if (trigger) await env.DB.prepare('DROP TRIGGER stop_write').run()
  first ??= await call()
  const id = String(first.data.jobId)
  expect(ids).toEqual(new Set([id]))
  expect((await f.ctx.jobs.get(id)).status).toBe('running')
  expect(await env.DB.prepare('SELECT status FROM jobs WHERE id=?').bind(id).first('status')).toBe(
    'running',
  )
  await runInDurableObject(env.JOBS.getByName(id), async (instance, obj) => {
    const j = await obj.storage.get<Record<string, unknown>>('journal')
    expect(await obj.storage.getAlarm()).toBeTypeOf('number')
    await obj.storage.deleteAlarm()
    await obj.storage.put('journal', { ...j, due: 0 })
    await instance.alarm()
    await instance.alarm()
  })
  expect(await call()).toEqual(first)
  expect(await f.run('assistant.result', { jobId: id })).toMatchObject({
    data: { status: 'completed', text_block: { text: 'answered' } },
    notice: { text: 'notice' },
  })
  expect(ids.size).toBe(1)
  expect(f.calls).toHaveLength(1)
  await expect(jobGateway(env, { ...p, id: 'other' }).get(id)).rejects.toMatchObject({
    code: 'not_found',
  })
})
test.each([1, 2])('seek every tied job once with page size %i', async (limit) => {
  const jobs = jobGateway(env, { kind: 'pat', id: `page${limit}`, scopes: new Set() })
  for (const id of ['a', 'c', 'b'])
    await env.DB.prepare(
      "INSERT INTO jobs(id,principal,kind,status,created_at,updated_at) VALUES(?,?,'fixture','completed',1,10)",
    )
      .bind(`${id}${limit}`, `pat:page${limit}`)
      .run()
  const all = []
  for (let i = 0; i < 4; i++) {
    const page = await jobs.list(limit, all.at(-1))
    all.push(...page)
    if (!page.length) break
  }
  expect(all.map((row) => row.id[0])).toEqual(['c', 'b', 'a'])
})
const moves = (f: ReturnType<typeof files>) =>
  f.sent.filter((s) => s.path === '/open/v1/file/move').length
test('accepted move resumes polling the saved task and never repeats the move', async () => {
  const f = files(
    ok({ fid: 'folder', filename: 'folder', full_path: [] }),
    ok({ task_id: 'accepted' }),
    ok({ status: 2 }),
  )
  f.ctx.idempotencyKey = crypto.randomUUID()
  const start = f.ctx.jobs.start
  f.ctx.jobs.start = async () => {
    throw Error('offline')
  }
  const move = () => f.call('files.move', { fids: ['one'], targetFid: 'folder' })
  const failed = await move().catch((e) => e)
  expect(failed).toMatchObject({ code: 'conflict', options: { existing: { kind: 'job' } } })
  f.ctx.jobs.start = start
  const retry = await move()
  expect(retry.data).toMatchObject({ taskId: 'accepted', jobId: failed.options.existing.id })
  expect(await move()).toEqual(retry)
  expect(moves(f)).toBe(1)
  expect((await f.step()).status).toBe('completed')
})
test('a lost move reply is never retried', async () => {
  const f = files()
  f.ctx.idempotencyKey = crypto.randomUUID()
  const move = () => f.call('files.move', { fids: ['one'], targetFid: 'folder' })
  await expect(move()).rejects.toThrow()
  await expect(move()).rejects.toMatchObject({ code: 'conflict' })
  expect(moves(f)).toBe(1)
})
