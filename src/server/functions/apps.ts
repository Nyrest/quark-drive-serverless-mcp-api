import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { requireSession } from '../auth/session'
import {
  registerManual,
  clientInput,
  connection,
  connectionInput,
  listApps,
  unlink,
} from '../auth/apps'

export const getApps = createServerFn({ method: 'GET' }).handler(async () => {
  await requireSession(getRequest())
  return listApps(env.DB)
})
export const createManualClient = createServerFn({ method: 'POST' })
  .validator(clientInput)
  .handler(({ data }) => registerManual(getRequest(), env, data))
export const disconnectApp = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ clientId: z.string().min(1).max(128) }))
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    return unlink(env.DB, data.clientId)
  })
export const checkConnection = createServerFn({ method: 'GET' })
  .validator(connectionInput)
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    return connection(env.DB, data)
  })
