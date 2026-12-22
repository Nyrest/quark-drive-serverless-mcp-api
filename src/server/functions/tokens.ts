import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { requireSession, requireRecentSession } from '../auth/session'
import { createToken, listTokens, revokeToken, tokenInput } from '../auth/tokens'

export const getTokens = createServerFn({ method: 'GET' }).handler(async () => {
  await requireSession(getRequest())
  return listTokens(env.DB)
})
export const issueToken = createServerFn({ method: 'POST' })
  .validator(tokenInput)
  .handler(async ({ data }) => {
    await requireRecentSession(getRequest())
    return createToken(env.DB, data)
  })
export const revokePersonalToken = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ id: z.uuid() }))
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    return revokeToken(env.DB, data.id)
  })
