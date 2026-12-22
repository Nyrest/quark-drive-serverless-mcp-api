import { env } from 'cloudflare:workers'
import { AppError } from '../../shared/errors'
import { makeAuth } from './config'
import { installation } from './origin'

export async function ownerSession(request: Request, recent = false) {
  const owner = await installation(request, env)
  const auth = makeAuth(env, owner.origin)
  const result = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true, disableRefresh: true },
  })
  if (
    !result ||
    result.user.id !== owner.user_id ||
    (recent && Date.now() - result.session.createdAt.getTime() >= 15 * 60_000)
  ) {
    throw new AppError('unauthorized')
  }
  return result
}

export async function requireSession(request: Request) {
  const { user, session } = await ownerSession(request)
  return { userId: user.id, sessionId: session.id }
}

export async function requireRecentSession(request: Request) {
  const { user, session } = await ownerSession(request, true)
  return { userId: user.id, sessionId: session.id }
}
