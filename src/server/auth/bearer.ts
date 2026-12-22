import { isScope } from '../../shared/scopes'
import { AppError } from '../../shared/errors'
import { sha256 } from '../crypto'
import type { Env } from '../env'
import type { Principal } from '../registry/principal'
import { checkOrigin } from './origin'
import { scriptPrincipal } from './script-keys'

export async function bearer(req: Request, env: Env): Promise<Principal> {
  const token = /^Bearer (qdm_[A-Za-z0-9_-]{43})$/i.exec(
    req.headers.get('authorization') ?? '',
  )?.[1]
  if (!token) throw new AppError('unauthorized')
  const now = Date.now()
  const digest = await sha256(token)
  const row = await env.DB.prepare(
    'SELECT id,scopes,last_used_at,(SELECT origin FROM installation WHERE id=1) AS origin FROM personal_tokens WHERE digest=? AND revoked_at IS NULL AND expires_at>?',
  )
    .bind(digest, now)
    .first<{ id: string; scopes: string; last_used_at: number | null; origin: string | null }>()
  const script = row ? undefined : await scriptPrincipal(env.DB, digest, now)
  if (!row && !script) throw new AppError('unauthorized')
  const origin = row
    ? row.origin
    : await env.DB.prepare('SELECT origin FROM installation WHERE id=1').first<string>('origin')
  if (env.TRUSTED_ORIGIN && origin && env.TRUSTED_ORIGIN !== origin) throw new AppError('forbidden')
  checkOrigin(req, origin ?? env.TRUSTED_ORIGIN ?? new URL(req.url).origin)
  if (!row) {
    if (!script) throw new AppError('unauthorized')
    return script
  }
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
