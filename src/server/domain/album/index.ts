import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { defineOperation } from '../../registry/operation'
import { cliOptions } from '../files'
import { mode, status, storage, unknown, type Album } from './state'

const write = { scope: 'ai', effect: 'write', idempotent: false } as const
const jobId = z.preprocess(
  (value) => value ?? '',
  z.uuid('Use the jobId from album.start. 请使用相册整理返回的任务编号。'),
)
export const operations = [
  defineOperation({
    ...write,
    id: 'album.start',
    summary: 'Organise photos and videos',
    description:
      'Start one complete album request after clarifying selection and grouping. It uses quota. Never retry an uncertain request automatically.',
    zh: {
      summary: '整理照片和视频',
      description: '明确范围和分类方式后，一次提交完整要求。会消耗额度，结果未知时请勿自动重试。',
    },
    rest: { method: 'POST', path: '/album' },
    mcp: { tool: 'quark_album', action: 'start' },
    skill: ['files.album.organize'],
    skillOptions: cliOptions,
    input: z.strictObject({
      query: z.preprocess(
        (value) => value ?? '',
        z
          .string()
          .regex(
            /\S/,
            'Describe the photos or videos and grouping. 请填写照片或视频范围及分类要求。',
          ),
      ),
    }),
    output: status,
    async run(ctx, { query }) {
      const id = crypto.randomUUID(),
        accountKey = await ctx.quark.accountKey()
      const a: Album = { query, cursor: 0, data: { jobId: id, status: 'running' } }
      await storage(ctx.env, ctx.principal, id, accountKey).save(a)
      await ctx.jobs.start('album.run', { accountKey }, id)
      return { data: status.parse(a.data) }
    },
  }),
  defineOperation({
    scope: 'ai',
    effect: 'read',
    idempotent: true,
    id: 'album.status',
    summary: 'Check album progress',
    description:
      'Read progress or results. Show the exact prompt and both choices when confirmation is needed.',
    zh: {
      summary: '查看相册整理进度',
      description: '查看整理进度或结果。需要确认时，展示完整提示和两种选择。',
    },
    rest: { method: 'GET', path: '/album/{jobId}' },
    mcp: { tool: 'quark_jobs', action: 'album_status' },
    skill: [],
    input: z.strictObject({ jobId, cursor: z.string().regex(/^\d+$/).optional() }),
    output: status,
    async run(ctx, { jobId, cursor }) {
      const store = storage(ctx.env, ctx.principal, jobId, await ctx.quark.accountKey())
      const album = await store.load()
      const { data, notice, targets, sending } = album
      if (data.status === 'running') {
        const job = await ctx.jobs.get(jobId)
        if (job.status === 'unknown') unknown(album)
        else if (data.mode && !sending && job.status === 'paused') {
          data.status = 'paused'
          data.pauseReason = 'temporary'
          data.recovery =
            'Repeat the same choice to finish scheduling. 请再次提交相同的选择以继续。'
        }
      }
      let nextCursor: string | undefined
      if (targets) {
        const rows = await store.targets(targets)
        let i = Number(cursor ?? 0),
          bytes = 0
        if (i > rows.length) throw new AppError('invalid_input')
        data.target_dir_list = []
        while (i < rows.length && data.target_dir_list.length < 100) {
          bytes += new TextEncoder().encode(JSON.stringify(rows[i])).length + 1
          if (bytes > 45000) {
            if (!data.target_dir_list.length) throw new AppError('too_large')
            break
          }
          data.target_dir_list.push(rows[i++])
        }
        if (i < rows.length) nextCursor = String(i)
      }
      return { data: status.parse(data), notice, nextCursor }
    },
  }),
  defineOperation({
    ...write,
    id: 'album.confirm',
    // This operation records a local choice and wakes the existing object.
    // Only its alarm may send the chargeable request.
    commit: 'local',
    resource: 'job',
    summary: 'Confirm copy or move',
    description:
      'Wait for an explicit choice. Copy keeps originals in place. Move removes them from the old folders.',
    zh: {
      summary: '确认复制或移动',
      description: '等待用户明确选择。复制保留原件，移动后原位置不再保留。',
    },
    rest: { method: 'POST', path: '/album/{jobId}/confirm' },
    mcp: { tool: 'quark_album', action: 'confirm' },
    skill: ['files.album.copy', 'files.album.move'],
    skillOptions: { ...cliOptions, '--task-id': 'jobId' },
    input: z.strictObject({ jobId, mode }),
    output: status,
    async run(ctx, { jobId, mode }) {
      const store = storage(ctx.env, ctx.principal, jobId, await ctx.quark.accountKey())
      const a = await store.load()
      const repair = a.data.status === 'running' && a.data.mode === mode && !a.sending
      if (
        !a.data.task_id ||
        (!repair && a.data.status !== 'confirmation_required') ||
        (await ctx.jobs.get(jobId)).status !== 'paused'
      )
        throw new AppError(
          'conflict',
          'This album job is not awaiting a choice. 该任务当前无需选择整理方式。',
          {
            recovery: 'Check album.status for the current step. 请查看相册任务进度。',
          },
        )
      if (!repair) {
        a.data = { jobId, mode, task_id: a.data.task_id, status: 'running' }
        await store.save(a)
      }
      await ctx.jobs.resume(jobId)
      return { data: status.parse(a.data) }
    },
  }),
]
