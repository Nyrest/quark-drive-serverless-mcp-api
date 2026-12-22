import { createHash } from 'node:crypto'
import { AppError } from '../../shared/errors'
import { seal, unseal } from '../crypto'
import { signedHeaders } from '../quark/client'
import type { AccountOptions, StreamOptions } from '../quark/gateway'
import { restrictedFetch } from '../quark/hosts'
import { AccountBinding } from './account-binding'

const pre = '/open/v1/file/upload_pre'

export class AccountTransfers extends AccountBinding {
  async prepareUpload({ accountKey }: AccountOptions = {}) {
    const snap = await this.snapshot(await this.get(), accountKey)
    const signed = await signedHeaders('POST', pre, await this.keys.resolve(), this.now())
    // This is the request challenge only. File digests and samples are supplied by the client.
    const digest = (s: string) => createHash('md5').update(s).digest('hex')
    const seed1 = digest(digest(snap.data.userId + signed.get('x-pan-token')))
    const reservation = crypto.randomUUID()
    const expiresAt = this.now() + 300000
    const cipher = await seal(
      this.env.BETTER_AUTH_SECRET,
      'upload-reservation',
      reservation,
      JSON.stringify(Object.fromEntries(signed)),
    )
    await this.guard(snap, true)
    const sql = this.storage.sql
    sql.exec(
      'CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY,generation INTEGER,expires INTEGER,cipher TEXT)',
    )
    sql.exec(
      'DELETE FROM reservations WHERE expires<=? OR generation<>?',
      this.now(),
      snap.generation,
    )
    sql.exec(
      'INSERT INTO reservations VALUES(?,?,?,?)',
      reservation,
      snap.generation,
      expiresAt,
      cipher,
    )
    return { generation: snap.generation, seed1, reservation, expiresAt }
  }
  async uploadPre(id: string, body: Record<string, unknown>, { accountKey }: AccountOptions = {}) {
    const sql = this.storage.sql
    const exists = sql
      .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reservations'")
      .toArray().length
    const row = exists
      ? sql
          .exec<{ generation: number; expires: number; cipher: string }>(
            'DELETE FROM reservations WHERE id=? RETURNING generation,expires,cipher',
            id,
          )
          .toArray()[0]
      : undefined
    if (!row || row.expires <= this.now() || row.generation !== (await this.get()).generation)
      throw new AppError('upload_challenge_expired', undefined, { retryable: true })
    const headers = new Headers(
      JSON.parse(await unseal(this.env.BETTER_AUTH_SECRET, 'upload-reservation', id, row.cipher)),
    )
    return this.attempt(
      { path: pre, method: 'POST', body, accountKey },
      { headers, generation: row.generation },
    )
  }
  async stream(url: string, { range, ifRange, signal, accountKey }: StreamOptions = {}) {
    const grant = await this.downloadHeaders(accountKey)
    const res = await restrictedFetch(
      new URL(url),
      {
        signal,
        headers: {
          ...grant.headers,
          'Accept-Encoding': 'identity',
          ...(range ? { Range: range } : {}),
          ...(range && ifRange ? { 'If-Range': ifRange } : {}),
        },
      },
      this.env.DB,
      async (target, init) => {
        if ((await this.get()).generation !== grant.generation)
          throw new AppError('account_changed')
        return this.send(target, init)
      },
    )
    const encoding = res.headers.get('content-encoding')
    if (res.status === 206 && encoding !== null && encoding.toLowerCase() !== 'identity') {
      await res.body?.cancel()
      throw new AppError('upstream')
    }
    const headers = new Headers()
    for (const k of [
      'content-type',
      'content-encoding',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'last-modified',
    ]) {
      const value = res.headers.get(k)
      if (value) headers.set(k, value)
    }
    return new Response(res.body, { status: res.status, headers })
  }
}
