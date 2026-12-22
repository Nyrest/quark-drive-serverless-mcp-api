import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { AppError } from '../../shared/errors'
import { requireSession } from '../auth/session'
import { quarkGateway } from '../durable/account'
import { accountInfo, upgradeLink } from '../quark/account'
import { unwrap } from '../quark/gateway'

async function bind(action: 'start' | 'status' | 'cancel' | 'manual', code?: string) {
  const { sessionId } = await requireSession(getRequest())
  return unwrap(await env.ACCOUNT.getByName('account').binding(sessionId, action, code))
}
export const startConnection = createServerFn({ method: 'POST' }).handler(() => bind('start'))
export const connectionStatus = createServerFn({ method: 'POST' }).handler(() => bind('status'))
export const cancelConnection = createServerFn({ method: 'POST' }).handler(() => bind('cancel'))
export const submitConnectionCode = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ code: z.string().trim().min(1).max(4096) }))
  .handler(({ data }) => bind('manual', data.code))
export const connectionHealth = createServerFn({ method: 'GET' }).handler(async () => {
  await requireSession(getRequest())
  return quarkGateway(env).status()
})
export const renewConnection = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ generation: z.number().int().positive() }))
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    try {
      const status = unwrap(await env.ACCOUNT.getByName('account').renewNow(data.generation))
      return { kind: 'status' as const, status }
    } catch (error) {
      if (error instanceof AppError) {
        if (error.code === 'rate_limited' && error.options.retryAfterMs !== undefined)
          return { kind: 'limited' as const, retryAfterMs: error.options.retryAfterMs }
        if (error.code === 'reconnect' || error.code === 'not_connected')
          return { kind: 'reconnect' as const }
      }
      throw error
    }
  })
export const getAccountInfo = createServerFn({ method: 'GET' }).handler(async () => {
  await requireSession(getRequest())
  return accountInfo(quarkGateway(env))
})
export const getUpgradeLink = createServerFn({ method: 'POST' }).handler(async () => {
  await requireSession(getRequest())
  return upgradeLink(quarkGateway(env))
})
export const disconnectQuark = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ confirm: z.literal(true), generation: z.number().int().positive() }))
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    return unwrap(await env.ACCOUNT.getByName('account').disconnect(false, data.generation))
  })
export const decommissionQuark = createServerFn({ method: 'POST' })
  .validator(
    z.strictObject({
      confirm: z.literal(true),
      generation: z.number().int().positive(),
      nickname: z.string().min(1),
    }),
  )
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    const account = await accountInfo(quarkGateway(env))
    if (account.userInfo?.nickname !== data.nickname) throw new AppError('invalid_input')
    return unwrap(await env.ACCOUNT.getByName('account').disconnect(true, data.generation))
  })
export const unbindGuide = createServerFn({ method: 'POST' }).handler(async () => {
  await requireSession(getRequest())
  return unwrap(await env.ACCOUNT.getByName('account').guide())
})
