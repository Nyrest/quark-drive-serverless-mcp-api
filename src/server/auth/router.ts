import { AppError } from '../../shared/errors'
import type { Env } from '../env'
import { makeAuth } from './config'
import { limit } from './limits'
import { installation } from './origin'
import { requireRecentSession, requireSession } from './session'
import { oauthError, tokenEndpoint } from './oauth'
import { allowedScopes } from './apps'
import { bounded } from '../quark/hosts'

const discovery = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server/api/auth',
  '/api/auth/.well-known/oauth-authorization-server',
  '/api/auth/jwks',
])
const routes = new Set([
  '/sign-in/email',
  '/sign-out',
  '/get-session',
  '/change-password',
  '/passkey/generate-register-options',
  '/passkey/generate-authenticate-options',
  '/passkey/verify-registration',
  '/passkey/verify-authentication',
  '/passkey/delete-passkey',
  '/passkey/update-passkey',
  '/oauth2/authorize',
  '/oauth2/token',
  '/oauth2/revoke',
  '/oauth2/consent',
  '/oauth2/register',
])
async function prune(db: D1Database) {
  const now = new Date().toISOString()
  await db.batch([
    db.prepare('DELETE FROM oauthAccessToken WHERE expiresAt<=?').bind(now),
    db.prepare('DELETE FROM oauthRefreshToken WHERE expiresAt<=?').bind(now),
    db
      .prepare(`DELETE FROM oauthClient WHERE userId IS NULL AND createdAt<?
 AND NOT EXISTS(SELECT 1 FROM oauthConsent o WHERE o.clientId=oauthClient.clientId)`)
      .bind(new Date(Date.now() - 86400000).toISOString()),
  ])
}
function clean(response: Response, body: unknown) {
  return Response.json(body, { status: response.status, headers: response.headers })
}
export async function authRoute(request: Request, env: Env) {
  const url = new URL(request.url),
    path = url.pathname.slice('/api/auth'.length)
  if (url.pathname === '/api/auth/sign-up/email') throw new AppError('forbidden')
  if (!discovery.has(url.pathname) && (!url.pathname.startsWith('/api/auth/') || !routes.has(path)))
    throw new AppError('not_found')
  const { origin, user_id } = await installation(request, env)
  const auth = makeAuth(env, origin)
  if (discovery.has(url.pathname)) {
    const response = await auth.handler(request)
    if (!response.ok || request.method !== 'GET' || path === '/jwks') return response
    // Only publish methods exposed by this gateway.
    const metadata = await response.json<Record<string, unknown>>()
    for (const field of Object.keys(metadata)) {
      if (/^(?:introspection_|dpop_|backchannel_)|_auth_signing_alg_values_supported$/.test(field))
        delete metadata[field]
    }
    if (metadata.revocation_endpoint)
      metadata.revocation_endpoint_auth_methods_supported =
        metadata.token_endpoint_auth_methods_supported
    return clean(response, metadata)
  }
  if (request.body) request = new Request(request, { body: await bounded(request, 65536) })
  if (path === '/oauth2/register') {
    if (request.method !== 'POST') return oauthError('invalid_request', 405)
    await limit(env.DB, request, path, 12)
    await prune(env.DB)
    if (
      await env.DB.prepare(`SELECT 1 FROM oauthClient c WHERE userId IS NULL AND
 NOT EXISTS(SELECT 1 FROM oauthConsent WHERE clientId=c.clientId) LIMIT 1 OFFSET 127`).first()
    )
      return oauthError('temporarily_unavailable', 429)
    const body = await request.json<Record<string, unknown>>().catch(() => null)
    if (
      !body ||
      !Array.isArray(body.redirect_uris) ||
      !body.redirect_uris.length ||
      body.redirect_uris.length > 10 ||
      body.redirect_uris.some(
        (uri) => typeof uri !== 'string' || uri.includes('*') || uri.length > 2048,
      ) ||
      (body.client_name !== undefined &&
        (typeof body.client_name !== 'string' || body.client_name.length > 128)) ||
      body.dpop_bound_access_tokens ||
      body.jwks_uri ||
      body.jwks ||
      body.backchannel_logout_uri ||
      body.skip_consent !== undefined ||
      !['none', 'client_secret_basic', 'client_secret_post'].includes(
        String(body.token_endpoint_auth_method ?? 'client_secret_basic'),
      )
    )
      return oauthError('invalid_client_metadata')
    // Never let a cookie or asserted metadata promote a dynamic client to dashboard ownership.
    return auth.handler(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
  }
  if (path === '/oauth2/authorize') {
    if (request.method !== 'GET') return oauthError('invalid_request', 405)
    await limit(env.DB, request, path, 60)
    const q = url.searchParams
    if (
      new Set(q.keys()).size !== Array.from(q.keys()).length ||
      q.get('code_challenge_method') !== 'S256' ||
      !/^[\w-]{43}$/.test(q.get('code_challenge') ?? '')
    )
      return oauthError('invalid_request')
    if (q.has('dpop_jkt')) return oauthError('invalid_request')
    if (q.has('resource') && q.get('resource') !== `${origin}/mcp`)
      return oauthError('invalid_target')
    q.set('resource', `${origin}/mcp`)
    if (!q.has('scope')) q.set('scope', 'drive.read')
    const scopes = q.get('scope')?.split(' ')
    if (
      !scopes?.some((s) => s !== 'offline_access') ||
      !scopes.every((s) => allowedScopes.some((a) => s === a))
    )
      return oauthError('invalid_scope')
    return auth.handler(new Request(url, request))
  }
  if (path === '/oauth2/token' || path === '/oauth2/revoke') {
    await limit(env.DB, request, path, 60)
    return tokenEndpoint(request, env, auth, origin, user_id)
  }
  if (request.method !== 'GET' && request.headers.get('origin') !== origin)
    throw new AppError('forbidden')
  if (path === '/oauth2/consent') await requireSession(request)
  if (
    path.startsWith('/passkey/') &&
    path !== '/passkey/generate-authenticate-options' &&
    path !== '/passkey/verify-authentication'
  )
    await requireRecentSession(request)
  if (path === '/sign-in/email' || path.startsWith('/passkey/') || path === '/change-password')
    await limit(env.DB, request, path, 10)
  if (path === '/change-password') {
    await requireSession(request)
    const body = await request.json<Record<string, unknown>>().catch(() => null)
    if (!body) throw new AppError('invalid_input')
    request = new Request(request, { body: JSON.stringify({ ...body, revokeOtherSessions: true }) })
  }
  const response = await auth.handler(request)
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
    return response
  if (path === '/passkey/verify-registration' || path === '/passkey/update-passkey') {
    type Key = { id: string; name?: string }
    const data = await response.json<Key & { passkey?: Key }>()
    const key = data.passkey ?? data
    const safe = { id: key.id, name: key.name }
    return clean(response, data.passkey ? { passkey: safe } : safe)
  }
  if (
    path === '/get-session' ||
    path === '/sign-in/email' ||
    path === '/change-password' ||
    path === '/passkey/verify-authentication'
  ) {
    const data = await response.json<{
      session?: { id: string; expiresAt: string }
      user?: { id: string; email: string }
      redirect?: boolean
      url?: string
    } | null>()
    if (!data) return clean(response, null)
    return clean(response, {
      redirect: data.redirect,
      url: data.url,
      user: data.user && { id: data.user.id, email: data.user.email },
      session: data.session && { id: data.session.id, expiresAt: data.session.expiresAt },
    })
  }
  return response
}
