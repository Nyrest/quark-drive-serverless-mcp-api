import { AppError } from '../../shared/errors'
import { allows } from './principal'
import type { OpContext, OperationDef, OpResult } from './operation'
import { confirmOperation } from './confirmations'
import { recovery } from './recovery'
export async function execute(
  op: OperationDef,
  ctx: OpContext,
  raw: unknown,
): Promise<OpResult<unknown>> {
  if (!allows(ctx.principal, op)) throw new AppError('forbidden')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('invalid_input')
  const { confirmationId, ...fields } = raw as Record<string, unknown>
  const parsed = op.input.safeParse(fields)
  if (!parsed.success) throw new AppError('invalid_input')
  const input = parsed.data
  if (op.scope === 'job') await ctx.jobs.checkResumeScope(String(input.id))
  const key = op.effect === 'read' ? undefined : ctx.idempotencyKey
  if (key !== undefined && !/^[!-~]{1,128}$/.test(key)) throw new AppError('invalid_input')

  const { prepare, release, perform } = await recovery(op, ctx, input, key)
  const saved = await prepare()
  if (saved) return saved
  if (!op.confirm) return perform()
  let pinned: OpContext
  try {
    pinned = await confirmOperation(op, ctx, input, confirmationId)
  } catch (error) {
    await release()
    throw error
  }
  return perform(pinned)
}
