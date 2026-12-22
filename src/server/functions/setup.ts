import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { claim, setupState } from '../auth/setup'

export const getSetupState = createServerFn({ method: 'GET' }).handler(() =>
  setupState(getRequest(), env),
)
export const claimOwner = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ email: z.email().max(254), password: z.string().min(12).max(128) }))
  .handler(({ data }) => claim(getRequest(), env, data))
