import { z } from 'zod'
import { AppError, asAppError } from '../../../shared/errors'
import { filesApi } from '../../quark/files'
import { defineOperation } from '../../registry/operation'
import { list, page, paginate, search } from './pages'
import { readText } from './read-text'
import { file, nonempty, project, strictPath } from './rows'
export const cliOptions = Object.fromEntries(
  ['--verbose', '--session-input', '--raw-query', '--session-id', '--skill-updated'].map((key) => [
    key,
    { omitted: 'Local CLI display or tracing only' },
  ]),
)
const read = { scope: 'drive.read', effect: 'read', idempotent: true } as const
const write = { scope: 'drive.write', effect: 'write', idempotent: false } as const
const fid = z.string().min(1)
const fids = z.array(fid).min(1).max(100)
function parseFids(value: string | string[]) {
  if (Array.isArray(value)) return value
  try {
    return fids.parse(JSON.parse(value))
  } catch {
    throw new AppError('invalid_input')
  }
}
async function limited<T>(inputs: string[], fn: (item: string) => Promise<T>) {
  const results: T[] = []
  let index = 0
  await Promise.all(
    Array.from({ length: Math.min(inputs.length, 4) }, async () => {
      while (index < inputs.length) {
        const i = index++
        results[i] = await fn(inputs[i])
      }
    }),
  )
  return results
}
export const operations = [
  readText,
  defineOperation({
    ...read,
    id: 'files.list',
    summary: 'List a folder',
    description:
      'List direct children. Repeat with the same options and nextCursor as cursor until absent, even after empty pages. all collects pages by exact FID.',
    zh: {
      summary: '浏览文件夹',
      description:
        '列出直接子项。即使结果为空，也请使用相同选项和下一页游标继续，直到没有游标。开启 all 时按完整标识跨页去重。',
    },
    input: list,
    output: page,
    rest: { method: 'GET', path: '/files' },
    mcp: { tool: 'quark_browse', action: 'list' },
    skill: ['files.list'],
    skillOptions: {
      ...cliOptions,
      '--parent-fid': 'parentFid',
      '--page-size': 'pageSize',
      '--task-dir': { omitted: 'Python stores local artifacts' },
    },
    run: paginate,
  }),
  defineOperation({
    ...read,
    id: 'files.search',
    summary: 'Search files',
    description:
      'Keep the original query. Search collects exact FIDs across pages and filters sizes inclusively per page. Follow nextCursor even on empty pages. Use quiet=true for intermediate searches.',
    zh: {
      summary: '搜索文件',
      description:
        '保留原始查询，跨页按完整标识去重，逐页按大小筛选（含边界）。空页也请继续翻页。中间搜索请开启 quiet。',
    },
    input: search,
    output: page,
    rest: { method: 'GET', path: '/files/search' },
    mcp: { tool: 'quark_browse', action: 'search' },
    skill: ['files.search'],
    skillOptions: {
      ...cliOptions,
      '--parent-fid': 'parentFid',
      '--search-type': 'searchType',
      '--stdout-only': 'quiet',
    },
    run: paginate,
  }),
  defineOperation({
    ...read,
    id: 'files.metadata',
    summary: 'Get file details',
    description:
      'Supply a full fid or a list. REST uses one fid in the path and an optional JSON array of additional fids. Paths include the item itself.',
    zh: {
      summary: '查看文件信息',
      description:
        '提供完整文件标识或列表。REST 路径填写首项，其余标识以 JSON 数组传入 fids。路径包含文件本身。',
    },
    input: z.strictObject({ fid: z.union([fid, fids]), fids: z.union([fid, fids]).optional() }),
    output: z.object({ files: z.array(file.extend({ absolutePath: z.string() })) }),
    rest: { method: 'GET', path: '/files/{fid}' },
    mcp: { tool: 'quark_browse', action: 'metadata' },
    skill: [],
    async run(ctx, input) {
      const ids = [...[input.fid].flat(), ...(input.fids ? parseFids(input.fids) : [])]
      if (ids.length > 100) throw new AppError('invalid_input')
      const api = filesApi(ctx.quark, await ctx.quark.accountKey())
      return {
        data: {
          files: await limited(ids, async (id) => {
            const row = id === '0' ? { file_type: '0' } : await api.info(id)
            return { ...project(row), fid: id, absolutePath: strictPath(id, row) }
          }),
        },
      }
    },
  }),
  defineOperation({
    ...write,
    id: 'files.create_folders',
    summary: 'Create folders',
    description:
      'Create up to 100 nested paths. If parentFid is absent Quark chooses the destination. Check each result and its resolved path.',
    zh: {
      summary: '创建文件夹',
      description:
        '一次可创建最多 100 条多级路径。未指定父目录时由夸克选择位置，请逐条查看结果和路径。',
    },
    input: z.strictObject({ paths: z.array(fid).min(1).max(100), parentFid: fid.optional() }),
    output: z.object({
      placement: z.enum(['specified', 'quark']),
      results: z.array(
        z.object({
          path: z.string(),
          fid: fid.optional(),
          parentFid: fid.optional(),
          absolutePath: z.string().optional(),
          error: z.string().optional(),
          errno: z.number().optional(),
          message: z.string().optional(),
          recovery: z.string().optional(),
        }),
      ),
    }),
    rest: { method: 'POST', path: '/folders' },
    mcp: { tool: 'quark_files_change', action: 'create_folders' },
    skill: ['files.create_folder'],
    skillOptions: { ...cliOptions, '--dir-path': 'paths', '--parent-fid': 'parentFid' },
    async run(ctx, input) {
      const api = filesApi(ctx.quark, await ctx.quark.accountKey())
      const results = await limited(input.paths, async (path) => {
        let created: string | undefined
        try {
          const row = await api.create(path, input.parentFid)
          if (!nonempty(row.fid))
            throw new AppError('upstream', 'Quark did not return the new folder ID.', {
              recovery: 'Check the parent folder before creating it again.',
            })
          created = row.fid
          const info = await api.info(created)
          return {
            path,
            fid: created,
            parentFid: nonempty(info.parent_fid) ? info.parent_fid : undefined,
            absolutePath: strictPath(created, info),
          }
        } catch (e) {
          const error = asAppError(e)
          return {
            path,
            fid: created,
            error: created ? 'path_unavailable' : error.code,
            errno: error.options.upstream?.code,
            message: created
              ? (error.options.upstream?.message ?? 'Folder created but its path is unavailable.')
              : error.message,
            recovery: created
              ? 'Look up the created folder by its ID.'
              : error.body(ctx.requestId).error.recovery,
          }
        }
      })
      return {
        data: { placement: input.parentFid ? ('specified' as const) : ('quark' as const), results },
      }
    },
  }),
  defineOperation({
    ...write,
    id: 'files.move',
    commit: 'accepted',
    summary: 'Move files',
    description:
      'Move up to 100 items to an explicit folder. Check the job for accepted moves. Verify unknown outcomes before retrying.',
    zh: {
      summary: '移动文件',
      description:
        '将最多 100 项移动到指定文件夹。请先向用户展示文件和目标位置并获得同意。已受理的操作请查看任务进度。结果不明时请先核实再重试。',
    },
    input: z.strictObject({ fids, targetFid: fid }),
    output: z.object({
      status: z.enum(['completed', 'accepted', 'unknown']),
      taskId: fid.optional(),
      jobId: fid.optional(),
      targetFid: fid,
      fids,
      move_path: z.string().optional(),
    }),
    rest: { method: 'POST', path: '/files/move' },
    mcp: { tool: 'quark_files_change', action: 'move' },
    skill: ['files.move'],
    skillOptions: { ...cliOptions, 'fids...': 'fids', '--target-fid': 'targetFid' },
    async run(ctx, { fids, targetFid }) {
      const accountKey = await ctx.quark.accountKey()
      const jobId = crypto.randomUUID()
      const api = filesApi(ctx.quark, accountKey)
      const move_path =
        targetFid === '0'
          ? '/'
          : await api
              .info(targetFid)
              .then((row) => strictPath(targetFid, row))
              .catch(() => undefined)
      const row = await api.move(fids, targetFid)
      const taskId = nonempty(row.task_id) ? row.task_id : undefined
      if (!taskId || row.finish === true || row.finish === 1)
        return { data: { status: 'completed' as const, fids, move_path, targetFid, taskId } }
      const job = await ctx.jobs.start('files.move', { accountKey, taskId, attempt: 0 }, jobId)
      return {
        data: { status: 'accepted' as const, fids, move_path, targetFid, taskId, jobId: job.id },
      }
    },
  }),
]
