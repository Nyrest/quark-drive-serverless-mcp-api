import { env } from 'cloudflare:workers'
import { applyD1Migrations, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test'
import { beforeAll, expect, test, vi } from 'vitest'
import { context } from '../../src/server/registry/context'
import { execute, operations } from '../../src/server/registry'
import { exchangePath } from '../../src/server/quark/auth'
import { unwrap } from '../../src/server/quark/gateway'
import { dummy } from '../fixtures/fake-quark'
import { fixture, ok } from './share-fixture'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare(
    "INSERT OR REPLACE INTO app_keys(slot,client_id,sign_key,version,fetched_at,last_checked_at) VALUES('current',?,?,?,1,1)",
  )
    .bind(dummy.clientId, dummy.signKey, dummy.version)
    .run()
})
const url = 'recheck'
const detail = (list?: { fid: string }[], total?: number) =>
  ok({
    token_info: { stoken: 'fixture', title: 'Shared' },
    detail_info: { list, total, share: { file_num: 3 } },
  })
const one = { fid: 'one' }
const save = 'share.save'
const update = 'share.save_update'
const ask = 'assistant.ask'

type Journal = {
  due: number
  pending: boolean
  state: { deadline?: number }
  info: { updatedAt: number }
}
async function journal(id: string, replace?: (j: Journal) => Journal) {
  return runInDurableObject(env.JOBS.getByName(id), async (_, s) => {
    const j = await s.storage.get<Journal>('journal')
    if (!j) throw Error('missing job')
    if (replace) {
      await s.storage.put('journal', replace(j))
      await s.storage.setAlarm(Date.now() + 60000)
    }
    return j
  })
}
async function fire(id: string) {
  await journal(id, (j) => ({ ...j, due: 0 }))
  expect(await runDurableObjectAlarm(env.JOBS.getByName(id))).toBe(true)
}
const wait = () => new Promise((resolve) => setTimeout(resolve, 5))

async function setup(op: string, hold = false) {
  const url = crypto.randomUUID().replaceAll('-', '')
  const active = () =>
    env.DB.prepare('SELECT active_job FROM share_incremental WHERE pwd_id=?')
      .bind(url)
      .first('active_job')
  const requests = { sends: 0, polls: 0, release: !hold, pause: false }
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (!(input instanceof URL)) throw Error('Unexpected network request')
    const path = input.pathname
    if (path === exchangePath)
      return Response.json(
        ok({
          access_token: 'fixture-access',
          refresh_token: 'fixture-refresh',
          user_id: 'one',
          device_id: 'fixture-device',
        }),
      )
    if (path.endsWith('/detail')) return Response.json(detail([one], 1))
    if (path.endsWith('/save_as_dir')) return Response.json(ok({ pdir_fid: '0' }))
    if (path.endsWith('/query') || path.endsWith('/pull_result')) {
      requests.polls++
      return Response.json(
        ok({
          task_id: 'accepted',
          status: requests.pause ? 4 : 2,
          finish: 1,
          finish_reason: 'STOP',
          text_block: { text: 'done' },
        }),
      )
    }
    if (!['/open/v1/share/saveas', '/open/v1/assistant/ask'].includes(path))
      throw Error('Unexpected operation')
    requests.sends++
    for (let i = 0; i < 500 && !requests.release; i++) await wait()
    return Response.json(ok({ task_id: 'accepted' }))
  })
  const account = env.ACCOUNT.getByName('account')
  const connect = async () => unwrap(await account.binding('fixture', 'manual', 'manual-code'))
  const ctx = context(
    env,
    { kind: 'pat', id: 'owner', scopes: new Set(['ai', 'share']) },
    new Request('https://example.org'),
    'r',
  )
  const call = async (name: string, input: unknown) => {
    const operation = operations.find((o) => o.id === name)
    if (!operation) throw Error('missing operation')
    return (await execute(operation, ctx, input)).data as {
      jobId: string
      status: string
    }
  }
  let id: string | undefined
  const close = async () => {
    requests.release = true
    if (id) await runInDurableObject(env.JOBS.getByName(id), (_, s) => s.storage.deleteAlarm())
    await account.disconnect(false)
    network.mockRestore()
  }
  try {
    await account.disconnect(false)
    await connect()
    const { jobId } = await call(
      op,
      op === ask
        ? { query: 'demo', intent: 'qa', fids: ['one'] }
        : op === save
          ? { url, fids: ['one'] }
          : { url },
    )
    id = jobId
    return {
      id,
      url,
      active,
      requests,
      connect,
      account,
      close,
      call,
      ctx,
      job: () => ctx.jobs.get(jobId),
      fire: () => fire(jobId),
      resume: () => call('jobs.resume', { id: jobId }),
    }
  } catch (error) {
    await close()
    throw error
  }
}
test.each([save, update, ask])(
  'R1 %s disconnect after dispatch never replays the write',
  async (op) => {
    const f = await setup(op, true)
    try {
      const running = f.fire()
      for (let i = 0; i < 250 && !f.requests.sends; i++) await wait()
      await f.account.disconnect(false)
      f.requests.release = true
      await running
      await f.connect()
      const resume = await f.resume().then(
        (r) => r.status,
        (e) => e.code,
      )
      if (resume === 'running') await f.fire()
      expect(f.requests).toMatchObject({ sends: 1, polls: 0 })
      expect(resume).toBe('job_not_resumable')
      expect(await f.job()).toMatchObject({ status: 'unknown', resumable: false })
      const result = await f.call(op === ask ? 'assistant.result' : 'share.result', { jobId: f.id })
      expect(result).toMatchObject({ status: 'unknown' })
      expect(result).not.toHaveProperty('taskId', 'accepted')
      if (op === update) expect(await f.active()).toBeNull()
    } finally {
      await f.close()
    }
  },
)

test.each([detail(), detail([], 0), detail([one, one], 2), detail([one], 3)])(
  'incomplete save-all preview discloses unseen items',
  async (response) => {
    const f = fixture(response, response, ok({ task_id: 'accepted' }))
    const preview = await f.run(save, { url }).catch((e) => e.options.preview)
    expect(preview.summary).toContain('Listing incomplete')
    expect(f.calls).toHaveLength(1)
    await f.run(save, { url, confirmationId: preview.confirmationId })
    await f.step()
    expect(f.calls[2].body).toMatchObject({ save_all: true })
  },
)
test('R6 explicit continuation renews only polling', async () => {
  const op = save
  const f = await setup(op)
  try {
    await f.fire()
    f.requests.pause = true
    await f.fire()
    expect(await f.job()).toMatchObject({ status: 'paused', resumable: true })
    f.requests.pause = false
    await journal(f.id, (j) => ({ ...j, state: { ...j.state, deadline: 1 } }))
    const resumes = await Promise.allSettled([f.resume(), f.resume()])
    expect(resumes.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    await f.fire()
    expect(await f.job()).toMatchObject({ status: 'completed' })
    expect(f.requests).toMatchObject({ sends: 1, polls: 2 })
  } finally {
    await f.close()
  }
})
test('R5 retries local publication after a day and a crash after commit', async () => {
  const op = update
  const f = await setup(op)
  try {
    await f.fire()
    await env.DB.prepare(
      "CREATE TRIGGER fail_result BEFORE INSERT ON share_assistant_results BEGIN SELECT RAISE(ABORT,'storage unavailable'); END",
    ).run()
    try {
      await f.fire()
      const first = await journal(f.id)
      expect(await f.job()).toMatchObject({
        status: 'running',
        summary: 'finalising',
        resumable: false,
      })
      f.ctx.now = () => Date.now() + 90000000
      await env.DB.prepare('UPDATE share_incremental SET claimed_at=1 WHERE active_job=?')
        .bind(f.id)
        .run()
      expect(await f.active()).toBe(f.id)
      await expect(f.call(update, { url: f.url })).rejects.toMatchObject({ code: 'conflict' })
      await f.fire()
      const retry = await journal(f.id)
      expect(retry.due - retry.info.updatedAt).toBeGreaterThan(first.due - first.info.updatedAt)
      expect(await f.job()).toMatchObject({ status: 'running', summary: 'finalising' })
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_result').run()
    }
    const pending = await journal(f.id)
    await f.fire()
    expect(await f.job()).toMatchObject({ status: 'completed' })
    expect(await f.active()).toBeNull()
    // Interrupted after the D1 commit, before the local journal acknowledged it.
    await journal(f.id, () => ({ ...pending, pending: true }))
    await f.fire()
    expect(await f.job()).toMatchObject({ status: 'completed' })
    expect(f.requests).toMatchObject({ sends: 1, polls: 1 })
    expect(await f.call('share.result', { jobId: f.id })).toMatchObject({ status: 'completed' })
  } finally {
    await f.close()
  }
})
