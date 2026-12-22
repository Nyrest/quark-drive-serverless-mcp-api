import { quarkGateway } from '../durable/account'
import { jobGateway } from '../durable/job'
import type { Env } from '../env'
import { confirmations, liveAccount } from './confirmations'
import type { OpContext } from './operation'
import type { Principal } from './principal'
export function context(
  env: Env,
  principal: Principal,
  request: Request,
  requestId: string,
): OpContext {
  const ctx: OpContext = {
    env,
    principal,
    requestId,
    signal: request.signal,
    db: env.DB,
    now: Date.now,
    confirmations: confirmations(env, principal, Date.now, () => liveAccount(ctx)),
    quark: quarkGateway(env),
    jobs: jobGateway(env, principal),
    idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
  }
  return ctx
}
