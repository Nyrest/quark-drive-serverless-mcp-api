import { z } from 'zod'
import { AppError, type Notice } from '../../../shared/errors'
import { canonical, sha256 } from '../../crypto'
import { requireData, safeNotice } from '../../quark/envelope'
import { fileRequest, filesApi, type Row } from '../../quark/files'
import type { OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import { base, type FileRow, file, nonempty, object, project } from './rows'
import { readSnapshot, saveSnapshot } from './storage'

const size = z
  .union([z.int().min(1).max(100), z.string().regex(/^0*(?:[1-9][0-9]?|100)$/)])
  .overwrite(Number)
  .default(100)
const bytes = z
  .union([z.int().nonnegative(), z.string().regex(/^\d+$/)])
  .overwrite(Number)
  .optional()
const flag = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .overwrite((v) => v === true || v === 'true')
  .default(false)
const common = {
  cursor: z.uuid().optional(),
  all: flag,
}
export const list = z.strictObject({
  ...common,
  parentFid: z.string().default('0'),
  pageSize: size,
})
export const search = z.strictObject({
  ...common,
  parentFid: z.string().min(1).optional(),
  all: flag.removeDefault().default(true),
  keyword: z.string().min(1),
  size,
  searchType: z
    .enum(['mix', 'video', 'album', 'doc', 'audio', 'dir', 'package', 'other', 'app'])
    .default('mix'),
  minBytes: bytes,
  maxBytes: bytes,
  quiet: flag,
})
type Input = z.infer<typeof list> | z.infer<typeof search>
export const page = z.object({
  files: z.array(file).max(100),
  hasMore: z.boolean(),
  total: z.number(),
  retrieved: z.int(),
  matched: z.int(),
  missingSize: z.int(),
  checkAllLink: z.string().optional(),
  check_all_link: z.string().optional(),
  browse_hint: z.string().optional(),
  media: z.boolean().optional(),
  retryAfterMs: z.number().optional(),
})
interface Progress {
  page: number
  cursor?: Row
  searchId?: string
  sp?: string
  fromAlbum?: boolean
  categories?: unknown[]
  total?: number
  retrieved: number
  matched: number
  missingSize: number
  nextTime: number
  more: boolean
  pending: FileRow[]
  notice?: Notice
}
interface Snapshot extends Progress {
  salt: string
  expires: number
  cursors: string[]
}
export function advance(
  state: Progress,
  body: Row,
  isSearch: boolean,
  cursors: Set<string>,
  requireLast: boolean,
) {
  if (isSearch) {
    if (typeof body.has_more !== 'boolean' || !Array.isArray(body.file_list))
      throw new AppError('upstream', 'Search returned invalid results or a missing page indicator.')
    state.more = body.has_more
    if (state.page === 1 && state.more) {
      if (!nonempty(body.search_id))
        throw new AppError('upstream', 'Quark omitted the search ID for the next page.')
      state.searchId = body.search_id
    } else if (state.page > 1 && body.search_id !== undefined && body.search_id !== state.searchId)
      throw new AppError('upstream', 'The search ID changed during pagination.')
    if (typeof body.total === 'number' && Number.isFinite(body.total)) state.total = body.total
    if (!state.sp && nonempty(body.sp)) state.sp = body.sp
    if (typeof body.from_album === 'boolean') state.fromAlbum = body.from_album
    if (Array.isArray(body.include_category)) state.categories = body.include_category
  } else {
    if ((requireLast || body.last_page !== undefined) && typeof body.last_page !== 'boolean')
      throw new AppError('upstream', 'Quark omitted the last-page indicator for this folder.')
    state.more = body.last_page === false
    if (state.more) {
      const next = body.next_query_cursor
      if (!object(next) || typeof next.version !== 'string' || typeof next.token !== 'string')
        throw new AppError('upstream', 'Quark returned an invalid folder cursor.')
      const key = `${next.version}\0${next.token}`
      if (cursors.has(key)) throw new AppError('upstream', 'Quark repeated a folder cursor.')
      cursors.add(key)
      state.cursor = next
    }
  }
  state.page++
  const rows = body.file_list ?? []
  if (!Array.isArray(rows) || !rows.every(object))
    throw new AppError('upstream', 'Quark returned an invalid file list.')
  return rows as Row[]
}
function initial(): Snapshot {
  return {
    salt: crypto.randomUUID(),
    expires: Date.now() + 86400000,
    cursors: [],
    page: 1,
    retrieved: 0,
    matched: 0,
    missingSize: 0,
    nextTime: 0,
    more: true,
    pending: [],
  }
}
export function paginate(ctx: OpContext, input: Input) {
  return 'keyword' in input
    ? fileRequest(
        'Could not complete the search.',
        'Check the search terms and filters and restart the search.',
        () => collect(ctx, input),
      )
    : fileRequest(
        'Could not list the folder.',
        'Check the folder ID and restart the listing.',
        () => collect(ctx, input),
      )
}
async function collect(ctx: OpContext, input: Input) {
  const all = input.all === true || input.all === 'true'
  const query = 'keyword' in input ? input : undefined
  const quiet = !query || query.quiet === true || query.quiet === 'true'
  const min = Number(query?.minBytes ?? 0),
    max = Number(query?.maxBytes ?? Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max)
    throw new AppError('invalid_input')
  const account = await ctx.quark.accountKey()
  const api = filesApi(ctx.quark, account)
  const binding = await sha256(
    canonical([
      owner(ctx.principal),
      account,
      { ...input, all, cursor: undefined, quiet: undefined },
    ]),
  )
  const state = input.cursor
    ? await readSnapshot<Snapshot>(ctx.env, binding, input.cursor)
    : initial()
  const startPage = state.page
  // Cursors created by older versions can contain a preformatted string.
  if (quiet || typeof state.notice === 'string') delete state.notice
  const seen = new Map<string, number>(),
    cursors = new Set(state.cursors)
  const files: FileRow[] = []
  const deadline = ctx.now() + 4000
  let used = 0
  let fetched = false
  while (true) {
    while (state.pending.length && files.length < 100) {
      const length = new TextEncoder().encode(JSON.stringify(state.pending[0])).length
      if (length > 56000) throw new AppError('too_large')
      if (used + length > 56000) break
      used += length
      files.push(state.pending.shift() as FileRow)
    }
    if (
      state.pending.length ||
      files.length === 100 ||
      !state.more ||
      (!all && (fetched || files.length)) ||
      ctx.now() >= deadline ||
      state.nextTime >= deadline
    )
      break
    if (state.nextTime > ctx.now())
      await new Promise((resolve) => setTimeout(resolve, state.nextTime - ctx.now()))
    ctx.signal.throwIfAborted()
    const reply =
      'keyword' in input
        ? await api.search(
            input.keyword,
            Number(input.size),
            input.searchType,
            state.page,
            input.parentFid,
            state.searchId,
          )
        : await api.list(input.parentFid || '0', Number(input.pageSize), state.cursor)
    fetched = true
    if (!quiet && (reply.body.member_hint !== undefined || reply.body.metadata?.skill_vip_url))
      state.notice = safeNotice(reply.body)
    let rows: Row[]
    try {
      rows = advance(state, requireData(reply), !!query, cursors, all || !!input.cursor)
    } catch (error) {
      if (error instanceof AppError) error.options.notice = state.notice
      throw error
    }
    const gap = reply.body.metadata?.tq_gap
    state.nextTime =
      ctx.now() + (typeof gap === 'number' && Number.isFinite(gap) && gap > 0 ? gap : 0)
    const digests = await Promise.all(
      rows.map((row) =>
        typeof row.fid === 'string' ? sha256(JSON.stringify([state.salt, row.fid])) : undefined,
      ),
    )
    // Keep identities in an indexed set instead of rewriting the entire
    // traversal on every page. The random salt lives in the encrypted cursor.
    const previous = new Set<string>()
    if (input.cursor && digests.length) {
      const found = await ctx.db
        .prepare(
          'SELECT digest FROM file_seen WHERE digest IN (SELECT value FROM json_each(?)) AND first_page < ?',
        )
        .bind(JSON.stringify(digests), startPage)
        .all<{ digest: string }>()
      for (const row of found.results) previous.add(row.digest)
    }
    for (const [index, row] of rows.entries()) {
      const key = digests[index]
      if (key) {
        if (seen.has(key) || previous.has(key)) continue
        seen.set(key, state.page - 1)
      }
      state.retrieved++
      if (query && (query.minBytes !== undefined || query.maxBytes !== undefined)) {
        if (typeof row.size !== 'number' || !Number.isFinite(row.size)) {
          state.missingSize++
          continue
        }
        if (row.size < min || row.size > max) continue
      }
      state.matched++
      state.pending.push(project(row, query ? state : undefined))
    }
  }
  const hasMore = state.more || !!state.pending.length
  const nextCursor = hasMore
    ? await saveSnapshot(ctx.env, binding, { ...state, cursors: [...cursors] }, state.expires, seen)
    : undefined
  const cats = state.categories ?? []
  const checkAllLink =
    query && state.retrieved > 5
      ? `${base}search-result?sp=${encodeURIComponent(state.sp ?? '')}`
      : undefined
  return {
    data: {
      files,
      hasMore,
      total: state.total ?? state.retrieved,
      retrieved: state.retrieved,
      matched: state.matched,
      missingSize: state.missingSize,
      retryAfterMs: hasMore && state.nextTime > ctx.now() ? state.nextTime - ctx.now() : undefined,
      checkAllLink,
      check_all_link: checkAllLink,
      browse_hint: checkAllLink
        ? 'If sign-in does not persist, copy the link into the Quark app. 若无法保持登录状态，请复制链接到夸克 App 打开。'
        : undefined,
      media: query
        ? cats.length > 0 &&
          cats.every(
            (c) => c === 'image' || (!!state.fromAlbum && (c === 'video' || c === 'yingshi')),
          )
        : undefined,
    },
    nextCursor,
    notice: hasMore ? undefined : state.notice,
  }
}
