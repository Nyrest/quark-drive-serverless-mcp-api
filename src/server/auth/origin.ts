import { AppError } from '../../shared/errors'
import type { Env } from '../env'

export function googleCallback(callback: string) {
  return /^https:\/\/oauth-redirect(?:-test|-sandbox)?\.googleusercontent\.com\/(?:a|r)\/[A-Za-z0-9_-]+$/.test(
    callback,
  )
}

export function checkOrigin(request: Request, expected: string) {
  const url = new URL(request.url)
  const host = request.headers.get('host')
  const origin = request.headers.get('origin')
  if (
    url.username ||
    url.password ||
    url.origin !== expected ||
    (host !== null && host.toLowerCase() !== url.host) ||
    (origin !== null && origin !== expected)
  )
    throw new AppError('forbidden')
}

export async function installation(request: Request, env: Env) {
  const row = await env.DB.prepare('SELECT user_id, origin FROM installation WHERE id=1').first<{
    user_id: string
    origin: string
  }>()
  if (!row) throw new AppError('unauthorized')
  if (env.TRUSTED_ORIGIN && env.TRUSTED_ORIGIN !== row.origin) throw new AppError('forbidden')
  checkOrigin(request, row.origin)
  return row
}
