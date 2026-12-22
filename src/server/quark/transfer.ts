import { z } from 'zod'
import { AppError } from '../../shared/errors'
import type { OpContext } from '../registry/operation'
import { requireData } from './envelope'
import type { QuarkReply } from './gateway'
import { allowedUrl, restrictedFetch } from './hosts'

export function upstream<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw unexpected(parsed.error.issues.map((i) => i.path.join('.') || 'data'))
  return parsed.data
}
// Name the fields that did not fit, never their values.
export function unexpected(fields: string[]) {
  return new AppError('upstream', undefined, {
    upstream: {
      code: 200,
      message: `Unexpected reply from Quark: ${fields.slice(0, 5).join(', ')}`,
    },
  })
}
// Preserve Quark's numeric reason and plain-language explanation, but never
// echo a challenge, task identifier, signed link or authorization material.
export function uploadData(reply: QuarkReply, secrets: string[] = []) {
  try {
    return requireData(reply, secrets)
  } catch (error) {
    if (error instanceof AppError) {
      const code = error.options.upstream?.code
      if (code === 32003)
        error.options.recovery = 'Free up space or increase your storage. 请清理网盘或扩容。'
      if (code === 23018)
        error.options.recovery =
          'Quark limits the size of files this connection can download. Download this one in the Quark app. 夸克限制了此连接可下载的文件大小，请在夸克 App 中下载此文件。'
      if (code === 32004)
        error.options.recovery =
          'Choose a smaller file or increase the single-file limit. 请选择较小文件或提升单文件上限。'
    }
    throw error
  }
}
const headers = z.record(z.string(), z.string())
export const outcome = z.object({
  same_path_file_reused: z.boolean().nullish(),
  finish: z.union([z.boolean(), z.literal(0), z.literal(1)]).optional(),
  fid: z.string().optional(),
  task_id: z.string().min(1).optional(),
  part_size: z.number().int().positive().optional(),
  common_headers: headers.nullish(),
  upload_urls: z
    .array(
      z.object({
        part_number: z.number().int().positive().optional(),
        upload_url: z.string(),
        signature_info: z.object({ signature: z.string().min(1) }),
      }),
    )
    .optional(),
})
export const grant = z.object({
  n: z.number().int().positive(),
  size: z.number().int().nonnegative(),
  url: z.string(),
  headers,
  expiresAt: z.number().nullable(),
})
export type Grant = z.output<typeof grant>
export function expiry(url: URL) {
  const p = url.searchParams
  for (const raw of [p.get('auth_key')?.split('-')[0], p.get('Expires'), p.get('expires')]) {
    if (raw && /^\d+$/.test(raw) && Number(raw) > 0 && Number.isSafeInteger(Number(raw) * 1000))
      return Number(raw) * 1000
  }
  return null
}
async function storage(db: D1Database, value: string, upload = false) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw unexpected(['url'])
  }
  await allowedUrl(url, db, upload)
  return url
}
export async function grants(
  ctx: OpContext,
  data: z.output<typeof outcome>,
  parts: { n: number; size: number }[],
  fallback?: Record<string, string>,
  form = false,
) {
  const urls = data.upload_urls
  if (!urls || urls.length !== parts.length) throw new AppError('upstream')
  const common = new Headers(data.common_headers ?? fallback)
  for (const key of [
    'host',
    'content-length',
    'transfer-encoding',
    'cookie',
    'connection',
    'proxy-authorization',
    'x-pan-token',
    'x-pan-client-token',
    'x-client-token',
  ])
    common.delete(key)
  const result: Grant[] = []
  for (const { n, size } of parts) {
    const item = form ? urls[0] : urls.find((u) => u.part_number === n)
    if (!item || (item.part_number !== undefined && item.part_number !== n))
      throw new AppError('upstream')
    const url = await storage(ctx.db, item.upload_url, true)
    const h = new Headers(common)
    h.set('Authorization', item.signature_info.signature)
    result.push({
      n,
      size,
      url: item.upload_url,
      headers: Object.fromEntries(h),
      expiresAt: expiry(url),
    })
  }
  return result
}
export async function putPart(ctx: OpContext, g: Grant) {
  const request = ctx.request
  if (g.size > 95000000)
    throw new AppError('too_large', 'Direct upload required.', {
      recovery: 'Use the signed PUT URL for this part.',
    })
  if (
    !request ||
    request.headers.get('content-length') !== String(g.size) ||
    (!request.body && g.size) ||
    request.headers.has('content-encoding')
  )
    throw new AppError('invalid_input')
  if (g.expiresAt !== null && g.expiresAt <= ctx.now())
    throw new AppError('conflict', undefined, { recovery: 'Resume and request fresh part grants.' })
  // An incoming fixed-length Request body retains its length when passed through unchanged.
  const response = await restrictedFetch(
    new URL(g.url),
    {
      method: 'PUT',
      headers: { ...g.headers, 'Content-Length': String(g.size) },
      body: request.body ?? new Uint8Array(),
      signal: ctx.signal,
    },
    ctx.db,
    undefined,
    true,
  )
  await response.body?.cancel()
  const etag = response.headers.get('etag')
  if (!response.ok || !etag)
    throw new AppError('upstream', undefined, {
      recovery: 'Resume and reconcile before retrying this part.',
      upstream: { code: response.status, message: 'Storage did not confirm this part.' },
    })
  return etag
}
export async function lookup(ctx: OpContext, fid: string, accountKey: string, agentId?: string) {
  for (let i = 0; i < 2; i++) {
    const data = upstream(
      z.object({
        size: z.coerce.number().int().nonnegative(),
        file_name: z.string().max(1024).nullish(),
        updated_at: z.coerce.number().int().nonnegative().nullish().catch(undefined),
        download_url: z.string(),
      }),
      uploadData(
        await ctx.quark.request({
          accountKey,
          method: 'POST',
          path: '/open/v1/file/get_download_url',
          queryMode: 'download',
          transportRetry: true,
          agentId,
          body: { fid },
        }),
      ),
    )
    // Quark answers with another ID for the same file, so the caller compares name, size and version.
    const url = await storage(ctx.db, data.download_url)
    const stated = expiry(url)
    // A link that was issued just now cannot have expired. An older time is when it was signed.
    const expiresAt = stated !== null && stated > ctx.now() ? stated : null
    if (expiresAt === null || expiresAt > ctx.now() + 300000 || i === 1)
      return {
        url: data.download_url,
        expiresAt,
        size: data.size,
        name: data.file_name || fid,
        fid,
        sourceUpdatedAt: data.updated_at ?? undefined,
      }
  }
  throw new AppError('upstream')
}
export async function freeName(
  ctx: OpContext,
  accountKey: string,
  parent: string,
  name: string,
  policy: string,
  directory: boolean,
) {
  const names = new Set<string>()
  const seen = new Set<string>()
  let cursor: unknown
  for (;;) {
    const reply = await ctx.quark.request({
      accountKey,
      method: 'POST',
      path: '/open/v1/file/list',
      transportRetry: true,
      body: {
        parent_fid: parent,
        size: 100,
        sort: 'updated_at:desc',
        ...(cursor ? { query_cursor: cursor } : {}),
      },
    })
    const data = upstream(
      z.object({
        file_list: z
          .array(z.object({ filename: z.string().optional(), file_name: z.string().optional() }))
          .nullish(),
        last_page: z.boolean(),
        next_query_cursor: z.unknown().optional(),
      }),
      requireData(reply),
    )
    for (const item of data.file_list ?? []) {
      const candidate = item.filename ?? item.file_name
      if (!candidate) throw new AppError('upstream')
      names.add(candidate)
    }
    if (data.last_page) break
    const next = upstream(
      z.looseObject({ version: z.string(), token: z.string() }),
      data.next_query_cursor,
    )
    const key = `${next.version}\0${next.token}`
    if (seen.has(key)) throw new AppError('upstream')
    seen.add(key)
    cursor = next
    const gap = reply.body.metadata?.tq_gap
    if (typeof gap === 'number' && gap > 0 && Number.isFinite(gap))
      await new Promise((resolve) => setTimeout(resolve, gap))
  }
  if (!names.has(name)) return name
  if (policy === 'ask')
    throw new AppError('conflict', 'This name already exists.', {
      recovery: 'Choose skip or keep_both after checking the destination.',
    })
  if (policy === 'skip') return null
  const dot = directory ? -1 : name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const suffix = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; ; i++) {
    const result = `${stem} (${i})${suffix}`
    if (!names.has(result)) return result
  }
}
