import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { safeNotice } from '../../quark/envelope'
import { guestKey, shareApi, type Api, type Item } from '../../quark/share'
import type { OpContext } from '../../registry/operation'
import { issue, link, publicLink, resolve, parseShare } from './handles'
import { clean, shareData } from './results'

export const nonempty = z.string().regex(/\S/)
export const source = {
  url: nonempty.optional(),
  handle: nonempty.optional(),
  passcode: nonempty.optional(),
}
export const positive = z.number().int().positive()
export const pageInput = {
  ...source,
  page: positive.default(1),
  size: positive.default(50),
}
const optional = z.string().optional()
const count = z.number().optional()
const file = z.object({
  fid: z.string(),
  filename: optional,
  file_type: z.enum(['0', '1']),
  category: z.union([z.string(), z.number()]).optional(),
  size: count,
  created_at: count,
  updated_at: count,
})
export const pageSchema = z.object({
  handle: z.string(),
  expiresAt: z.number(),
  title: optional,
  fileCount: count,
  file_count: z.number(),
  token_info: z.object({
    title: optional,
    pwd_id: optional,
    expire_time: count,
    url_type: count,
  }),
  share_info: z.object({
    title: optional,
    file_num: count,
    pwd_id: optional,
    expired_at: count,
    created_at: count,
    url_type: count,
    expired_type: count,
  }),
  total: count,
  page: z.number(),
  items: z.array(file),
})
export function required(s?: string, field = 'file ID / 文件编号') {
  if (typeof s !== 'string' || !s.trim())
    throw new AppError('upstream', `Quark omitted ${field}. 夸克未返回该字段。`, {
      recovery: 'Check the share link and access, then reopen it. 请核对分享链接和权限后重新打开。',
    })
  return s.trim()
}
export async function browse(
  ctx: OpContext,
  input: {
    url?: string
    handle?: string
    passcode?: string
    page: number
    size: number
    keyword?: string
    pdirFid?: string
  },
) {
  const key = await ctx.quark.accountKey().catch((error) => {
    if (error instanceof AppError && ['disconnected', 'not_connected'].includes(error.code))
      return guestKey
    throw error
  })
  const src = await resolve(ctx, key, input)
  const { page, size, keyword } = input
  const folder = input.pdirFid ?? src.folder ?? '0'
  const api = shareApi(ctx.quark, key)
  const first = !keyword && folder === '0' && page === 1
  const root = await api.detail(src.id, src.passcode, first ? size : 50)
  const detail = shareData(root, [src.passcode ?? ''])
  const token = first
    ? (detail.token_info?.stoken ?? '')
    : required(detail.token_info?.stoken, 'share token / 分享凭据')
  let list = detail.detail_info?.list
  let share = detail.detail_info?.share
  let total = detail.detail_info?.total ?? root.body.metadata?._total
  let envelope = root.body as import('../../quark/gateway').Envelope
  if (keyword) {
    const reply = await api.search(src.id, token, keyword, page, size)
    const data = shareData(reply, [token, src.passcode ?? ''])
    envelope = reply.body
    list = data.file_list
    total = data.total ?? envelope.metadata?._total
  } else if (!first) {
    const reply = await api.page(src.id, token, folder, page, size)
    const data = shareData(reply, [token, src.passcode ?? ''])
    envelope = reply.body
    list = data.list
    share = data.share ?? share
    total = data.total ?? envelope.metadata?._total
  }
  if (list === undefined) list = []
  if (!Array.isArray(list))
    throw new AppError('upstream', 'Invalid share listing. 分享列表格式异常。', {
      recovery: 'Reopen the share. 请重新打开分享。',
    })
  const rows = list.slice(0, size)
  const secrets = [
    token,
    src.passcode ?? '',
    share?.passcode ?? '',
    ...rows.map((i) => i.share_fid_token ?? ''),
  ]
  const items = rows.map((i) =>
    file.parse({
      fid: required(i.fid),
      filename: clean(i.file_name, secrets),
      file_type: String(i.file_type) === '0' ? '0' : '1',
      category: i.category,
      size: i.size,
      created_at: i.created_at,
      updated_at: i.updated_at,
    }),
  )
  const metadata = (value?: { title?: string; pwd_id?: string }) => ({
    ...value,
    title: clean(value?.title, secrets),
    pwd_id: clean(value?.pwd_id, secrets),
  })
  const more = typeof total === 'number' ? page * size < total : rows.length === size
  return {
    data: {
      ...(await issue(ctx, key, src, rows, folder)),
      title: clean(detail.token_info?.title ?? share?.title, secrets),
      fileCount: share?.file_num,
      file_count: items.length,
      token_info: pageSchema.shape.token_info.parse(metadata(detail.token_info)),
      share_info: pageSchema.shape.share_info.parse(metadata(share)),
      total: typeof total === 'number' ? total : undefined,
      page,
      items,
    },
    notice: safeNotice(envelope, secrets),
    nextCursor: more ? String(page + 1) : undefined,
  }
}

const types: Record<string, string> = {
  video:
    '3g2 3gp asf avi f4v flv h264 m2t m2ts m2v m3u m3u8 mj2 mk3d mkv mov mp4 mpeg mpg mts rm rmvb ts vob webm wmv',
  audio:
    'aac aacp ac3 act aea aif aifc aiff amr ape apl dts eac3 evo flac latm m2a m4a mka mp2 mp3 mpa ogg wav wma opus apus ra dsf tta au mmf voc',
  image: 'bmp gif heic jpeg jpg png webp tiff svg psd',
  document:
    'doc docx docm dot dotx dotm wps wpt rtf xls xlsx xlsm xlsb xlt xltx xltm et ett csv ppt pptx pptm pot potm potx pps ppsm ppsx dps dpt pdf txt xmind caj note goodnote tex md markdown mdown epub chm mobi azw3 pdg ebk2 ofd',
  app: 'apk exe dmg',
  zip: 'zip rar 7z gz tgz tar bz2 jar iso uue cab pak xz',
  other: 'torrent',
}
const extensions = new Map(
  Object.entries(types).flatMap(([k, v]) => v.split(' ').map((ext) => [ext, k] as const)),
)
function typeOf(row: Item) {
  if (String(row.file_type) === '0') return 'folder'
  const ext = row.file_name?.match(/\.([^.]+)$/)?.[1].toLowerCase()
  const type =
    extensions.get(ext ?? '') ??
    ['folder', 'video', 'audio', 'image', 'document', 'other', 'other', 'zip', 'app'][
      Number(row.category)
    ]
  if (type) return type
  const mime = row.format_type?.toLowerCase() ?? ''
  return (
    mime.match(/^(video|image|audio)/)?.[1] ??
    (/^text|pdf|msword|spreadsheet|presentation/.test(mime)
      ? 'document'
      : /zip|compressed|archive/.test(mime)
        ? 'zip'
        : /apk|executable/.test(mime)
          ? 'app'
          : 'other')
  )
}

export function optionalRead(error: unknown) {
  if (error instanceof AppError && error.code !== 'upstream') throw error
}
export async function updateToken(api: Api, id: string) {
  let bootstrap: Awaited<ReturnType<Api['bootstrap']>> | undefined
  try {
    bootstrap = await api.bootstrap(id)
  } catch (e) {
    optionalRead(e)
  }
  const token = bootstrap?.body.data?.token_info?.stoken
  if (typeof token === 'string' && token.trim()) return token.trim()
  const data = shareData(await api.saved(id))
  if (required(data.pwd_id, 'saved share ID / 已存分享编号') !== id)
    throw new AppError(
      'upstream',
      'Saved access belongs to a different share. 保存的凭据与分享不匹配。',
      { recovery: 'Open the original saved link. 请打开原转存链接。' },
    )
  return required(data.stoken, 'saved share token / 已存分享凭据')
}

function normal(code?: number) {
  return code === 41040
    ? ('unchanged' as const)
    : code === 41043
      ? ('no_history' as const)
      : undefined
}
const labels: Record<string, string> = {
  folder: '文件夹',
  video: '视频',
  audio: '音频',
  image: '图片',
  document: '文档',
  app: '应用',
  zip: '压缩包',
  other: '其他',
}
function numeric(value: unknown) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}
export async function changes(api: Api, id: string, token: string, page: number, url = link(id)) {
  const reply = await api.changes(id, token, page)
  const { errno, error_info, agent_msg, data } = reply.body
  const outcome = normal(errno)
  const secrets = [token, parseShare(url).passcode ?? '']
  const info = {
    outcome,
    notice: safeNotice(reply.body, secrets),
    code: errno,
    message: clean(data?.msg || agent_msg || error_info, secrets),
    share_url: publicLink(url, id),
    current_page: page,
    file_count: 0,
  }
  if (outcome)
    return {
      ...info,
      message:
        info.message ??
        (outcome === 'unchanged'
          ? '该分享链接与上次存入内容一致，没有新增内容。'
          : '这个链接你还没有存入过，所以暂时无法检查是否有更新。需要我现在帮你把这个链接里的内容存入夸克网盘吗？'),
      total: 0,
      items: [],
      more: false,
      updateQuestion: undefined,
    }
  if (errno || error_info)
    throw new AppError('upstream', undefined, {
      notice: safeNotice(reply.body, secrets),
      upstream: {
        code: errno || reply.httpStatus,
        message: info.message || 'Could not read updates. 无法获取更新。',
      },
    })
  const inc = shareData(reply, secrets).share_inc_update
  if (!inc || typeof inc !== 'object' || Array.isArray(inc))
    throw new AppError('upstream', 'Quark omitted the update details. 夸克未返回更新详情。', {
      recovery: 'Check updates again for the saved link. 请重新查询已存链接的更新。',
    })
  const list = inc.list === undefined ? [] : inc.list
  if (!Array.isArray(list))
    throw new AppError('upstream', 'Invalid updated file list. 新增文件列表格式异常。', {
      recovery: 'Check updates again. 请重新查询更新。',
    })
  const total = Math.max(0, Math.trunc(numeric(inc.total ?? list.length)))
  const items = list
    .filter((i) => i.fid?.trim() && i.file_name?.trim())
    .slice(0, 5)
    .map((i) => ({
      title: clean(required(i.file_name), [...secrets, i.share_fid_token ?? '']) ?? '',
      fid: required(i.fid),
      file_type: typeOf(i),
      file_type_zh: labels[typeOf(i)],
      size: Math.max(0, numeric(i.size)),
      updated_at: Math.trunc(numeric(i.updated_at)),
    }))
  const question = items.length
    ? `检测到该分享链接 ${info.share_url} 相较于上次存入新增了${total}个文件，以下是其中${items.length}个的名称，是否要将所有文件直接存入。`
    : '已校验，该分享链接与上次存入内容一致，没有新增内容。'
  const message = info.message || question
  return {
    ...info,
    file_count: items.length,
    items,
    total,
    more: list.length > 0 && page * 5 < total,
    message,
    updateQuestion: items.length ? message : undefined,
  }
}

export const updateSchema = z.object({
  handle: optional,
  expiresAt: count,
  outcome: z.enum(['unchanged', 'no_history']).optional(),
  code: count,
  message: optional,
  updateQuestion: optional,
  savePath: optional,
  destinationLookedUp: z.boolean(),
  share_url: z.string(),
  current_page: z.number().optional(),
  file_count: count,
  total: z.number(),
  more: z.boolean(),
  items: z.array(
    z.object({
      title: z.string(),
      fid: z.string(),
      size: count,
      file_type: z.string(),
      file_type_zh: optional,
      updated_at: count,
    }),
  ),
})
export type UpdatePage = z.infer<typeof updateSchema>
export async function updateFiles(
  ctx: OpContext,
  { url, page, cursor }: { url: string; page: number; cursor?: string },
) {
  const src = parseShare(url)
  const key = await ctx.quark.accountKey()
  if (cursor && /^\d+$/.test(cursor)) page = positive.parse(Number(cursor))
  else if (cursor) {
    const saved = await resolve(ctx, key, { handle: cursor })
    if (!saved.snapshot || saved.id !== src.id) throw new AppError('invalid_input')
    return saved.snapshot
  }
  const api = shareApi(ctx.quark, key)
  const { notice, ...result } = await changes(
    api,
    src.id,
    await updateToken(api, src.id),
    page,
    url,
  )
  const handle = result.items.length
    ? await issue(ctx, key, src, result.items, undefined, true)
    : {}
  let savePath: string | undefined
  if (result.items.length) {
    try {
      const dir = shareData(await api.dir(src.id))
      savePath = await resolvePath(api, required(dir.pdir_fid), dir.pdir_name)
    } catch (e) {
      optionalRead(e)
    }
  }
  return {
    data: {
      ...result,
      ...handle,
      savePath,
      destinationLookedUp: !!result.items.length,
    },
    notice,
    nextCursor: result.more ? String(page + 1) : undefined,
  }
}

export async function resolvePath(api: Api, fid: string, fallback?: string) {
  if (fid === '0') return '网盘根目录'
  try {
    const info = shareData(await api.info(fid))
    if (info.filename && Array.isArray(info.full_path) && info.full_path.every((i) => i.file_name))
      return ['夸克网盘', ...info.full_path.map((i) => i.file_name), info.filename].join('/')
  } catch (e) {
    optionalRead(e)
  }
  return fallback
}

export function shanghai(epoch: number | string, now: number) {
  const ms = typeof epoch === 'string' ? Date.parse(epoch) : epoch < 1e12 ? epoch * 1000 : epoch
  const local = new Date(ms + 28800000)
  if (!Number.isFinite(local.getTime())) return ''
  const date = local.toISOString()
  return date
    .slice(date.slice(0, 4) === new Date(now + 28800000).toISOString().slice(0, 4) ? 5 : 0, 16)
    .replace('T', ' ')
}
