import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeAll, expect, test, vi } from 'vitest'
import { digest } from '../../src/server/domain/organize/plan'
import type { State } from '../../src/server/durable/account-state'
import { exchangePath, rotatePath } from '../../src/server/quark/auth'
import { revokePath } from '../../src/server/quark/client'
import { unwrap } from '../../src/server/quark/gateway'
import { execute, operations } from '../../src/server/registry'
import { context } from '../../src/server/registry/context'
import { AppError } from '../../src/shared/errors'
import { dummy } from '../fixtures/fake-quark'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare(
    "INSERT OR REPLACE INTO app_keys(slot,client_id,sign_key,version,fetched_at,last_checked_at) VALUES('current',?,?,?,1,1)",
  )
    .bind(dummy.clientId, dummy.signKey, dummy.version)
    .run()
})
async function fire(id: string) {
  const stub = env.JOBS.getByName(id)
  await runInDurableObject(stub, async (_, state) => {
    const journal = await state.storage.get<Record<string, unknown>>('journal')
    await state.storage.put('journal', { ...journal, due: 0 })
    await state.storage.setAlarm(Date.now() + 60000)
  })
  expect(await runDurableObjectAlarm(stub)).toBe(true)
}
const ok = (data: unknown) => Response.json({ status: 0, data })
const refused = (errno: number) => Response.json({ status: -1, errno })
const rename = '/open/v1/file/rename/batch'
const create = '/open/v1/dir/batch'
const move = '/open/v1/file/move'
const album = '/open/v1/assistant/file_organize'
const paths = {
  'rename.submit': rename,
  'rename.revert': rename,
  'album.start': album,
  'album.confirm': `${album}/confirm`,
  'organize.create': create,
  'organize.move': move,
  'organize.undo.move': move,
  'organize.undo.create': create,
  'files.move': move,
  'files.create_folders': '/open/v1/dir',
}
type Action = keyof typeof paths
type Scenario = ReturnType<typeof scenario>
function scenario() {
  const account = env.ACCOUNT.getByName('account')
  const ctx = context(
    env,
    {
      kind: 'pat',
      id: crypto.randomUUID(),
      scopes: new Set(['drive.write', 'drive.read', 'ai', 'account.manage']),
    },
    new Request('https://example.org'),
    'fixture',
  )
  async function call(name: string, input: unknown = {}) {
    const op = operations.find((o) => o.id === name)
    if (!op) throw Error(name)
    return (await execute(op, ctx, input)).data as Record<string, unknown>
  }
  async function approve(name: string, input: Record<string, unknown>) {
    return call(name, input).then(
      () => {
        throw Error('expected approval')
      },
      (e) => {
        if (!(e instanceof AppError) || e.code !== 'confirmation_required') throw e
        return { ...input, confirmationId: e.options.preview?.confirmationId }
      },
    )
  }
  let user = 'original'
  let approval: string | undefined
  async function bind(id = 'original', status?: string) {
    approval = status
    user = id
    expect(unwrap(await account.binding('fixture', 'manual', 'manual-code')).phase).toBe(
      'connected',
    )
  }
  const stats = { sends: 0, polls: 0, rotations: 0 }
  const target: { path?: string; reply?: () => Response | Promise<Response> } = {}
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (!(url instanceof URL)) throw Error('Unexpected fetch')
    const path = url.pathname
    if (path === exchangePath)
      return ok({
        status: approval,
        user_id: user,
        access_token: 'test-access',
        refresh_token: 'test-refresh',
        device_id: 'test-device',
      })
    if (path === rotatePath) {
      stats.rotations++
      return ok({ access_token: 'renewed-access', refresh_token: 'renewed-refresh' })
    }
    if (path === target.path && target.reply) {
      stats.sends++
      return target.reply()
    }
    if (path === album) return ok({ task_id: 'review-album' })
    if (path === `${album}/pull_result` || path === '/open/v1/task/query') {
      stats.polls++
      return ok({ finish: 1, finish_reason: 'CONFIRM', title: 'Move?' })
    }
    if (path === create)
      return ok({ finish: true, dir_results: { '/a': { status: 'success', fid: 'new' } } })
    if (path === rename || path === move || path === '/open/v1/file/batch/result')
      return ok({ finish: true, success_count: 1 })
    throw Error('Unexpected route')
  })
  async function loseReply(action: Action, run: () => Promise<unknown>) {
    let released = false
    target.path = paths[action]
    target.reply = async () => {
      for (let i = 0; i < 500 && !released; i++)
        await new Promise((resolve) => setTimeout(resolve, 5))
      if (!released) throw Error('disconnect timed out')
      return ok({ task_id: 'withheld-task', fid: 'withheld-id' })
    }
    const pending = run()
    try {
      for (let i = 0; i < 200 && !stats.sends; i++)
        await new Promise((resolve) => setTimeout(resolve, 5))
      expect(stats.sends).toBe(1)
      unwrap(await account.disconnect(false))
    } finally {
      released = true
    }
    return pending
  }
  return {
    account,
    ctx,
    bind,
    call,
    approve,
    stats,
    target,
    loseReply,
    async close() {
      network.mockRestore()
      await account.disconnect(false)
    },
  }
}

async function start(f: Scenario, action: Action) {
  const { call, approve } = f
  if (action.startsWith('album')) {
    const id = String((await call('album.start', { query: 'album' })).jobId)
    if (action === 'album.confirm') {
      await fire(id)
      await fire(id)
      await call('album.confirm', { jobId: id, mode: 'move' })
    }
    return { id }
  }
  if (action.startsWith('rename')) {
    const batchId = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
    const { planId, confirmation } = await call('rename.preview', {
      batchId,
      items: [{ fid: 'one', old_name: 'a', new_name: 'b' }],
    })
    let result = await call('rename.submit', {
      batchId,
      planId,
      confirmationId: (confirmation as { confirmationId: string }).confirmationId,
    })
    if (action === 'rename.revert') {
      await fire(String(result.jobId))
      result = await call('rename.revert', await approve('rename.revert', { batchId }))
    }
    return { id: String(result.jobId), batchId }
  }
  const proposal = {
    version: 4,
    new_folders: [{ plan_id: 's_a', parent_fid: 'parent', path: 'a' }],
    operations: [
      { op: 'move', to: 's_a', items: [{ fid: 'file', parent_fid: 'home', origin_name: 'name' }] },
    ],
  }
  const { taskId } = await call('organize.init')
  const input = { taskId, candidateId: 'good', digest: await digest(proposal) }
  await call('organize.propose', { taskId, candidates: [{ candidateId: 'good', proposal }] })
  await call('organize.check', { taskId })
  await call('organize.approve', input)
  let id = String((await call('organize.apply', input)).jobId)
  await fire(id) // Record creation intent.
  if (action !== 'organize.create') {
    await fire(id)
    await fire(id) // Record move intent.
  }
  if (action.startsWith('organize.undo')) {
    for (let i = 0; i < 3; i++) await fire(id)
    id = String((await call('organize.undo', await approve('organize.undo', { taskId }))).jobId)
    await fire(id)
    if (action === 'organize.undo.create') {
      await fire(id)
      await fire(id)
    }
  }
  return { id, taskId }
}

const jobs = (Object.keys(paths) as Action[]).filter((a) => !a.startsWith('files.'))
test.each(jobs)(
  '%s withholds the accepted reply on disconnect and cannot automatically resubmit',
  async (action) => {
    const f = scenario()
    try {
      await f.bind()
      const job = await start(f, action)
      const { id } = job
      f.stats.polls = 0
      await f.loseReply(action, () => fire(id))
      await f.bind()
      await expect(f.call('jobs.resume', { id })).rejects.toMatchObject({
        code: 'job_not_resumable',
      })
      if (job.batchId)
        expect(await f.call('rename.resume', { batchId: job.batchId })).toMatchObject({
          status: 'outcome_unknown',
        })
      await fire(id)
      const result = await f.ctx.jobs.get(id)
      expect(result).toMatchObject({ status: 'unknown', resumable: false })
      expect(JSON.stringify(result)).not.toContain('withheld-task')
      expect(f.stats).toMatchObject({ sends: 1, polls: 0 })
      if (job.taskId) {
        // Only an explicit resume may schedule the original frozen organization plan.
        expect(await f.call('organize.resume', { taskId: job.taskId })).toMatchObject({
          taskId: job.taskId,
          is_resume: true,
        })
        expect(f.stats.sends).toBe(1)
      }
    } finally {
      await f.close()
    }
  },
)
test.each(jobs)('%s can resume an account switch before dispatch', async (action) => {
  const f = scenario()
  try {
    await f.bind()
    const { id } = await start(f, action)
    f.target.path = paths[action]
    f.target.reply = () => ok({ task_id: 'accepted' })
    await f.account.disconnect(false)
    await f.bind('different')
    await fire(id)
    expect(await f.ctx.jobs.get(id)).toMatchObject({
      status: 'paused',
      resumable: true,
      pauseReason: 'reconnect',
    })
    expect(f.stats.sends).toBe(0)
    await f.account.disconnect(false)
    await f.bind()
    await f.call('jobs.resume', { id })
    await fire(id)
    expect(f.stats.sends).toBe(1)
    await runInDurableObject(env.JOBS.getByName(id), async (_, state) =>
      state.storage.deleteAlarm(),
    )
  } finally {
    await f.close()
  }
})
test.each(['files.move', 'files.create_folders'] as const)(
  '%s retains an uncertain synchronous receipt without a polling job',
  async (action) => {
    const f = scenario()
    try {
      await f.bind()
      f.ctx.idempotencyKey = crypto.randomUUID()
      const input =
        action === 'files.move' ? { fids: ['one'], targetFid: 'target' } : { paths: ['folder'] }
      const run = () => f.call(action, input)
      const pending = f.loseReply(action, run)
      if (action === 'files.move')
        await expect(pending).rejects.toMatchObject({ code: 'outcome_unknown' })
      else expect(await pending).toMatchObject({ results: [{ error: 'outcome_unknown' }] })
      await f.bind()
      if (action === 'files.move') await expect(run()).rejects.toMatchObject({ code: 'conflict' })
      else expect(await run()).toMatchObject({ results: [{ error: 'outcome_unknown' }] })
      expect(f.stats).toMatchObject({ sends: 1, polls: 0 })

      expect(
        await env.DB.prepare('SELECT id FROM job_starts WHERE key=?')
          .bind(f.ctx.idempotencyKey)
          .first(),
      ).toBeNull()
    } finally {
      await f.close()
    }
  },
)

test.each(['accepted', 'lost'] as const)(
  'a definitive auth refusal permits one replay whose reply is %s',
  async (result) => {
    const f = scenario()
    try {
      await f.bind()
      const { id, batchId } = await start(f, 'rename.submit')
      f.target.path = rename
      f.target.reply = () => {
        if (f.stats.sends === 1) return refused(11001)
        if (result === 'lost') throw new Error('Dropped connection')
        return ok({ finish: true, success_count: 1 })
      }
      await fire(id)
      if (result === 'lost')
        expect(await f.call('rename.status', { batchId })).toMatchObject({
          status: 'running',
          retries: 1,
        })
      expect(await f.ctx.jobs.get(id)).toMatchObject({
        status: result === 'lost' ? 'running' : 'completed',
        resumable: false,
      })
      await fire(id)
      expect(f.stats).toEqual({ sends: result === 'lost' ? 3 : 2, rotations: 1, polls: 0 })
      if (result === 'lost')
        expect(await f.ctx.jobs.get(id)).toMatchObject({ status: 'paused', resumable: false })
    } finally {
      await f.close()
    }
  },
)
test.each(['expired', 'reauthorize'] as const)(
  'decommission retains approval and local safeguards for %s access',
  async (phase) => {
    const f = scenario()
    const op = 'account.decommission'
    try {
      await f.bind()
      if (phase === 'expired') {
        await runInDurableObject(f.account, async (_, state) => {
          const stored = await state.storage.get<State>('account')
          if (!stored?.grant) throw Error('No grant')
          stored.grant.expiresAt = Date.now() - 1
          await state.storage.put('account', stored)
        })
      } else {
        f.target.path = '/open/v1/user/info'
        f.target.reply = () => refused(11000)
        await f.ctx.quark.request({ method: 'GET', path: f.target.path })
      }
      const { generation } = await f.account.status()
      expect((await f.account.status()).phase).toBe(phase)
      await expect(f.ctx.quark.accountKey()).rejects.toMatchObject({ code: 'reconnect' })
      f.stats.sends = 0
      f.target.path = revokePath
      f.target.reply = () => refused(32013)
      const approved = await f.approve(op, { generation })
      expect(f.stats.sends).toBe(0)
      expect(await f.call(op, approved)).toMatchObject({
        removed: false,
        revoked: false,
        upstreamCode: 32013,
      })
      expect(await f.account.status()).toMatchObject({ generation, phase })
      await expect(f.call(op, approved)).rejects.toMatchObject({ code: 'confirmation_required' })
      const fresh = await f.approve(op, { generation })
      f.target.reply = () => ok({})
      expect(await f.call(op, fresh)).toMatchObject({ removed: true, revoked: true })
      expect(f.stats.sends).toBe(2)
      expect((await f.account.status()).phase).toBe('disconnected')
    } finally {
      await f.close()
    }
  },
)
test('decommission succeeds without a connected account', async () => {
  const f = scenario()
  try {
    const { generation } = await f.account.status()
    expect(await f.call('account.decommission', { generation })).toMatchObject({
      revoked: false,
      removed: false,
    })
    expect(f.stats.sends).toBe(0)
  } finally {
    await f.close()
  }
})
test('decommission approval is invalid after binding again, even for the same account', async () => {
  const f = scenario()
  try {
    await f.bind()
    const { generation } = await f.account.status()
    const approved = await f.approve('account.decommission', { generation })
    await f.account.disconnect(false)
    await f.bind()
    f.target.path = revokePath
    f.target.reply = () => ok({})
    await expect(f.call('account.decommission', approved)).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(f.stats.sends).toBe(0)
    expect((await f.account.status()).phase).toBe('connected')
  } finally {
    await f.close()
  }
})

test('account operations expose login benefits, validate duplicate login and guide app-only unlinking', async () => {
  const f = scenario()
  try {
    f.target.path = '/open/v1/user/info'
    f.target.reply = () =>
      ok({ user_id: 'original', nickname: 'Owner', skill_vip_url: 'https://pan.quark.cn/#/vip' })
    await f.bind('original', 'confirmed')
    expect(await f.call('account.status')).toMatchObject({
      userId: 'original',
      status: 'confirmed',
      benefits: { tiers: expect.any(Array) },
      skill_vip_url: 'https://pan.quark.cn/#/vip',
    })
    await expect(f.call('account.connect')).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('Owner'),
    })
    expect(await f.call('account.unbind_guide')).toMatchObject({
      deviceId: 'test-device',
      manualPath: expect.stringContaining('登录授权管理'),
      warning: expect.stringContaining('都将失效'),
      requiresAppConfirmation: true,
    })
  } finally {
    await f.close()
  }
})

test.each(['rename.submit', 'rename.revert'] as const)(
  '%s retries one timeout and pauses until explicit same-batch resume',
  async (action) => {
    const f = scenario()
    try {
      await f.bind()
      const { id, batchId } = await start(f, action)
      f.target.path = rename
      f.target.reply = () => {
        throw new DOMException('Request timed out', 'TimeoutError')
      }
      await fire(id)
      expect(await f.call('rename.status', { batchId })).toMatchObject({
        status: 'running',
        retries: 1,
      })
      await fire(id)
      expect(await f.call('rename.status', { batchId })).toMatchObject({
        status: 'paused',
        reason: 'NETWORK_UNKNOWN',
        canResume: true,
      })
      await fire(id)
      expect(f.stats.sends).toBe(2)
      f.target.reply = () => ok({ finish: true, success_count: 1 })
      const resumed = await f.call('rename.resume', { batchId })
      await fire(String(resumed.jobId))
      expect(await f.call('rename.status', { batchId })).toMatchObject({
        status: 'success',
        batchId,
      })
      expect(f.stats.sends).toBe(3)
    } finally {
      await f.close()
    }
  },
)
