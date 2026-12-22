import { AppError } from '../../../shared/errors'
import type { OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import { lookup } from '../../quark/transfer'
import { insert, replacement, secretFor } from './records'

export async function createDownload(
  ctx: OpContext,
  fid?: string,
  replaces?: string,
  agentId?: string,
) {
  if (!!fid === !!replaces) throw new AppError('invalid_input')
  let accountKey: string
  if (replaces) {
    const { r, s, principal } = await secretFor(ctx, replaces)
    if (principal !== owner(ctx.principal)) throw new AppError('not_found')
    if (r.direction !== 'download' || r.directory || !r.fid) throw new AppError('invalid_input')
    const existing = await replacement(ctx, replaces)
    if (existing) return existing
    accountKey = s.accountKey
    agentId = s.agentId
    fid = r.fid
  } else accountKey = await ctx.quark.accountKey()
  if (!fid) throw new AppError('invalid_input')
  const { size, name, sourceUpdatedAt } = await lookup(ctx, fid, accountKey, agentId)
  return insert(
    ctx,
    {
      id: crypto.randomUUID(),
      direction: 'download',
      size,
      name,
      fid,
      replaces,
      directory: false,
      status: 'pending',
      createdAt: ctx.now(),
      updatedAt: ctx.now(),
      transferred: 0,
    },
    { accountKey, sourceUpdatedAt, agentId },
  )
}
export async function downloadGrant(ctx: OpContext, id: string) {
  if (ctx.principal.kind !== 'pat' || !ctx.principal.scopes.has('transfer.direct'))
    throw new AppError('forbidden')
  const job = await downloadJob(ctx, id)
  const { s } = job
  const grant = await currentFile(ctx, job.fid, s.accountKey, job)
  const { headers } = await ctx.quark.downloadHeaders({ accountKey: s.accountKey })
  return { ...grant, headers }
}
type Fingerprint = { size: number; updated?: number; etag?: string; modified?: string }
async function downloadJob(ctx: OpContext, id: string) {
  const job = await secretFor(ctx, id)
  const { r, downloadIdentity } = job
  if (!r.fid || r.direction !== 'download' || r.directory) throw new AppError('conflict')
  if (r.status === 'cancelled') throw new AppError('transfer_cancelled')
  if (r.status === 'publishing') throw new AppError('transfer_finishing')
  if (r.status !== 'pending' && r.status !== 'downloading') throw new AppError('conflict')
  const pinned: Fingerprint | undefined =
    downloadIdentity && downloadIdentity !== '{}' ? JSON.parse(downloadIdentity) : undefined
  return { ...job, fid: r.fid, pinned }
}
type DownloadJob = Awaited<ReturnType<typeof downloadJob>>
async function currentFile(ctx: OpContext, fid: string, accountKey: string, job?: DownloadJob) {
  const file = await lookup(ctx, fid, accountKey, job?.s.agentId)
  if (job) {
    const updated = job.pinned?.updated ?? job.s.sourceUpdatedAt
    if (
      job.r.size !== file.size ||
      job.r.name !== file.name ||
      (updated !== undefined && updated !== file.sourceUpdatedAt)
    )
      throw new AppError('transfer_changed')
  }
  return file
}
// Only one of several simultaneous first requests can establish the identity.
// Compare the winner before releasing any bytes. No write for subsequent reads.
async function pin(ctx: OpContext, job: DownloadJob, current: Fingerprint) {
  const value = JSON.stringify(current)
  const args = [job.r.id, job.principal, job.fid]
  const where =
    "id=? AND principal=? AND json_extract(details,'$.fid')=? AND status IN ('pending','downloading')"
  if (!job.pinned) {
    const result = await ctx.db
      .prepare(
        `UPDATE transfers SET download_identity=? WHERE ${where} AND download_identity IS ? AND lease_until<=?`,
      )
      .bind(value, ...args, job.downloadIdentity, ctx.now())
      .run()
    if (result.meta.changes) return
  }
  const row = await ctx.db
    .prepare(`SELECT download_identity FROM transfers WHERE ${where}`)
    .bind(...args)
    .first<{ download_identity: string | null }>()
  if (!row) {
    await downloadJob(ctx, job.r.id)
    throw new AppError('conflict')
  }
  if (row.download_identity !== value) throw new AppError('transfer_changed')
}
export async function downloadContent(
  ctx: OpContext,
  id: string,
  range?: string,
  ifRange?: string,
  metadata = false,
) {
  const job = await downloadJob(ctx, id)
  const etag = job.pinned?.etag
  const validator = etag && !etag.startsWith('W/') ? etag : job.pinned?.modified
  return content(ctx, job.fid, range, ifRange ?? validator, metadata, job)
}
export function interval(value: string, size: number) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(value)
  if (!m || (!m[1] && !m[2]) || !size) return null
  const a = Number(m[1]),
    b = Number(m[2])
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null
  const start = m[1] ? a : Math.max(0, size - b)
  const end = m[1] && m[2] ? Math.min(size - 1, b) : size - 1
  if (start > end) return null
  return { start, end }
}
export async function content(
  ctx: OpContext,
  fid: string,
  range?: string,
  ifRange?: string,
  metadata = false,
  job?: DownloadJob,
) {
  const accountKey = job?.s.accountKey ?? (await ctx.quark.accountKey())
  const file = await currentFile(ctx, fid, accountKey, job)
  const { size } = file
  const bounds = range === undefined ? undefined : interval(range, size)
  const headers = new Headers({
    'cache-control': 'private, no-store',
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment',
    'x-content-type-options': 'nosniff',
  })
  const unsatisfied = () => {
    headers.set('content-range', `bytes */${size}`)
    return new Response(null, { headers, status: 416 })
  }
  if (bounds === null) return unsatisfied()
  if (metadata) {
    headers.set('content-length', String(size))
    if (job?.pinned?.etag) headers.set('etag', job.pinned.etag)
    if (job?.pinned?.modified) headers.set('last-modified', job.pinned.modified)
    return new Response(null, { headers })
  }
  if (job?.downloadIdentity === '{}' && bounds?.start) throw new AppError('transfer_changed')
  for (let i = 0; i < 2; i++) {
    const current = i ? await currentFile(ctx, fid, accountKey, job) : file
    if (current.size !== size || current.name !== file.name) throw new AppError('conflict')
    const response = await ctx.quark.stream(current.url, {
      accountKey,
      range,
      ifRange: range ? ifRange : undefined,
      signal: ctx.signal,
    })
    const { status, body } = response
    const cr = response.headers.get('content-range')
    const length = response.headers.get('content-length')
    if (status === 416 && range) {
      await body?.cancel()
      if (cr && cr !== `bytes */${size}`) throw new AppError(job ? 'transfer_changed' : 'upstream')
      return unsatisfied()
    }
    if ([401, 403].includes(status) && !i) {
      await body?.cancel()
      continue
    }
    const expected = status === 206 && bounds ? bounds.end - bounds.start + 1 : size
    const total =
      status === 206 ? cr?.match(/^bytes \d+-\d+\/(\d+)$/)?.[1] : status === 200 ? length : null
    if (job && total && /^\d+$/.test(total) && Number(total) !== size) {
      await body?.cancel()
      throw new AppError('transfer_changed')
    }
    const valid =
      status === 206
        ? bounds && cr === `bytes ${bounds.start}-${bounds.end}/${size}`
        : status === 200 && !cr
    if (
      !valid ||
      (length !== null && length !== String(expected)) ||
      (!body && expected) ||
      (response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity'
    ) {
      await body?.cancel()
      throw new AppError('upstream', undefined, {
        upstream: {
          code: status,
          message: valid
            ? 'Storage sent an unexpected length or encoding.'
            : 'Storage did not return the requested bytes.',
        },
      })
    }
    if (job) {
      try {
        await pin(ctx, job, {
          size,
          updated: current.sourceUpdatedAt,
          etag: response.headers.get('etag') || undefined,
          modified: response.headers.get('last-modified') || undefined,
        })
      } catch (error) {
        await body?.cancel()
        throw error
      }
    }
    for (const key of [
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'last-modified',
    ]) {
      const value = response.headers.get(key)
      if (value) headers.set(key, value)
    }
    // Preserve a whole 200 as such, even on an If-Range miss. No buffering or tee.
    return new Response(body, { status, headers })
  }
  throw new AppError('upstream')
}
