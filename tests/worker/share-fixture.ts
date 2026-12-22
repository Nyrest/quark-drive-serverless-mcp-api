import { env } from 'cloudflare:workers'
import { expect } from 'vitest'
import { context } from '../../src/server/registry/context'
import { execute, operations } from '../../src/server/registry'
import type { Envelope, RequestSpec, QuarkGateway } from '../../src/server/quark/gateway'
import type { JobHandler, JobSummary } from '../../src/server/durable/jobs'
import { AppError } from '../../src/shared/errors'
import { jobs as share } from '../../src/server/domain/share/jobs'
import { jobs as assistant } from '../../src/server/domain/assistant/jobs'
export function fixture(...replies: (Envelope | Error)[]) {
  const ctx = context(
    env,
    { kind: 'pat', id: 'fixture', scopes: new Set(['share', 'ai']) },
    new Request('https://example.org'),
    'r',
  )
  const calls: RequestSpec[] = []
  let key = 'original'
  ctx.quark = {
    accountKey: async () => key,
    request: async (spec: RequestSpec) => {
      if (spec.accountKey !== key) throw new AppError('account_changed')
      calls.push(spec)
      const body = replies.shift()
      if (!body || body instanceof Error) throw body ?? Error('unexpected')
      return { body, httpStatus: 200, authError: false, accepted: false }
    },
  } as QuarkGateway
  let state: unknown
  let job: JobSummary
  let handler: JobHandler
  ctx.jobs.start = async (kind, initial, id = crypto.randomUUID()) => {
    state = initial
    job = { kind, id, status: 'running', resumable: false, updatedAt: Date.now() }
    handler = [...share, ...assistant].find((h) => h.kind === kind) as JobHandler
    return job
  }
  ctx.jobs.get = async (id) => {
    expect(id).toBe(job.id)
    return job
  }
  async function run(id: string, input: unknown) {
    const op = operations.find((o) => o.id === id)
    if (!op) throw Error('missing')
    return (await execute(op, ctx, input)) as {
      data: Record<string, unknown>
      notice?: { text: string }
      nextCursor?: string
    }
  }
  return {
    ctx,
    calls,
    run,
    replies,
    disconnect() {
      key = 'share-guest'
    },
    switchAccount() {
      key = 'other'
    },
    restoreAccount() {
      key = 'original'
    },
    async step(replay = false, override = {}) {
      const step = await handler.run(
        { env, principal: ctx.principal, id: job.id, quark: ctx.quark, replay, step: 0 },
        { ...(state as object), ...override },
      )
      state = step.state
      job = {
        ...job,
        status: step.status,
        summary: step.summary,
        resumable: false,
        pauseReason: undefined,
        ...(step.status === 'paused' ? handler.pause?.(step) : {}),
      }
      if (job.status === 'running') expect(step.delayMs).toBe(2000)
      return step
    },
    result: () =>
      run(job.kind === 'assistant.ask' ? 'assistant.result' : 'share.result', { jobId: job.id }),
  }
}
export const ok = (data: unknown, member_hint?: string) => ({ status: 0, data, member_hint })
