import { AppError, type Preview } from '../../shared/errors'
import { canonical, hex, seal, sha256 } from '../crypto'
import type { Env } from '../env'
import { unwrap } from '../quark/gateway'
import type { OpContext, OperationDef } from './operation'
import { owner, type Principal } from './principal'

export async function liveAccount(ctx: OpContext) {
  try {
    return await ctx.quark.accountKey()
  } catch (e) {
    if (e instanceof AppError && (e.code === 'not_connected' || e.code === 'disconnected'))
      return undefined
    throw e
  }
}
export function bindingDigest(accountKey?: string, facts?: unknown) {
  return sha256(canonical({ accountKey: accountKey ?? null, facts }))
}
export function confirmations(
  env: Env,
  p: Principal,
  now = Date.now,
  account?: () => Promise<string | undefined>,
) {
  const principal = owner(p)
  async function consumeBound(id: string, operation: string, input: unknown, binding: string) {
    // Delete and compare in one statement. A stale valid approval is spent even
    // when its facts changed. A wrong owner or input cannot consume it.
    const row = await env.DB.prepare(
      'DELETE FROM confirmations WHERE id=? AND principal=? AND operation=? AND digest=? AND expires_at>? RETURNING binding_digest',
    )
      .bind(id, principal, operation, await sha256(canonical(input)), now())
      .first<{ binding_digest: string | null }>()
    return !row ? 'missing' : row.binding_digest === binding ? 'approved' : 'changed'
  }
  return {
    async issue(
      operation: string,
      input: unknown,
      summary: string,
      binding?: string,
    ): Promise<Preview> {
      const confirmationId = hex(crypto.getRandomValues(new Uint8Array(16)))
      const expiresAt = now() + 900000
      const text = canonical(input)
      const payload = await seal(env.BETTER_AUTH_SECRET, 'confirmations', confirmationId, text)
      const digest = binding ?? (await bindingDigest(await account?.()))
      await env.DB.prepare(
        'INSERT INTO confirmations(id,principal,operation,digest,payload,expires_at,binding_digest) VALUES (?,?,?,?,?,?,?)',
      )
        .bind(confirmationId, principal, operation, await sha256(text), payload, expiresAt, digest)
        .run()
      return { confirmationId, expiresAt, summary }
    },
    consumeBound,
    async consume(id: string, operation: string, input: unknown) {
      return (
        (await consumeBound(id, operation, input, await bindingDigest(await account?.()))) ===
        'approved'
      )
    },
  }
}
export type Confirmations = ReturnType<typeof confirmations>

export async function confirmOperation(
  op: OperationDef,
  ctx: OpContext,
  input: Record<string, unknown>,
  confirmationId: unknown,
) {
  const stored =
    op.id === 'account.decommission'
      ? unwrap(await ctx.env.ACCOUNT.getByName('account').decommissionIdentity())
      : undefined
  // Nothing is connected, so there is nothing to approve.
  if (op.id === 'account.decommission' && !stored) return ctx
  const accountKey = stored?.key ?? (await liveAccount(ctx))
  // Keep legacy handlers that ask the gateway for the key on the same snapshot.
  const pinned: OpContext = {
    ...ctx,
    accountKey,
    quark: {
      ...ctx.quark,
      async accountKey() {
        if (accountKey === undefined) throw new AppError('not_connected')
        return accountKey
      },
    },
  }
  const digest = await bindingDigest(
    accountKey,
    stored?.generation ?? (await op.binding?.(pinned, input)),
  )
  const decision =
    typeof confirmationId === 'string'
      ? await ctx.confirmations.consumeBound(confirmationId, op.id, input, digest)
      : 'missing'
  if (decision === 'approved') return pinned
  if (op.confirm === 'conditional' && !op.preview) throw new AppError('invalid_input')
  const summary = (await op.preview?.(pinned, input)) ?? null
  if (decision === 'missing' && op.confirm === 'conditional' && summary === null) return pinned
  throw new AppError(
    decision === 'changed' ? 'confirmation_changed' : 'confirmation_required',
    undefined,
    {
      preview: await ctx.confirmations.issue(op.id, input, summary ?? op.summary, digest),
    },
  )
}
