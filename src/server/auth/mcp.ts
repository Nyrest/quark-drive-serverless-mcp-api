import { requireMcpAuth } from '@better-auth/mcp'
import { AppError } from '../../shared/errors'
import { isScope } from '../../shared/scopes'
import type { Env } from '../env'
import type { Principal } from '../registry/principal'
import { bearer } from './bearer'
import { makeAuth } from './config'
import { accessDigest } from './oauth'
import { checkOrigin } from './origin'

export async function authenticateMcp(
  request: Request,
  env: Env,
  next: (p: Principal) => Promise<Response>,
) {
  const row = await env.DB.prepare('SELECT origin,user_id FROM installation WHERE id=1').first<{
    origin: string
    user_id: string
  }>()
  const origin = row?.origin ?? env.TRUSTED_ORIGIN ?? new URL(request.url).origin
  if (env.TRUSTED_ORIGIN && env.TRUSTED_ORIGIN !== origin) throw new AppError('forbidden')
  checkOrigin(request, origin)
  const header = request.headers.get('authorization') ?? ''
  const token = /^Bearer ([^ ]+)$/i.exec(header)?.[1]
  const invalid = () =>
    Response.json(
      { error: 'invalid_token' },
      {
        status: 401,
        headers: {
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
        },
      },
    )
  if (/^Bearer qdm_/i.test(header)) {
    let principal: Principal
    try {
      principal = await bearer(request, env)
    } catch (error) {
      if (row && error instanceof AppError && error.code === 'unauthorized') return invalid()
      throw error
    }
    // Paired scripts use REST only.
    if (principal.script) return invalid()
    return next(principal)
  }
  if (!row) throw new AppError('unauthorized')
  if (
    token &&
    !(await env.DB.prepare(`SELECT 1 FROM oauthAccessToken a JOIN oauthClient c ON a.clientId=c.clientId
 WHERE a.token=? AND a.revoked IS NULL AND a.expiresAt>? AND a.userId=? AND COALESCE(c.disabled,0)=0`)
      .bind(await accessDigest(token), new Date().toISOString(), row.user_id)
      .first())
  )
    return invalid()
  return requireMcpAuth(
    makeAuth(env, origin),
    async (_req, claims) => {
      const id = claims.azp
      if (
        !token ||
        typeof id !== 'string' ||
        claims.sub !== row.user_id ||
        claims.aud !== `${origin}/mcp` ||
        claims.client_id !== id ||
        typeof claims.scope !== 'string'
      )
        return invalid()
      const names = claims.scope.split(' ').filter((s) => s !== 'offline_access')
      if (!names.length || !names.every(isScope) || names.includes('transfer.direct'))
        return invalid()
      const now = Date.now()
      await env.DB.prepare(`INSERT INTO app_activity VALUES(?,?) ON CONFLICT(client_id)
 DO UPDATE SET last_used_at=excluded.last_used_at WHERE last_used_at<=?`)
        .bind(id, now, now - 60_000)
        .run()
      return next({ kind: 'oauth', id, scopes: new Set(names) })
    },
    { resource: `${origin}/mcp` },
  )(request)
}
