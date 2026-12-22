import { isScope } from '../../shared/scopes'
import { AppError } from '../../shared/errors'
import { sha256 } from '../crypto'
import type { Env } from '../env'
import type { Principal } from '../registry/principal'
import { checkOrigin } from './origin'
export async function bearer(req: Request, env: Env): Promise<Principal> {
  const token = /^Bearer (qdm_[A-Za-z0-9_-]{43})$/i.exec(
    req.headers.get('authorization') ?? '',
  )?.[1]
  if (!token) throw new AppError('unauthorized')
  const now = Date.now()
  const row = await env.DB.prepare(
    'SELECT id,scopes,last_used_at,(SELECT origin FROM installation WHERE id=1) AS origin FROM personal_tokens WHERE digest=? AND revoked_at IS NULL AND expires_at>?',
  )
    .bind(await sha256(token), now)
    .first<{ id: string; scopes: string; last_used_at: number | null; origin: string | null }>()
  if (!row) throw new AppError('unauthorized')
  if (env.TRUSTED_ORIGIN && row.origin && env.TRUSTED_ORIGIN !== row.origin)
    throw new AppError('forbidden')
  checkOrigin(req, row.origin ?? env.TRUSTED_ORIGIN ?? new URL(req.url).origin)
  const names: unknown = JSON.parse(row.scopes)
  if (!Array.isArray(names) || !names.length || !names.every(isScope))
    throw new AppError('forbidden')
  if (!row.last_used_at || now - row.last_used_at >= 60_000) {
    await env.DB.prepare(
      'UPDATE personal_tokens SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at<=?)',
    )
      .bind(now, row.id, now - 60_000)
      .run()
  }
  return { kind: 'pat', id: row.id, scopes: new Set(names) }
}
