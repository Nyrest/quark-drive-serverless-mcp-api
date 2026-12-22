import { env } from 'cloudflare:workers'
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { test, expect, beforeAll, vi } from 'vitest'
import { z } from 'zod'
import { AppError } from '../../src/shared/errors'
import { context } from '../../src/server/registry/context'
import { defineOperation, execute } from '../../src/server/registry'
import type { Principal } from '../../src/server/registry/principal'
import { resumeJob } from '../../src/server/registry/jobs'
import type { JobHandler } from '../../src/server/durable/jobs'
import { rest } from '../../src/server/http/rest'
import { mcp } from '../../src/server/mcp/tools'

const origin = 'https://example.org'
const p: Principal = { kind: 'pat', id: 'shared', scopes: new Set(['ai']) }
const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}
const session = (principal = p) => context(env, principal, new Request(origin), 'test')
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
function setup() {
  const ctx = session()
  ctx.idempotencyKey = crypto.randomUUID()
  let key: string | undefined = 'a'
  let revision = 1
  let switchBeforeRun = false
  const accountKey = vi.fn(async () => {
    if (!key) throw new AppError('not_connected')
    return key
  })
  ctx.quark.accountKey = accountKey
  const writes: string[] = []
  ctx.quark.request = async (spec) => {
    if (spec.accountKey !== key) throw new AppError('account_changed')
    writes.push(String(spec.accountKey))
    return { accepted: false, httpStatus: 200, authError: false, body: { status: 0 } }
  }
  const op = defineOperation({
    id: 'test.approve',
    summary: 'Test',
    description: 'Test',
    effect: 'write',
    idempotent: false,
    scope: 'ai',
    confirm: 'token',
    input: z.strictObject({}),
    output: z.boolean(),
    skill: [],
    rest: { method: 'POST', path: '/test' },
    mcp: { tool: 'quark_ai', action: 'approve' },
    async binding(c) {
      expect(c.accountKey).toBe(key)
      if (switchBeforeRun) key = 'b'
      return { revision }
    },
    async preview(c) {
      expect(c.accountKey).toBe(key)
      return String(revision)
    },
    async run(c) {
      await c.quark.request({
        accountKey: await c.quark.accountKey(),
        method: 'POST',
        path: '/test',
      })
      return { data: true }
    },
  })
  async function call(confirmationId?: string) {
    return execute(op, ctx, { confirmationId })
  }
  async function preview(confirmationId?: string, code = 'confirmation_required') {
    const error = await call(confirmationId).catch((e) => e)
    expect(error).toMatchObject({
      code,
      status: 409,
      options: { preview: { summary: String(revision) } },
    })
    return String(error.options.preview.confirmationId)
  }
  return {
    ctx,
    call,
    preview,
    accountKey,
    writes,
    switch: () => {
      switchBeforeRun = true
    },
    set: (value?: string) => {
      key = value
    },
    change: () => revision++,
  }
}
test('changed account and revision spend stale approvals and require a new preview', async () => {
  const f = setup()
  f.set(undefined)
  const offline = await f.preview()
  f.set('a')
  const first = await f.preview(offline, 'confirmation_changed')
  f.change()
  const second = await f.preview(first, 'confirmation_changed')
  f.set('b')
  const fresh = await f.preview(second, 'confirmation_changed')
  await f.preview(second)
  expect(f.writes).toHaveLength(0)
  expect(await f.call(fresh)).toEqual({ data: true })
  expect(f.writes).toEqual(['b'])
  expect(f.accountKey).toHaveBeenCalledTimes(6)
})
test('switch after binding pins the original key and the gateway rejects before sending', async () => {
  const f = setup()
  const token = await f.preview()
  f.switch()
  await expect(f.call(token)).rejects.toMatchObject({ code: 'account_changed' })
  expect(f.accountKey).toHaveBeenCalledTimes(2)
  expect(f.writes).toEqual([])
})
test('an account read failure is not treated as disconnected or cached as a mutation', async () => {
  const f = setup()
  f.accountKey.mockRejectedValueOnce(new AppError('reconnect'))
  await expect(f.call()).rejects.toMatchObject({ code: 'reconnect' })
  await f.preview()
})
async function tool(
  ctx: ReturnType<typeof session>,
  name: string,
  request: Record<string, unknown>,
) {
  const response = await mcp(
    new Request(`${origin}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { request } },
      }),
    }),
    ctx,
  )
  const raw = await response.text()
  const data = JSON.parse(
    raw
      .split('\n')
      .find((s) => s.startsWith('data:'))
      ?.slice(5) ?? raw,
  )
  return JSON.parse(data.result.content[0].text)
}
test.each([32003, 32004])(
  'REST and MCP retain distinct quota errors and the same notice %i',
  async (errno) => {
    const ctx = session({ ...p, scopes: new Set(['drive.read']) })
    const url = 'https://pan.quark.cn/vip?source=drive'
    ctx.quark.accountKey = async () => 'example'
    ctx.quark.request = async () => ({
      accepted: false,
      httpStatus: 200,
      authError: false,
      body: {
        status: -1,
        errno,
        agent_msg: 'Quota exceeded',
        error_info: 'fallback',
        member_hint: 'quota',
        metadata: { skill_vip_url: url },
      },
    })
    const failure = {
      error: {
        message: 'Quota exceeded',
        upstream: { code: errno, message: 'Quota exceeded' },
        notice: { text: `quota\n\n[去升级](${url})`, kind: 'member_hint', url },
      },
    }
    const error = await rest(new Request(`${origin}/api/v1/files/demo`), ctx).catch((e) => e)
    expect(error).toBeInstanceOf(AppError)
    expect(error.body('r')).toMatchObject(failure)
    expect(await tool(ctx, 'quark_browse', { action: 'metadata', fid: 'demo' })).toMatchObject(
      failure,
    )
  },
)
async function paused(handler: JobHandler) {
  const id = crypto.randomUUID()
  const stub = env.JOBS.getByName(id)
  await runInDurableObject(stub, async (instance, state) => {
    Object.defineProperty(instance, 'handlers', { value: [handler] })
    await instance.start(id, handler.kind, {}, p)
    const old = await state.storage.get<Record<string, unknown>>('journal')
    await state.storage.deleteAlarm()
    await state.storage.put('journal', { ...old, due: 0 })
    await instance.alarm()
  })
  return { id, stub }
}
test.each(['rest', 'mcp'])(
  'safe public resume enforces ownership, scope and one continuation via %s',
  async (protocol) => {
    const ctx = session()
    const { id, stub } = await paused({
      kind: 'example',
      scope: 'ai',
      pause: (step) => ({
        resumable: !!(step.state as { taskId?: string }).taskId,
        pauseReason: 'quark',
      }),
      async run() {
        return { status: 'paused', state: { taskId: 'poll-only' } }
      },
    })
    expect(await ctx.jobs.get(id)).toMatchObject({
      status: 'paused',
      resumable: true,
      pauseReason: 'quark',
    })
    expect((await ctx.jobs.list()).find((job) => job.id === id)).toMatchObject({
      status: 'paused',
      resumable: true,
      pauseReason: 'quark',
    })
    await expect(
      execute(resumeJob, session({ ...p, id: 'another' }), { id }),
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(
      execute(resumeJob, session({ ...p, scopes: new Set(['share']) }), { id }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    const resumed =
      protocol === 'rest'
        ? await (
            await rest(new Request(`${origin}/api/v1/jobs/${id}/resume`, { method: 'POST' }), ctx)
          ).json()
        : await tool(ctx, 'quark_jobs_change', { action: 'resume', id })
    expect(resumed).toMatchObject({ data: { id, status: 'running', resumable: false } })
    expect((await ctx.jobs.list()).find((job) => job.id === id)).not.toHaveProperty('pauseReason')
    await runInDurableObject(stub, async (_, state) => {
      await state.storage.deleteAlarm()
      expect(await state.storage.get('journal')).toMatchObject({
        state: { taskId: 'poll-only' },
        pending: false,
      })
    })
    await expect(execute(resumeJob, ctx, { id })).rejects.toMatchObject({
      code: 'job_not_resumable',
      status: 409,
    })
  },
)
test('a required choice cannot be bypassed by a generic resume', async () => {
  const { id } = await paused({
    kind: 'choice',
    scope: 'ai',
    pause: () => ({ resumable: true, pauseReason: 'needs_choice' }),
    async run() {
      return { status: 'paused', state: {} }
    },
  })
  const ctx = session()
  expect(await ctx.jobs.get(id)).toMatchObject({
    status: 'paused',
    resumable: false,
    pauseReason: 'needs_choice',
  })
  await expect(execute(resumeJob, ctx, { id })).rejects.toMatchObject({
    code: 'job_not_resumable',
    status: 409,
    options: { existing: { kind: 'job', id } },
  })
})
test.each(['unknown', 'paused', 'completed', 'failed'] as const)(
  'never schedule %s without a safe resume declaration',
  async (status) => {
    const ctx = session()
    const { id, stub } = await paused({
      kind: 'unregistered',
      async run() {
        return { status, state: {} }
      },
    })
    const job = await ctx.jobs.get(id)
    expect(job).toMatchObject({ status, resumable: false })
    if (status === 'unknown') expect(job.recovery).toMatch(/drive first/)
    if (status === 'paused') expect(job.pauseReason).toBe('temporary')
    await expect(execute(resumeJob, ctx, { id })).rejects.toMatchObject({
      code: 'job_not_resumable',
      status: 409,
    })
    await runInDurableObject(stub, async (_, state) =>
      expect(await state.storage.getAlarm()).toBeNull(),
    )
  },
)

test('REST and MCP validation issues never echo unknown keys or submitted values', async () => {
  const ctx = session({ ...p, scopes: new Set(['drive.read']) })
  const params = {
    keyword: '',
    searchType: 'private-value',
    'private-key': 'private-data',
  }
  const err = await rest(
    new Request(`${origin}/api/v1/files/search?${new URLSearchParams(params)}`),
    ctx,
  ).catch((e) => e)
  for (const result of [
    err.body('test'),
    await tool(ctx, 'quark_browse', { action: 'search', ...params }),
  ]) {
    expect(result.error.code).toBe('invalid_input')
    expect(result.error.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'keyword',
          message: expect.any(String),
        }),
        expect.objectContaining({
          path: 'searchType',
          message: expect.any(String),
        }),
      ]),
    )
    expect(JSON.stringify(result)).not.toContain('private-')
  }
})
test('empty hints survive REST but are omitted from MCP error text', async () => {
  const ctx = session({ ...p, scopes: new Set(['drive.read']) })
  ctx.quark.accountKey = async () => 'example'
  ctx.quark.request = async () => ({
    accepted: false,
    httpStatus: 200,
    authError: false,
    body: { status: -1, errno: 32003, member_hint: '' },
  })
  const err = await rest(new Request(`${origin}/api/v1/files/demo`), ctx).catch((e) => e)
  expect(err.body('r').error.notice.text).toBe('')
  expect(
    (await tool(ctx, 'quark_browse', { action: 'metadata', fid: 'demo' })).error,
  ).not.toHaveProperty('notice')
})
