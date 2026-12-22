import { AppError } from '../../../shared/errors'
import { seal, unseal } from '../../crypto'
import type { Env } from '../../env'

export async function saveSnapshot(
  env: Env,
  binding: string,
  value: unknown,
  expires: number | null,
  seen?: Map<string, number>,
  staging?: { ids: string[]; parts: number },
) {
  const id = crypto.randomUUID()
  const cipher = await seal(
    env.BETTER_AUTH_SECRET,
    'file-snapshot',
    `${binding}:${id}`,
    JSON.stringify(value),
  )
  const writes = []
  if (seen) {
    const entries = [...seen]
    for (let i = 0; i < entries.length; i += 1000) {
      writes.push(
        env.DB.prepare(
          "INSERT OR IGNORE INTO file_seen(digest,first_page,expires) SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),? FROM json_each(?)",
        ).bind(expires, JSON.stringify(entries.slice(i, i + 1000))),
      )
    }
    writes.push(
      env.DB.prepare(
        'DELETE FROM file_seen WHERE rowid IN (SELECT rowid FROM file_seen WHERE expires < ? LIMIT 500)',
      ).bind(Date.now()),
    )
  }
  const size = 512 * 1024
  for (let i = 0; i < cipher.length; i += size) {
    writes.push(
      env.DB.prepare('INSERT INTO file_snapshots(id,part,expires,cipher) VALUES(?,?,?,?)').bind(
        id,
        i / size,
        expires,
        cipher.slice(i, i + size),
      ),
    )
  }
  writes.push(
    env.DB.prepare(
      'DELETE FROM file_snapshots WHERE rowid IN (SELECT rowid FROM file_snapshots WHERE expires < ? LIMIT 64)',
    ).bind(Date.now()),
  )
  if (staging) {
    // Unpublished chunks are unreachable and expire if interrupted. Keep each
    // staging batch small even for a proposal spanning several rows.
    for (let i = 0; i < writes.length; i += 4) await env.DB.batch(writes.slice(i, i + 4))
    staging.ids.push(id)
    staging.parts += Math.ceil(cipher.length / size)
  } else await env.DB.batch(writes)
  return id
}
export async function readSnapshot<T>(env: Env, binding: string, id: string): Promise<T> {
  const rows = await env.DB.prepare(
    'SELECT cipher FROM file_snapshots WHERE id=? AND (expires IS NULL OR expires>?) ORDER BY part',
  )
    .bind(id, Date.now())
    .all<{ cipher: string }>()
  if (!rows.results.length) throw new AppError('not_found')
  try {
    return JSON.parse(
      await unseal(
        env.BETTER_AUTH_SECRET,
        'file-snapshot',
        `${binding}:${id}`,
        rows.results.map((row) => row.cipher).join(''),
      ),
    )
  } catch {
    throw new AppError('invalid_input')
  }
}
