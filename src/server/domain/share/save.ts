import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { seal, canonical, sha256 } from '../../crypto'
import { claim, pinned, snapshotFor } from './revision'
import { shareApi, type Api, type Save, type Item } from '../../quark/share'
import type { OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import { resolve, issue, type Handle } from './handles'
import { nonempty, optionalRead, required, source, resolvePath } from './pages'
import { clean, shareData, view } from './results'

export const saveInput = z
  .strictObject({
    ...source,
    saveAll: z.boolean().optional(),
    fids: z
      .array(nonempty.regex(/^[^,]+$/))
      .min(1)
      .optional(),
    toPdirFid: nonempty.optional(),
    toPdirPath: nonempty.optional(),
  })
  .refine((x) => (x.fids ? !x.saveAll : x.saveAll !== false))
type Input = z.infer<typeof saveInput>

interface Plan {
  body: Save
  passcode?: string
  title?: string
  count?: number
  fileCount?: number
  savePath?: string
  lookedUp: boolean
}
const plans = new WeakMap<Input, Plan>()
export async function saveBinding(ctx: OpContext, input: Input) {
  const key = pinned(ctx)
  const src = await resolve(ctx, key, input)
  const api = shareApi(ctx.quark, key)
  let fid = input.toPdirFid
  if (src.selectedUpdates) {
    if (!input.fids || fid || input.toPdirPath) throw new AppError('invalid_input')
    try {
      fid = shareData(await api.dir(src.id)).pdir_fid?.trim() || undefined
    } catch (e) {
      optionalRead(e)
    }
  }
  const reply = await api.detail(src.id, src.passcode, 200, true)
  const root = shareData(reply, [src.passcode ?? ''])
  const stoken = required(root.token_info?.stoken, 'share token / 分享凭据')
  const list = root.detail_info
  const rows = Array.isArray(list?.list) ? list.list : []
  const reported = list?.total ?? reply.body.metadata?._total
  const ids = new Set(
    rows.map((row) => (typeof row?.fid === 'string' ? row.fid.trim() : '')).filter(Boolean),
  )
  const complete =
    rows.length > 0 &&
    ids.size === rows.length &&
    reported === rows.length &&
    (reply.body.metadata?._total === undefined || reply.body.metadata._total === reported)
  const count = input.fids?.length ?? (complete ? rows.length : undefined)
  const digest = await sha256(
    canonical(
      input.fids ?? {
        reported,
        metadataTotal: reply.body.metadata?._total,
        fileCount: list?.share?.file_num,
        rows: rows.map((i) => [i?.fid, i?.file_name, i?.file_type, i?.size, i?.updated_at]),
      },
    ),
  )
  const title =
    clean(root.token_info?.title || list?.share?.title, [src.passcode ?? '', stoken]) || src.id
  const selection = input.fids
    ? {
        fid_list: input.fids,
        ...(await selected(
          api,
          src,
          stoken,
          list?.list ?? [],
          list?.total ?? list?.share?.file_num,
          input.fids,
        )),
      }
    : { save_all: true as const }
  const body = {
    pwd_id: src.id,
    stoken,
    ...(fid ? { to_pdir_fid: fid } : {}),
    ...(input.toPdirPath ? { to_pdir_path: input.toPdirPath } : {}),
    ...selection,
  }
  const savePath = fid ? await resolvePath(api, fid, input.toPdirPath) : input.toPdirPath
  const plan = {
    body,
    passcode: src.passcode,
    title,
    count,
    fileCount: list?.share?.file_num ?? root.detail_info?.share?.file_num,
    savePath,
    lookedUp: !!fid || !!src.selectedUpdates,
  }
  plans.set(input, plan)
  return { id: src.id, selection: digest, count, destination: fid, path: savePath, title }
}

function planFor(input: Input) {
  const plan = plans.get(input)
  if (!plan) throw new AppError('confirmation_required')
  return plan
}
export async function preview(_ctx: OpContext, input: Input) {
  if (input.fids) return null
  const { count, title, body, savePath, fileCount } = planFor(input)
  const info = Number.isSafeInteger(fileCount)
    ? `\nFile count reported by Quark (for reference) · 夸克报告的文件数（仅供参考） ${fileCount}`
    : ''
  if (count === undefined)
    return `Listing incomplete. Save everything in “${title}”, including unseen items? 列表不完整，确认转存全部内容（含未列出项）？\n${savePath ?? body.to_pdir_fid ?? 'Location chosen by Quark 由夸克选择位置'}${info}`
  return `Save all ${count} items in “${title}”? 确认转存全部 ${count} 项？\n${savePath ?? body.to_pdir_fid ?? 'Location chosen by Quark 由夸克选择位置'}${info}`
}
async function selected(
  api: Api,
  src: Handle,
  stoken: string,
  first: Item[],
  total: number | undefined,
  fids: string[],
) {
  const map = new Map(src.matches)
  const seen = new Set<string>()
  let rows = first
  let page = 1
  while (rows.length) {
    const before = seen.size
    for (const i of rows) {
      if (!i.fid) continue
      seen.add(i.fid)
      if (i.share_fid_token?.trim()) map.set(i.fid, i.share_fid_token)
    }
    if (
      fids.every((fid) => map.has(fid)) ||
      seen.size === before ||
      (total !== undefined ? seen.size >= total : rows.length < 200)
    )
      break
    const more = shareData(await api.page(src.id, stoken, '0', ++page, 200), [
      stoken,
      src.passcode ?? '',
    ])
    rows = more.list ?? []
    total = more.total ?? total
  }
  return fids.every((fid) => map.has(fid))
    ? { fid_token_list: fids.map((fid) => required(map.get(fid))) }
    : {}
}

export interface State {
  accountKey: string
  pwdId: string
  payload?: string
  submitted?: string
  taskId?: string
  deadline?: number
  renewPoll?: boolean
  failures: number
  destinationOmitted: boolean
  savePath?: string
  mode?: 'inc'
  destinationLookedUp?: boolean
  destination?: string
  done?: boolean
}
async function enqueue(ctx: OpContext, plan: Plan, revision?: number) {
  const key = pinned(ctx)
  const { body, passcode, lookedUp, savePath } = plan
  const payload = await seal(
    ctx.env.BETTER_AUTH_SECRET,
    'share-submit',
    JSON.stringify([owner(ctx.principal), key, body.pwd_id]),
    JSON.stringify({ body, passcode }),
  )
  const destinationOmitted = !body.to_pdir_fid && !body.to_pdir_path
  const jobId = crypto.randomUUID()
  if (revision !== undefined) await claim(ctx, body.pwd_id, revision, jobId)
  const job = await ctx.jobs.start(
    'share.save',
    {
      accountKey: key,
      pwdId: body.pwd_id,
      payload,
      failures: 0,
      destinationOmitted,
      savePath,
      mode: body.mode,
      destination: body.to_pdir_fid,
      destinationLookedUp: lookedUp,
    } satisfies State,
    jobId,
  )
  return {
    data: {
      ...view(job),
      mode: body.mode,
      destinationOmitted,
      destinationLookedUp: lookedUp,
      savePath,
    },
  }
}
export async function save(ctx: OpContext, input: Input) {
  return enqueue(ctx, planFor(input))
}
export async function incremental(ctx: OpContext, input: { url: string }) {
  const { id, token, revision, destination, savePath, updates } = snapshotFor(input)
  if (updates && !updates.items.length)
    return {
      data: {
        outcome: updates.outcome ?? ('unchanged' as const),
        code: updates.code,
        message: updates.message,
      },
      notice: updates.notice,
    }
  // Once saved, the live updates list may be empty. Keep the reviewed rows
  // readable through the read-only operation, without repeating the mutation.
  const pages = []
  let page: NonNullable<typeof updates>['items'][number][] = []
  let size = 0
  for (const item of updates?.items ?? []) {
    const bytes = new TextEncoder().encode(JSON.stringify(item)).length
    if (bytes > 45000) throw new AppError('too_large')
    if (page.length >= 100 || size + bytes > 45000) {
      pages.push(page)
      page = []
      size = 0
    }
    page.push(item)
    size += bytes
  }
  if (page.length) pages.push(page)
  let nextCursor: string | undefined
  if (updates) {
    const { notice: _, ...snapshot } = updates
    for (let i = pages.length - 1; i > 0; i--) {
      const data = {
        ...snapshot,
        items: pages[i],
        current_page: i + 1,
        file_count: pages[i].length,
        more: !!nextCursor,
        savePath,
        destinationLookedUp: true,
      }
      nextCursor = (
        await issue(ctx, pinned(ctx), { id }, [], undefined, true, { data, nextCursor })
      ).handle
    }
  }
  const result = await enqueue(
    ctx,
    {
      body: {
        pwd_id: id,
        stoken: token,
        to_pdir_fid: required(destination),
        save_all: true,
        mode: 'inc',
      },
      savePath,
      lookedUp: true,
    },
    revision,
  )
  return {
    data: {
      ...result.data,
      changedRows: pages[0],
      total: updates?.total,
      updateQuestion: updates?.updateQuestion,
      message: updates?.message,
    },
    nextCursor,
  }
}
