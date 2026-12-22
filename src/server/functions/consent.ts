import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { requireSession } from '../auth/session'
import { consentDetails } from '../auth/apps'
import { dashboardPost } from '../auth/dashboard'

const query = z.string().min(1).max(16384)
export const getConsent = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ query }))
  .handler(async ({ data }) => {
    const request = getRequest()
    await requireSession(request)
    return consentDetails(request, env, data.query)
  })
export const decideConsent = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ query, accept: z.boolean() }))
  .handler(({ data }) =>
    dashboardPost('oauth2/consent', { oauth_query: data.query, accept: data.accept }),
  )
