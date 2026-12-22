import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { ownerSession } from '../auth/session'
import { dashboardPost } from '../auth/dashboard'
import { AppError } from '../../shared/errors'

export const getSession = createServerFn({ method: 'GET' }).handler(async () => {
  try {
    const { user, session } = await ownerSession(getRequest())
    return {
      userId: user.id,
      email: user.email,
      sessionId: session.id,
      expiresAt: session.expiresAt.getTime(),
      recentUntil: session.createdAt.getTime() + 900000,
    }
  } catch (error) {
    if (error instanceof AppError && error.code === 'unauthorized') return null
    throw error
  }
})
export const signIn = createServerFn({ method: 'POST' })
  .validator(
    z.strictObject({
      email: z.email().max(254),
      password: z.string().min(1).max(128),
      oauth_query: z.string().max(16384).optional(),
    }),
  )
  .handler(({ data }) => dashboardPost('sign-in/email', data))
export const signOut = createServerFn({ method: 'POST' }).handler(() => dashboardPost('sign-out'))
