import { env } from 'cloudflare:workers'
import { context } from '../../src/server/registry/context'
import { execute, operations } from '../../src/server/registry'
import type { Envelope, RequestSpec } from '../../src/server/quark/gateway'
import { handlers } from '../../src/server/durable/handlers'
import type { Principal } from '../../src/server/registry/principal'
export const principal: Principal = {
  kind: 'pat',
  id: 'fixture',
  scopes: new Set(['drive.read', 'drive.write']),
}
export function fixture(...responses: Envelope[]) {
  const req = new Request('https://example.org')
  const ctx = context(env, principal, req, 'test')
  const sent: RequestSpec[] = []
  const jobs: { kind: string; id: string; state: unknown }[] = []
  ctx.quark.accountKey = async () => 'fixture'
  ctx.quark.request = async <T>(spec: RequestSpec) => {
    sent.push(spec)
    const body = responses.shift()
    if (!body) throw Error('unexpected request')
    return { body: body as Envelope<T>, httpStatus: 200, accepted: false, authError: false }
  }
  ctx.jobs.start = async (kind, state, id = crypto.randomUUID()) => {
    jobs.push({ kind, id, state })
    return { id, kind, status: 'running', resumable: false, updatedAt: Date.now() }
  }
  async function step(index = jobs.length - 1, replay = false) {
    const { id, kind, state } = jobs[index]
    const handler = handlers.find((x) => x.kind === kind)
    if (!handler) throw Error('missing handler')
    const result = await handler.run(
      { id, principal, env, quark: ctx.quark, replay, step: 0 },
      structuredClone(state),
    )
    jobs[index].state = result.state
    return {
      ...result,
      resumable: false,
      ...(result.status === 'paused' ? handler.pause?.(result) : undefined),
    }
  }
  async function call(id: string, input: unknown) {
    const op = operations.find((x) => x.id === id)
    if (!op) throw Error('missing operation')
    const result = await execute(op, ctx, input)
    return { ...result, data: result.data as Record<string, unknown> }
  }
  return { ctx, call, step, sent, jobs }
}
