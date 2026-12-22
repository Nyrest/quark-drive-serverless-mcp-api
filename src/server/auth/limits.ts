import { AppError } from '../../shared/errors'
import { sha256 } from '../crypto'

export async function limit(db: D1Database, request: Request, action: string, max: number) {
  const now = Date.now()
  const bucket = await sha256(`${action}:${request.headers.get('cf-connecting-ip') ?? 'local'}`)
  const row = await db
    .prepare(`INSERT INTO auth_attempts VALUES(?,?,1)
 ON CONFLICT(bucket) DO UPDATE SET
 attempts=CASE WHEN resets_at<=? THEN 1 ELSE attempts+1 END,
 resets_at=CASE WHEN resets_at<=? THEN excluded.resets_at ELSE resets_at END
 RETURNING attempts`)
    .bind(bucket, now + 60_000, now, now)
    .first<number>('attempts')
  if (!row || row > max)
    throw new AppError('rate_limited', 'Too many attempts.', {
      recovery: 'Wait a minute and try again.',
    })
  if (row === 1) await db.prepare('DELETE FROM auth_attempts WHERE resets_at<=?').bind(now).run()
}
