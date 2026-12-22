import { AppError } from '../../shared/errors'
import type { z } from 'zod'
import { allows } from './principal'
import type { OpContext, OperationDef, OpResult } from './operation'
import { confirmOperation } from './confirmations'
import { recovery } from './recovery'

export function invalidInput(issues: z.core.$ZodIssue[], wrapped = false) {
  return new AppError('invalid_input', undefined, {
    issues: issues.slice(0, 20).map((issue) => {
      const path = wrapped && issue.path[0] === 'request' ? issue.path.slice(1) : issue.path
      // Unknown keys and custom validators can put submitted data in Zod's message.
      let message: string
      switch (issue.code) {
        case 'unrecognized_keys':
          message = 'Remove unexpected fields.'
          break
        case 'invalid_type':
          message = `Expected ${issue.expected}.`
          break
        case 'too_small':
        case 'too_big':
        case 'invalid_value':
        case 'invalid_format':
          message = issue.message.slice(0, 200)
          break
        default:
          message = 'Check the format and allowed values.'
      }
      return { path: path.join('.').slice(0, 160), message }
    }),
  })
}
export async function execute(
  op: OperationDef,
  ctx: OpContext,
  raw: unknown,
): Promise<OpResult<unknown>> {
  if (!allows(ctx.principal, op)) throw new AppError('forbidden')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('invalid_input')
  const { confirmationId, ...fields } = raw as Record<string, unknown>
  const parsed = op.input.safeParse(fields)
  if (!parsed.success) throw invalidInput(parsed.error.issues)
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
