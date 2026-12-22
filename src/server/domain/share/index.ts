import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { safeNotice } from '../../quark/envelope'
import { shareApi } from '../../quark/share'
import { defineOperation } from '../../registry/operation'
import { parseShare, publicLink, link, issue } from './handles'
import {
  browse,
  nonempty,
  pageInput,
  pageSchema,
  positive,
  shanghai,
  updateFiles,
  updateSchema,
  required,
} from './pages'
import { cliOptions, readResult, clean, shareData, view, jobFields } from './results'
import { saveInput, preview, save, incremental, saveBinding } from './save'
import { updateBinding, repeatPreview } from './revision'
import type { Result } from './jobs'

const expiry = ['permanent', '1d', '7d', '30d', '60d', '100d', '180d'] as const
const read = { scope: 'share', effect: 'read', idempotent: true, skillOptions: cliOptions } as const
const write = {
  scope: 'share',
  effect: 'write',
  idempotent: false,
  skillOptions: cliOptions,
} as const
const optional = z.string().optional()
const count = z.number().optional()
const special = z.object({
  outcome: z.enum(['unchanged', 'no_history']),
  code: count,
  message: optional,
})
const started = z.object({
  jobId: z.string(),
  ...jobFields,
  mode: z.literal('inc').optional(),
  destinationLookedUp: z.boolean(),
  changedRows: updateSchema.shape.items.optional(),
  total: count,
  message: optional,
  updateQuestion: optional,
  destinationOmitted: z.boolean(),
  savePath: optional,
})
const url = z.strictObject({ url: nonempty })
const numberInput = z
  .union([positive, z.string().regex(/^[1-9]\d*$/)])
  .pipe(z.coerce.number<string | number>().int().positive())
const item = z.object({
  source: z.string(),
  fid: optional,
  filename: optional,
  file_name: optional,
  fail_code: count,
  fail_msg: optional,
  status: count,
  code: count,
  message: optional,
})
const resultSchema = z.object({
  jobId: z.string(),
  ...jobFields,
  mode: z.literal('inc').optional(),
  destinationLookedUp: z.boolean().optional(),
  taskId: optional,
  pwdId: optional,
  destinationOmitted: z.boolean().optional(),
  savePath: optional,
  outcome: z.enum(['completed', 'failed', 'paused', 'unknown']).optional(),
  code: count,
  message: optional,
  task_type: count,
  taskStatus: count,
  stage: z.enum(['submission', 'polling', 'timeout', 'failed', 'paused']).optional(),
  save_as: z.object({ to_pdir_fid: optional, to_pdir_name: optional }).optional(),
  success_count: count,
  fail_count: count,
  items: z.array(item).optional(),
})

export const operations = [
  defineOperation({
    ...write,
    id: 'share.create',
    summary: 'Create a share link',
    description:
      'Create a public or passcode link after checking the files and expiry with the user. Quark generates the passcode.',
    zh: {
      summary: '创建分享链接',
      description: '请先确认文件和有效期，再创建公开或加密链接。提取码由夸克生成。',
    },
    input: z.strictObject({
      fids: z.preprocess(
        (value) => value ?? [],
        z.array(nonempty).min(1, 'Select files to share. 请选择要分享的文件。'),
      ),
      title: nonempty.optional(),
      access: z.union([z.enum(['public', 'passcode']), positive]).optional(),
      expiry: z.union([z.enum(expiry), z.number()]).optional(),
    }),
    output: z.object({ url: z.string(), passcode: optional }),
    rest: { method: 'POST', path: '/shares' },
    mcp: { tool: 'quark_share_write', action: 'create' },
    skill: ['share.create'],
    skillOptions: {
      ...cliOptions,
      '[fids...]': 'fids',
      '--url-type': 'access',
      '--expired-type': 'expiry',
    },
    async run(ctx, { fids, title, access, expiry: period }) {
      const reply = await shareApi(ctx.quark, await ctx.quark.accountKey()).create({
        fid_list: fids,
        ...(title ? { title } : {}),
        ...(access
          ? {
              url_type: typeof access === 'number' ? access : access === 'public' ? 1 : 2,
            }
          : {}),
        ...(period
          ? {
              expired_type: typeof period === 'number' ? period : expiry.indexOf(period) + 1,
            }
          : {}),
      })
      const data = shareData(reply, [reply.body.data?.passcode ?? ''])
      if (!data.share_url)
        throw new AppError('upstream', 'Quark returned no share link. 夸克未返回分享链接。', {
          recovery: 'Check created links in Quark before sharing again. 请先检查已创建的分享。',
        })
      const src = parseShare(data.share_url, data.passcode)
      return {
        data: { url: link(src.id), passcode: clean(src.passcode) },
        notice: safeNotice(reply.body, [src.passcode ?? '']),
      }
    },
  }),
  defineOperation({
    ...read,
    id: 'share.detail',
    summary: 'Open a share',
    description:
      'Open a Quark link or ID in url, or reuse the returned handle. Set pdirFid for a child and page for more items.',
    zh: {
      summary: '浏览分享',
      description:
        '输入夸克链接或分享编号，或使用之前返回的 handle。设置 pdirFid 浏览子目录，设置 page 翻页。',
    },
    input: z.strictObject({ ...pageInput, pdirFid: nonempty.optional() }),
    output: pageSchema,
    rest: { method: 'POST', path: '/shares/detail' },
    mcp: { tool: 'quark_share_read', action: 'detail' },
    skill: ['share.detail'],
    skillOptions: { ...cliOptions, '--pdir-fid': 'pdirFid' },
    run: browse,
  }),
  defineOperation({
    ...read,
    id: 'share.search',
    summary: 'Search a share',
    description:
      'Find files by keyword in a share using url or handle. Use the next page number to continue.',
    zh: {
      summary: '搜索分享',
      description: '使用链接或 handle 按关键词搜索分享内容，按页查看结果。',
    },
    input: z.strictObject({
      ...pageInput,
      keyword: z.preprocess(
        (value) => value ?? '',
        z.string().regex(/\S/, 'Enter a search term for this share. 请输入分享内搜索关键词。'),
      ),
    }),
    output: pageSchema,
    rest: { method: 'POST', path: '/shares/search' },
    mcp: { tool: 'quark_share_read', action: 'search' },
    skill: ['share.search'],
    run: browse,
  }),
  defineOperation({
    ...read,
    id: 'share.updates',
    summary: 'List updated shares',
    description: 'List one page of updates to saved shares. Dates use Shanghai time.',
    zh: { summary: '查看分享更新', description: '按页查看已转存分享的更新，日期使用北京时间。' },
    input: z.strictObject({
      page: numberInput.default(1),
      size: numberInput.refine((v) => Number(v) <= 50).default(50),
    }),
    output: z.object({
      items: z.array(
        z.object({
          url: z.string(),
          pwd_id: z.string(),
          share_url: z.string(),
          passcode: optional,
          title: optional,
          updated_at: optional,
          handle: z.string(),
          expiresAt: z.number(),
        }),
      ),
      total: z.number(),
      hasNextPage: z.boolean(),
      current_page: z.number(),
      message: z.string(),
    }),
    rest: { method: 'GET', path: '/shares/updates' },
    mcp: { tool: 'quark_share_read', action: 'updates' },
    skill: ['share.update_list'],
    async run(ctx, input) {
      const key = await ctx.quark.accountKey()
      const page = Number(input.page),
        size = Number(input.size)
      const reply = await shareApi(ctx.quark, key).updates(page, size)
      const data = shareData({
        ...reply,
        body: {
          ...reply.body,
          agent_msg: reply.body.error_info || reply.body.agent_msg,
        },
      })
      const rows = (data.share_list ?? [])
        .filter((i) => i.pwd_id?.trim() && i.share_url?.trim())
        .slice(0, size)
      const items = []
      for (const row of rows) {
        if (!row.share_url) continue
        const src = parseShare(row.share_url, row.passcode || undefined)
        const url = publicLink(row.share_url, src.id)
        if (src.id !== row.pwd_id) continue
        items.push({
          url,
          share_url: url,
          passcode: clean(src.passcode),
          pwd_id: src.id,
          title: clean(row.title, [src.passcode ?? '']),
          updated_at:
            row.updated_at === undefined ? undefined : shanghai(row.updated_at, ctx.now()),
          ...(await issue(ctx, key, src, [])),
        })
      }
      const total = Math.max(0, Math.trunc(Number(data.total ?? items.length)) || 0)
      const hasNextPage = page * size < total
      return {
        data: {
          items,
          total,
          hasNextPage,
          current_page: page,
          message: total
            ? 'Save all updates or choose specific links? 全部存入还是选择指定链接？'
            : 'No updates. 暂无更新。',
        },
        notice: safeNotice(
          reply.body,
          items.map((i) => i.passcode ?? ''),
        ),
        nextCursor: hasNextPage ? String(page + 1) : undefined,
      }
    },
  }),
  defineOperation({
    ...read,
    id: 'share.update_files',
    summary: 'Check new files',
    description:
      'Check one live page of up to five changes. For a saved update snapshot, pass the cursor from save_update with the same url.',
    zh: {
      summary: '查看新增文件',
      description:
        '每页最多显示五项实时更新。查看已转存的更新快照时，请使用原链接和 save_update 返回的游标。',
    },
    input: url.extend({ page: positive.default(1), cursor: nonempty.optional() }),
    output: updateSchema,
    rest: { method: 'POST', path: '/shares/update-files' },
    mcp: { tool: 'quark_share_read', action: 'update_files' },
    skill: ['share.update_files'],
    run: updateFiles,
  }),
  defineOperation({
    ...read,
    id: 'share.saved_dir',
    summary: 'Find a saved folder',
    description: 'Check where this share was previously saved.',
    zh: {
      summary: '查看转存位置',
      description: '查询上次转存该分享的文件夹。',
    },
    input: z.strictObject({
      url: z.preprocess(
        (value) => value ?? '',
        z
          .string()
          .regex(
            /\S/,
            'Provide a share link to find the saved folder. 请输入分享链接以查询转存目录。',
          ),
      ),
    }),
    output: z.object({
      pdir_fid: nonempty,
      pdir_name: optional,
      old_pdir_name: optional,
      strategy: z.union([z.number(), z.string()]).optional(),
    }),
    rest: { method: 'POST', path: '/shares/saved-dir' },
    mcp: { tool: 'quark_share_read', action: 'saved_dir' },
    skill: ['share.saved_dir'],
    async run(ctx, input) {
      const src = parseShare(input.url)
      const api = shareApi(ctx.quark, await ctx.quark.accountKey())
      const reply = await api.dir(src.id).catch((error) => {
        if (error instanceof AppError && error.code !== 'upstream') throw error
        throw new AppError('upstream', 'Saved folder lookup interrupted. 转存目录查询中断。', {
          ...(error instanceof AppError && error.options),
          recovery: 'Retry the saved folder lookup. 请重新查询转存目录。',
        })
      })
      const secrets = [src.passcode ?? '']
      if (
        reply.body.status === 0 &&
        !reply.body.errno &&
        (typeof reply.body.data?.pdir_fid !== 'string' || !reply.body.data.pdir_fid.trim())
      )
        throw new AppError(
          'upstream',
          'Quark returned no saved folder ID. 夸克未返回转存目录编号。',
          {
            notice: safeNotice(reply.body, secrets),
            recovery: 'Check where this share was saved in Quark. 请在夸克核实上次转存位置。',
          },
        )
      const { pdir_fid, pdir_name, old_pdir_name, strategy } = shareData(reply, secrets)
      return {
        data: {
          pdir_fid: required(pdir_fid),
          pdir_name: clean(pdir_name, secrets),
          old_pdir_name: clean(old_pdir_name, secrets),
          strategy,
        },
        notice: safeNotice(reply.body, secrets),
      }
    },
  }),
  defineOperation({
    ...write,
    id: 'share.save',
    summary: 'Save shared files',
    description:
      'Use url or handle with selected fids. Without fids this saves everything. Show the preview and wait for approval. Omit unspecified destinations. Check result by jobId.',
    zh: {
      summary: '转存分享',
      description:
        '使用链接或 handle 和所选文件编号。未指定文件时将全部转存，请展示预览并等待确认。未指定保存位置时请留空。用任务编号查询结果。',
    },
    input: saveInput,
    output: started,
    rest: { method: 'POST', path: '/shares/save' },
    mcp: { tool: 'quark_share_write', action: 'save' },
    skill: ['share.save'],
    skillOptions: {
      ...cliOptions,
      '--fid-list': 'fids',
      '--save-all': 'saveAll',
      '--to-pdir-path': 'toPdirPath',
      '--to-pdir-fid': 'toPdirFid',
    },
    confirm: 'conditional',
    binding: saveBinding,
    preview,
    run: save,
  }),
  defineOperation({
    ...write,
    id: 'share.save_update',
    commit: 'accepted',
    summary: 'Save new files',
    description:
      'Save all updates to the previous folder. On repeat show the preview and wait for approval. Read further reviewed rows with update_files and nextCursor. Never resubmit an uncertain save.',
    zh: {
      summary: '转存更新',
      description:
        '将全部更新转存至原文件夹。重复操作前请展示预览并等待确认。结果未知时请勿重新提交。',
    },
    input: url,
    output: z.union([started, special]),
    rest: { method: 'POST', path: '/shares/save-update' },
    mcp: { tool: 'quark_share_write', action: 'save_update' },
    skill: ['share.save_updates'],
    confirm: 'conditional',
    binding: updateBinding,
    preview: repeatPreview,
    run: incremental,
  }),
  defineOperation({
    ...read,
    id: 'share.result',
    summary: 'Check a save',
    description:
      'Check the saved location, partial results and final notice. Unknown means check the drive before any further action.',
    zh: {
      summary: '查询转存结果',
      description: '查看保存位置、部分结果和最终提示。结果未知时，请先检查网盘。',
    },
    input: z.strictObject({ jobId: nonempty, cursor: z.string().regex(/^\d+$/).optional() }),
    output: resultSchema,
    rest: { method: 'GET', path: '/shares/save/{jobId}' },
    mcp: { tool: 'quark_share_read', action: 'result' },
    skill: [],
    async run(ctx, { jobId, cursor }) {
      const { job, result } = await readResult<Result>(ctx, jobId, 'share.save')
      if (!result) return { data: { ...view(job), message: job.summary ?? undefined } }
      const { task, notice, ...fields } = result
      const offset = Number(cursor ?? 0)
      const rows = [
        'results',
        'partial_results',
        'success_list',
        'fail_list',
        'failed_list',
        'success_fids',
        'failed_fids',
      ].flatMap((source) => {
        const list = task?.[source]
        return Array.isArray(list) ? list.map((row) => ({ source, row })) : []
      })
      const items = []
      let bytes = 0
      for (const { source, row } of rows.slice(offset, offset + 50)) {
        const data = item.parse({ ...(typeof row === 'string' ? { fid: row } : row), source })
        bytes += new TextEncoder().encode(JSON.stringify(data)).length
        if (bytes > 48000) {
          if (!items.length) throw new AppError('too_large')
          break
        }
        items.push(data)
      }
      const nextCursor =
        offset + items.length < rows.length ? String(offset + items.length) : undefined
      return {
        data: resultSchema.parse({
          ...view(job),
          ...fields,
          task_type: task?.task_type,
          taskStatus: task?.status,
          save_as: task?.save_as,
          success_count: task?.success_count,
          fail_count: task?.fail_count,
          items,
        }),
        nextCursor,
        notice: !nextCursor ? notice : undefined,
      }
    },
  }),
]
