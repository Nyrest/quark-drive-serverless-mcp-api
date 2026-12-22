import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import type { filters } from '../domain/transfer/records'
async function actions() {
  const { dashboard } = await import('../domain/transfer/dashboard')
  return dashboard(getRequest())
}
const byId = (input: { id: string }) => input
export const listTransfers = createServerFn({ method: 'GET' })
  .validator((input: z.output<typeof filters>) => input)
  .handler(async ({ data }) => (await actions()).list(data))
export const getTransfer = createServerFn({ method: 'GET' })
  .validator(byId)
  .handler(async ({ data }) => (await actions()).get(data))
export const resumeTransfer = createServerFn({ method: 'POST' })
  .validator(byId)
  .handler(async ({ data }) => (await actions()).resume(data))
export const cancelTransfer = createServerFn({ method: 'POST' })
  .validator(byId)
  .handler(async ({ data }) => (await actions()).cancel(data))
export const deleteTransferRecord = createServerFn({ method: 'POST' })
  .validator(byId)
  .handler(async ({ data }) => (await actions()).deleteRecord(data))

// Thrown error properties do not survive production RPC serialization. Expose
// only the recovery fields that the dashboard can display.
export const changeTransfer = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ id: z.uuid(), action: z.enum(['resume', 'cancel', 'deleteRecord']) }))
  .handler(async ({ data: { action, id } }) => {
    const service = await actions()
    try {
      await service[action]({ id })
      return { ok: true as const }
    } catch (error) {
      const { asAppError } = await import('../../shared/errors')
      const { code, options } = asAppError(error)
      return {
        ok: false as const,
        code,
        existing: options.existing?.kind === 'transfer' ? options.existing : undefined,
      }
    }
  })
