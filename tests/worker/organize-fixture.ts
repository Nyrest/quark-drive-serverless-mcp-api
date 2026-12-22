import { env } from 'cloudflare:workers'
import { runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test'
import { context } from '../../src/server/registry/context'
import { execute, operations } from '../../src/server/registry'
import type { Envelope, RequestSpec } from '../../src/server/quark/gateway'
import type { Principal } from '../../src/server/registry/principal'
import type { JobSummary, JobContext } from '../../src/server/durable/jobs'
import { jobGateway } from '../../src/server/durable/job'
import { handlers } from '../../src/server/durable/handlers'
import { AppError } from '../../src/shared/errors'
export const principal: Principal = {
  kind: 'pat',
  id: 'example',
  scopes: new Set(['drive.read', 'drive.write', 'ai']),
}
export function fixture() {
  const ctx = context(env, principal, new Request('https://example.org'), 'test')
  const jobs: Array<JobSummary & { state: unknown }> = []
  const sent: RequestSpec[] = []
  const responses: (Envelope | Error)[] = []
  ctx.jobs.start = async (kind, state, id = crypto.randomUUID()) => {
    const existing = jobs.find((j) => j.id === id)
    if (existing) return existing
    const job = { id, kind, state, status: 'running' as const, resumable: false, updatedAt: 0 }
    jobs.push(job)
    return job
  }
  ctx.jobs.get = async (id) => {
    const job = jobs.find((j) => j.id === id)
    if (!job) throw new AppError('not_found')
    return job
  }
  ctx.jobs.resume = async (id) => {
    const job = await ctx.jobs.get(id)
    job.status = 'running'
    return job
  }
  ctx.quark.accountKey = async () => 'account'
  ctx.quark.request = async <T>(spec: RequestSpec) => {
    sent.push(spec)
    const body = responses.shift()
    if (body instanceof Error) throw body
    if (!body) throw Error('unexpected request')
    return { httpStatus: 200, accepted: false, authError: false, body: body as Envelope<T> }
  }
  async function call(name: string, input: unknown = {}) {
    const op = operations.find((o) => o.id === name)
    if (!op) throw Error(name)
    const result = await execute(op, ctx, input)
    return { ...result, data: result.data as Record<string, unknown> }
  }
  async function step(replay = false, stale?: unknown) {
    const job = jobs.at(-1)
    const handler = handlers.find((h) => h.kind === job?.kind)
    if (!job || !handler) throw Error('missing job')
    const result = await handler.run(
      { id: job.id, quark: ctx.quark, principal, env: ctx.env, replay, step: 0 },
      structuredClone(stale ?? job.state),
    )
    job.state = result.state
    job.status = result.status
    const pause = result.status === 'paused' ? handler.pause?.(result) : undefined
    job.resumable = pause?.resumable ?? false
    job.pauseReason = pause?.pauseReason
    return { ...result, resumable: job.resumable, pauseReason: job.pauseReason }
  }
  async function attach() {
    const job = jobs.at(-1)
    const handler = handlers.find((h) => h.kind === job?.kind)
    if (!job || !handler) throw Error('missing job')
    ctx.jobs = jobGateway(env, principal)
    const stub = env.JOBS.getByName(job.id)
    await runInDurableObject(stub, async (instance, object) => {
      Object.defineProperty(instance, 'handlers', {
        value: [
          {
            ...handler,
            run: (context: JobContext, raw: unknown) =>
              handler.run({ ...context, quark: ctx.quark }, raw),
          },
        ],
      })
      await instance.start(job.id, job.kind, job.state, principal)
      await object.storage.setAlarm(Date.now() + 60000)
    })
    return async (pending = false) => {
      await runInDurableObject(stub, async (_, object) => {
        const j = await object.storage.get<Record<string, unknown>>('journal')
        await object.storage.put('journal', { ...j, pending, due: 0 })
        await object.storage.setAlarm(Date.now() + 60000)
      })
      if (!(await runDurableObjectAlarm(stub))) throw Error('missing alarm')
      return ctx.jobs.get(job.id)
    }
  }
  return { ctx, call, step, sent, responses, jobs, attach }
}
