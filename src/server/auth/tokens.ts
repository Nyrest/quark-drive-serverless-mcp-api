import { z } from 'zod'
import { scopes, type Scope } from '../../shared/scopes'
import { AppError } from '../../shared/errors'
import { sha256 } from '../crypto'
export const tokenInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.enum(scopes)).min(1).max(scopes.length),
  days: z.number().int().min(1).max(365).default(90),
})
export function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
export function randomSecret() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}
export async function createToken(db: D1Database, input: z.input<typeof tokenInput>) {
  const { name, scopes, days } = tokenInput.parse(input)
  const id = crypto.randomUUID(),
    token = `qdm_${randomSecret()}`,
    now = Date.now(),
    expiresAt = now + days * 86400000
  await db
    .prepare(
      'INSERT INTO personal_tokens(id,name,digest,last_four,scopes,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
    )
    .bind(
      id,
      name,
      await sha256(token),
      token.slice(-4),
      JSON.stringify([...new Set(scopes)]),
      now,
      expiresAt,
    )
    .run()
  return { id, token, expiresAt }
}
export async function listTokens(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT id,name,last_four AS lastFour,scopes,created_at AS createdAt,
 last_used_at AS lastUsedAt,expires_at AS expiresAt,revoked_at AS revokedAt FROM personal_tokens ORDER BY created_at DESC`)
    .all<{
      id: string
      name: string
      lastFour: string
      scopes: string
      createdAt: number
      lastUsedAt: number | null
      expiresAt: number
      revokedAt: number | null
    }>()
  return results.map((row) => ({ ...row, scopes: JSON.parse(row.scopes) as Scope[] }))
}
export async function revokeToken(db: D1Database, id: string) {
  const result = await db
    .prepare('UPDATE personal_tokens SET revoked_at=COALESCE(revoked_at,?) WHERE id=?')
    .bind(Date.now(), id)
    .run()
  if (!result.meta.changes) throw new AppError('not_found')
  return { ok: true }
}
