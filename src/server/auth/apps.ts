import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { z } from 'zod'
import { AppError } from '../../shared/errors'
import { oauthScopes } from '../../shared/scopes'
import type { Env } from '../env'
import { makeAuth } from './config'
import { installation, googleCallback } from './origin'
import { requireRecentSession } from './session'

export const allowedScopes = [...oauthScopes, 'offline_access'] as const
export const clientInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  callback: z.url().max(2048),
  google: z.boolean().default(false),
  method: z.enum(['client_secret_post', 'client_secret_basic']).default('client_secret_post'),
})
export async function registerManual(
  request: Request,
  env: Env,
  input: z.input<typeof clientInput>,
) {
  await requireRecentSession(request)
  const origin = new URL(request.url).origin
  const { name, callback, google, method } = clientInput.parse(input)
  if (callback.includes('*') || (google && !googleCallback(callback)))
    throw new AppError('invalid_input')
  // Use the same provider validation, hashed secret storage and resource links as DCR.
  const response = await makeAuth(env, origin).handler(
    new Request(`${origin}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: request.headers.get('cookie') ?? '',
      },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [callback],
        token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    }),
  )
  if (!response.ok) throw new AppError('invalid_input')
  const { client_id: clientId, client_secret: clientSecret } = await response.json<{
    client_id: string
    client_secret: string
  }>()
  if (!clientId || !clientSecret) throw new AppError('internal')
  const now = Date.now()
  if (google)
    await env.DB.prepare(
      'INSERT INTO google_clients(client_id,callback,verified_at,created_at) VALUES(?,?,?,?)',
    )
      .bind(clientId, callback, now, now)
      .run()
  return { clientId, clientSecret }
}
export async function listApps(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT c.clientId,c.name,c.redirectUris,c.userId IS NOT NULL AS manual,
 g.verified_at IS NOT NULL AS google,o.scopes,a.last_used_at AS lastUsedAt
 FROM oauthClient c LEFT JOIN google_clients g ON g.client_id=c.clientId AND g.revoked_at IS NULL
 LEFT JOIN oauthConsent o ON c.clientId=o.clientId LEFT JOIN app_activity a ON c.clientId=a.client_id
 WHERE c.userId IS NOT NULL OR o.id IS NOT NULL ORDER BY a.last_used_at DESC,c.createdAt DESC`)
    .all<{
      clientId: string
      name: string | null
      redirectUris: string
      manual: number
      google: number
      scopes: string | null
      lastUsedAt: number | null
    }>()
  return results.map((row) => ({
    clientId: row.clientId,
    name: row.name,
    callbacks: JSON.parse(row.redirectUris) as string[],
    manual: !!row.manual,
    google: !!row.google,
    scopes: JSON.parse(row.scopes ?? '[]') as string[],
    connected: row.scopes !== null,
    lastUsedAt: row.lastUsedAt,
  }))
}
export async function unlink(db: D1Database, id: string) {
  // Cascades to consent, client-resource links and all grants, including live JWTs.
  await db.batch([
    db.prepare('DELETE FROM google_clients WHERE client_id=?').bind(id),
    db.prepare('DELETE FROM oauthClient WHERE clientId=?').bind(id),
  ])
  return { ok: true }
}
export async function consentDetails(request: Request, env: Env, query: string) {
  const { origin } = await installation(request, env)
  if (!(await verifyOAuthQueryParams(query, env.BETTER_AUTH_SECRET)))
    throw new AppError('invalid_input')
  const params = new URLSearchParams(query)
  const clientId = params.get('client_id'),
    callback = params.get('redirect_uri')
  const scopes = params.get('scope')?.split(' ').filter(Boolean)
  if (
    !clientId ||
    !callback ||
    params.get('resource') !== `${origin}/mcp` ||
    !scopes?.length ||
    !scopes.every((s) => allowedScopes.some((a) => a === s))
  )
    throw new AppError('invalid_input')
  const client =
    await env.DB.prepare(`SELECT name,redirectUris, userId IS NOT NULL AS manual FROM oauthClient
 WHERE clientId=? AND COALESCE(disabled,0)=0`)
      .bind(clientId)
      .first<{ name: string | null; redirectUris: string; manual: number }>()
  if (!client || !JSON.parse(client.redirectUris).includes(callback))
    throw new AppError('invalid_input')
  return { clientId, name: client.name, manual: !!client.manual, callback, scopes }
}
export const connectionInput = z.union([
  z.strictObject({ clientId: z.string().min(1), since: z.number().int().nonnegative() }),
  z.strictObject({ tokenId: z.string().min(1), since: z.number().int().nonnegative() }),
])
export async function connection(db: D1Database, input: z.infer<typeof connectionInput>) {
  const lastUsedAt =
    'clientId' in input
      ? await db
          .prepare('SELECT last_used_at FROM app_activity WHERE client_id=?')
          .bind(input.clientId)
          .first<number>('last_used_at')
      : await db
          .prepare(
            'SELECT last_used_at FROM personal_tokens WHERE id=? AND revoked_at IS NULL AND expires_at>?',
          )
          .bind(input.tokenId, Date.now())
          .first<number>('last_used_at')
  return { connected: lastUsedAt !== null && lastUsedAt >= input.since, lastUsedAt }
}
