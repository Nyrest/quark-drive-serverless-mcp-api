import { AppError } from '../../shared/errors'
import type { Principal } from '../registry/principal'

const lifetime = 30 * 86400000
// The secret stays with the local script. Only its SHA-256 passes through the app.
export async function pairScript(db: D1Database, p: Principal, code: string, now: number) {
  if (p.kind === 'session' || p.script) throw new AppError('forbidden')
  const expiresAt = now + lifetime
  const [, saved] = await db.batch([
    db.prepare('DELETE FROM script_keys WHERE expires_at<=?').bind(now),
    db
      .prepare(`INSERT INTO script_keys VALUES(?,?,?,?) ON CONFLICT(digest)
 DO UPDATE SET expires_at=excluded.expires_at WHERE kind=excluded.kind AND principal=excluded.principal`)
      .bind(code, p.kind, p.id, expiresAt),
  ])
  if (!saved.meta.changes) throw new AppError('conflict')
  return { expiresAt }
}
// A key works only while the app that paired it still has transfer access.
export async function scriptPrincipal(
  db: D1Database,
  digest: string,
  now: number,
): Promise<Principal | undefined> {
  const iso = new Date(now).toISOString()
  const row = await db
    .prepare(`SELECT k.kind,k.principal AS id FROM script_keys k WHERE k.digest=? AND k.expires_at>? AND (
 (k.kind='pat' AND EXISTS(SELECT 1 FROM personal_tokens t WHERE t.id=k.principal AND t.revoked_at IS NULL
 AND t.expires_at>? AND EXISTS(SELECT 1 FROM json_each(t.scopes) WHERE value='transfer')))
 OR (k.kind='oauth' AND EXISTS(SELECT 1 FROM oauthClient c JOIN installation i ON i.id=1
 WHERE c.clientId=k.principal AND COALESCE(c.disabled,0)=0 AND (
 EXISTS(SELECT 1 FROM oauthRefreshToken r WHERE r.clientId=c.clientId AND r.userId=i.user_id AND r.revoked IS NULL
 AND r.expiresAt>? AND EXISTS(SELECT 1 FROM json_each(r.scopes) WHERE value='transfer'))
 OR EXISTS(SELECT 1 FROM oauthAccessToken a WHERE a.clientId=c.clientId AND a.userId=i.user_id AND a.revoked IS NULL
 AND a.expiresAt>? AND EXISTS(SELECT 1 FROM json_each(a.scopes) WHERE value='transfer'))))))`)
    .bind(digest, now, now, iso, iso)
    .first<{ kind: 'oauth' | 'pat'; id: string }>()
  return row ? { ...row, scopes: new Set(['transfer']), script: true } : undefined
}
