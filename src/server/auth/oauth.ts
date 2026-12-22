import { timingSafeEqual } from 'node:crypto'
import type { Env } from '../env'
import { AppError } from '../../shared/errors'
import { allowedScopes } from './apps'
import { googleCallback } from './origin'
import { base64url } from './tokens'
import { type makeAuth, refreshSeconds } from './config'

type Auth = ReturnType<typeof makeAuth>
const encoder = new TextEncoder()
async function digest(value: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))))
}
// Present JWT digests as opaque handles to the provider's authenticated revocation endpoint.
export async function accessDigest(token: string) {
  return digest(await digest(token))
}
export function oauthError(error: string, status = 400) {
  return Response.json({ error }, { status })
}

interface Grant {
  access_token: string
  scope: string
  expires_at: number
  refresh_token?: string
}
// Better Auth normally stores only opaque access tokens. Register issued JWTs in the same
// table so code replay cleanup, refresh family deletion and client removal also cover them.
async function remember(db: D1Database, grant: Grant, form: URLSearchParams, owner: string) {
  const refresh = grant.refresh_token ? await digest(grant.refresh_token) : null
  const claims = JSON.parse(
    atob(grant.access_token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')),
  ) as { azp: string; sub: string }
  if (claims.sub !== owner || !claims.azp) throw new AppError('internal')
  const values = [
    crypto.randomUUID(),
    await accessDigest(grant.access_token),
    new Date(grant.expires_at * 1000).toISOString(),
    new Date().toISOString(),
    JSON.stringify(grant.scope.split(' ')),
  ]
  const sql = `INSERT INTO oauthAccessToken(id,token,expiresAt,createdAt,scopes,clientId,userId,authorizationCodeId,refreshId) `
  const result = refresh
    ? await db
        .prepare(`${sql}SELECT ?,?,?,?,?,clientId,userId,authorizationCodeId,id FROM oauthRefreshToken
 WHERE token=? AND clientId=? AND userId=? AND revoked IS NULL`)
        .bind(...values, refresh, claims.azp, owner)
        .run()
    : await db
        .prepare(`${sql}VALUES(?,?,?,?,?,?,?,?,NULL)`)
        .bind(...values, claims.azp, owner, await digest(form.get('code') ?? ''))
        .run()
  if (!result.meta.changes) throw new AppError('unauthorized')
}

function clientCredentials(form: URLSearchParams, authorization: string | null) {
  if (!authorization)
    return {
      id: form.get('client_id'),
      secret: form.get('client_secret'),
      method: 'client_secret_post',
    }
  if (!/^Basic /i.test(authorization) || form.has('client_secret')) return null
  try {
    const [id, secret, ...extra] = atob(authorization.slice(6)).split(':').map(decodeURIComponent)
    if (extra.length || (form.has('client_id') && form.get('client_id') !== id)) return null
    return { id, secret, method: 'client_secret_basic' }
  } catch {
    return null
  }
}

async function persistent(
  request: Request,
  db: D1Database,
  auth: Auth,
  form: URLSearchParams,
  resource: string,
  owner: string,
) {
  const credentials = clientCredentials(form, request.headers.get('authorization'))
  if (!credentials?.id) return
  const { id, secret, method } = credentials
  const client = await db
    .prepare(`SELECT g.callback,g.verified_at,g.revoked_at,c.clientSecret,c.tokenEndpointAuthMethod,c.redirectUris,c.disabled,c.userId
 FROM google_clients g JOIN oauthClient c ON c.clientId=g.client_id WHERE g.client_id=?`)
    .bind(id)
    .first<{
      callback: string
      verified_at: number | null
      revoked_at: number | null
      clientSecret: string
      tokenEndpointAuthMethod: string
      redirectUris: string
      disabled: number
      userId: string
    }>()
  if (!client) return
  if (
    !client.verified_at ||
    client.revoked_at !== null ||
    client.disabled ||
    client.userId !== owner ||
    !googleCallback(client.callback) ||
    client.redirectUris !== JSON.stringify([client.callback]) ||
    client.tokenEndpointAuthMethod !== method ||
    !secret ||
    !client.clientSecret ||
    !timingSafeEqual(encoder.encode(await digest(secret)), encoder.encode(client.clientSecret))
  )
    return oauthError('invalid_client', 401)
  if (
    request.headers.has('dpop') ||
    form.has('client_assertion') ||
    form.has('client_assertion_type')
  )
    return oauthError('invalid_request')
  const token = form.get('refresh_token')
  if (!token) return oauthError('invalid_request')
  const hash = await digest(token)
  const grant = await db
    .prepare(`SELECT r.id,r.scopes,s.id AS sid FROM oauthRefreshToken r
 LEFT JOIN session s ON r.sessionId=s.id AND s.expiresAt>?
 WHERE r.token=? AND r.clientId=? AND r.userId=? AND r.revoked IS NULL AND r.confirmation IS NULL AND r.resources=?`)
    .bind(new Date().toISOString(), hash, id, owner, JSON.stringify([resource]))
    .first<{ id: string; scopes: string; sid: string | null }>()
  if (!grant) return oauthError('invalid_grant')
  const granted: string[] = JSON.parse(grant.scopes)
  const scopes = form.get('scope')?.split(' ') ?? granted
  if (
    !granted.includes('offline_access') ||
    !scopes.some((s) => s !== 'offline_access') ||
    !scopes.every((s) => granted.includes(s) && allowedScopes.some((a) => a === s))
  )
    return oauthError('invalid_scope')
  const now = Date.now()
  const result = await db
    .prepare(`UPDATE oauthRefreshToken SET expiresAt=MAX(expiresAt,?)
 WHERE id=? AND token=? AND userId=? AND clientId=? AND expiresAt>? AND revoked IS NULL AND scopes=? AND resources=?
 AND EXISTS(SELECT 1 FROM google_clients g JOIN oauthClient c ON g.client_id=c.clientId
 WHERE g.client_id=? AND g.verified_at IS NOT NULL AND g.revoked_at IS NULL AND c.clientSecret=? AND COALESCE(c.disabled,0)=0)`)
    .bind(
      new Date(now + refreshSeconds * 1000).toISOString(),
      grant.id,
      hash,
      owner,
      id,
      new Date(now).toISOString(),
      grant.scopes,
      JSON.stringify([resource]),
      id,
      client.clientSecret,
    )
    .run()
  if (!result.meta.changes) return oauthError('invalid_grant')
  const issued = await auth.api.signPersistentGrant({
    body: { sub: owner, client: id, scope: scopes.join(' '), sid: grant.sid ?? undefined },
  })
  return Response.json({ ...issued, refresh_token: token })
}

export async function tokenEndpoint(
  request: Request,
  env: Env,
  auth: Auth,
  origin: string,
  owner: string,
) {
  const url = new URL(request.url)
  if (
    request.method !== 'POST' ||
    request.headers.has('dpop') ||
    request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded' ||
    url.search
  )
    return oauthError('invalid_request')
  const form = new URLSearchParams(await request.text())
  if (new Set(form.keys()).size !== Array.from(form.keys()).length)
    return oauthError('invalid_request')
  const resource = `${origin}/mcp`
  if (form.has('resource') && form.get('resource') !== resource) return oauthError('invalid_target')
  if (url.pathname.endsWith('/revoke')) {
    const token = form.get('token')
    if (token?.includes('.')) form.set('token', await digest(token))
    return auth.handler(new Request(request, { body: form.toString() }))
  }
  const type = form.get('grant_type')
  if (
    type === 'authorization_code' &&
    !/^[a-zA-Z0-9._~-]{43,128}$/.test(form.get('code_verifier') ?? '')
  )
    return oauthError('invalid_request')
  if (type === 'refresh_token' && !clientCredentials(form, request.headers.get('authorization')))
    return oauthError('invalid_client', 401)
  const google =
    type === 'refresh_token'
      ? await persistent(request, env.DB, auth, form, resource, owner)
      : undefined
  const response = google ?? (await auth.handler(new Request(request, { body: form.toString() })))
  if (response.ok) await remember(env.DB, await response.clone().json<Grant>(), form, owner)
  return response
}
