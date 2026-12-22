import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { hex } from '../../crypto'
import { bindingDigest } from '../../registry/confirmations'
import { defineOperation, type OpContext } from '../../registry/operation'
import { cliOptions } from '../files'
import { readSnapshot, saveSnapshot } from '../files/storage'
import { batch, plan, previewRequest, validate, rework } from './plan'
import {
  begin,
  failure,
  type Op,
  operation,
  terminal,
  resume,
  pauseInfo,
  canResume,
  recovery,
  unknown,
} from './state'
import { type RecordData, storage } from './store'

const read = { scope: 'drive.read', effect: 'read', idempotent: true } as const
const write = { scope: 'drive.write', effect: 'write', idempotent: true } as const
const target = z.strictObject({ batchId: batch, planId: z.uuid() })
const byId = z.strictObject({ batchId: batch })
const output = operation.omit({ failureId: true, total: true, successCount: true }).extend({
  batchId: batch,
  cached: z.boolean(),
  total: z.number().optional(),
  successCount: z.number().optional(),
  targetCount: z.number().optional(),
  restoredCount: z.number().optional(),
  pendingCount: z.number(),
  failedResults: z.array(failure),
  remaining: z.number(),
  askBeforeNext: z.boolean(),
  canResume: z.boolean(),
  resumable: z.boolean(),
  pauseReason: z.enum(['reconnect', 'temporary', 'quark', 'needs_choice']).optional(),
  recovery: z.string().optional(),
})
const approval = z.object({
  confirmationId: z.string(),
  summary: z.string(),
  expiresAt: z.number(),
})
const details = z.object({
  batchId: batch,
  planId: z.string().optional(),
  action: z.enum(['submit', 'correct']).optional(),
  total: z.number(),
  executable: z.number(),
  skipped: z.number(),
  remaining: z.number(),
  askBeforeNext: z.boolean(),
  missingParents: z.number(),
  collisionCount: z.number(),
  collisions: z.array(z.array(z.number())),
  pairs: z.array(z.object({ old_name: z.string(), new_name: z.string() })),
  confirmation: approval.optional(),
})

function check(value: unknown): asserts value {
  if (!value) throw new AppError('conflict')
}
async function open(ctx: OpContext, batchId: string, allowNew = false) {
  const accountKey = ctx.accountKey ?? (await ctx.quark.accountKey())
  const store = storage(ctx.env, ctx.principal, accountKey, batchId)
  const record = await store.load(allowNew)
  return { ctx, store, batchId, accountKey, record }
}
type Session = Awaited<ReturnType<typeof open>>
// The registry passes one parsed input through binding, preview and execution.
// Keep its original revision for the conditional write, even across concurrent edits.
const selections = new WeakMap<object, Session>()
function facts(draft: RecordData['draft']) {
  if (!draft) return null
  const { planId, digest, total } = draft
  return { planId, digest, total }
}
async function bind(ctx: OpContext, input: { batchId: string }, revert = false) {
  try {
    const s = await open(ctx, input.batchId.toLowerCase())
    selections.set(input, s)
    return revert
      ? {
          plan: facts(s.record.approved),
          count: s.record.approved?.total ?? s.record.forward?.total,
          status: s.record.forward?.status,
        }
      : facts(s.record.draft)
  } catch (error) {
    if (
      error instanceof AppError &&
      ['not_found', 'not_connected', 'disconnected'].includes(error.code)
    )
      return null
    throw error
  }
}
function selected(ctx: OpContext, input: object) {
  const snapshot = selections.get(input)
  check(snapshot)
  return { ...snapshot, ctx }
}
const stale = 'Preview this batch again for the connected account. 请在当前账号下重新预览此批次。'
function current(record: RecordData) {
  const op = record.revert ?? record.forward
  check(op)
  return op
}
async function result({ record, batchId, ctx, store }: Session, cached = false, offset = 0) {
  const op = current(record)
  const { total: reported, successCount, failureId, ...rest } = op
  const total = op.kind === 'RENAME' ? (record.approved?.total ?? reported) : reported
  const failures = failureId
    ? await readSnapshot<z.infer<typeof failure>[]>(ctx.env, store.binding, failureId)
    : []
  let end = offset
  let bytes = 0
  while (end < failures.length && end < offset + 100) {
    bytes += new TextEncoder().encode(JSON.stringify(failures[end])).length
    if (bytes > 52000) break
    end++
  }
  if (end === offset && offset < failures.length) throw new AppError('too_large')
  return {
    data: {
      ...rest,
      batchId,
      cached,
      ...(op.kind === 'RENAME'
        ? { total, successCount }
        : { targetCount: total, restoredCount: successCount }),
      pendingCount:
        op.status === 'success'
          ? 0
          : Math.max(0, total - successCount - op.failCount - op.unknownCount),
      failedResults: failures.slice(offset, end),
      remaining: record.remaining,
      askBeforeNext: record.remaining > 0,
      canResume: canResume(op),
      ...(op.status === 'paused' || op.status === 'needs_correction'
        ? pauseInfo(op)
        : { resumable: false }),
      recovery: recovery(op),
    },
    nextCursor: end < failures.length ? String(end) : undefined,
  }
}
async function schedule(s: Session, op: Op, promote?: string) {
  const { ctx, store, record, batchId, accountKey } = s
  op.jobId = crypto.randomUUID()
  await store.save(record, promote)
  await ctx.jobs.start('rename.run', { accountKey, batchId, kind: op.kind }, op.jobId)
  return result(s)
}
function approve(action: 'submit' | 'correct') {
  const correction = action === 'correct'
  return defineOperation({
    ...write,
    id: `rename.${action}`,
    confirm: 'token',
    summary: correction ? 'Submit corrected names' : 'Submit approved names',
    description: correction
      ? 'After 14001, preview a changed plan with the same batchId and get fresh approval.'
      : 'Use the exact batchId and planId from preview. Ask before every additional batch.',
    zh: {
      summary: correction ? '提交修正后的名称' : '提交已确认的名称',
      description: correction
        ? '遇到 14001 时，使用相同批次号重新预览修改后的方案，再次征求确认。'
        : '使用预览返回的批次号和方案标识。每批均须单独确认。',
    },
    input: target,
    output,
    rest: { method: 'POST', path: correction ? '/rename/{batchId}/correct' : '/rename' },
    mcp: { tool: 'quark_rename', action },
    skill: ['files.rename'],
    skillOptions: { ...cliOptions, '--batch-id': 'batchId' },
    binding: (ctx, input) => bind(ctx, input),
    async preview(_ctx, input) {
      const record = selections.get(input)?.record
      if (!record?.draft || record.draft.planId !== input.planId) return stale
      check(!record.revert && correction === !!record.forward)
      return record.draft.summary
    },
    async run(ctx, input) {
      const { planId } = input
      const s = selected(ctx, input)
      const r = s.record
      check(!r.revert)
      if (r.approved?.planId === planId && r.forward) return result(s, terminal(r.forward))
      check(
        r.draft?.planId === planId &&
          (correction ? r.forward?.status === 'needs_correction' : !r.forward),
      )
      await s.store.items(r.draft)
      r.approved = r.draft
      r.draft = undefined
      r.forward = begin('RENAME', r.approved.total, ctx.now())
      return schedule(s, r.forward, planId)
    },
  })
}
const renameOptions = { ...cliOptions, '--batch-id': 'batchId', '--items-file': 'items' }
export const operations = [
  defineOperation({
    ...read,
    id: 'rename.preview',
    summary: 'Preview a batch rename',
    description:
      'Provide ordered fid, old_name, new_name and known parent_fid. Resolve collisions, show counts and examples and ask before submitting. Correct 14001 with the original batchId. Only the first 5,000 executable items are approved. Keep the rest in order and ask again after completion. Use REST /rename/preview for large bodies.',
    zh: {
      summary: '预览批量重命名',
      description:
        '按顺序提供文件标识、原名、新名及已知的父目录。解决冲突后展示数量和示例并征求确认。遇到 14001 请沿用原批次号。每批最多执行 5000 项，完成后须再次确认余项。大批量请使用 REST。',
    },
    input: previewRequest,
    output: z.union([details, rework]),
    rest: { method: 'POST', path: '/rename/preview' },
    mcp: { tool: 'quark_rename_read', action: 'preview' },
    skill: ['files.rename'],
    skillOptions: renameOptions,
    async run(ctx, raw) {
      const input = validate(raw)
      if ('result_status' in input) {
        const offset = Number(raw.cursor ?? 0)
        const end = offset + 100
        return {
          data: { ...input, errors: input.errors.slice(offset, end) },
          nextCursor: end < input.error_count ? String(end) : undefined,
        }
      }
      if (raw.cursor) throw new AppError('invalid_input')
      const { items, digest, summary, counts } = await plan(input)
      const batchId = input.batchId?.toLowerCase() ?? hex(crypto.getRandomValues(new Uint8Array(8)))
      const data = { batchId, ...counts, askBeforeNext: counts.remaining > 0 }
      const s = await open(ctx, batchId, true)
      const r = s.record
      check(!r.revert && (!r.forward || r.forward.status === 'needs_correction'))
      if (!items.length || counts.collisionCount) {
        if (r.draft) {
          r.draft = undefined
          await s.store.save(r)
        }
        return { data }
      }
      check(r.approved?.digest !== digest)
      const action = r.forward ? ('correct' as const) : ('submit' as const)
      const planId = await saveSnapshot(ctx.env, s.store.binding, items, Date.now() + 86400000)
      r.draft = { planId, digest, summary, total: items.length }
      r.remaining = counts.remaining
      await s.store.save(r)
      const confirmation = await ctx.confirmations.issue(
        `rename.${action}`,
        { batchId, planId },
        summary,
        await bindingDigest(s.accountKey, facts(r.draft)),
      )
      return { data: { ...data, action, planId, confirmation } }
    },
  }),
  approve('submit'),
  approve('correct'),
  defineOperation({
    ...read,
    id: 'rename.status',
    summary: 'Check rename progress',
    description:
      'Read stored progress and file failures. Even success may include failed files. Never resubmit an unknown outcome.',
    zh: {
      summary: '查看重命名进度',
      description:
        '查看已保存的进度和逐项失败原因。成功的任务也可能有失败项。结果不明时请勿重复提交。',
    },
    input: byId.extend({
      cursor: z
        .string()
        .regex(/^\d{1,6}$/)
        .optional(),
    }),
    output,
    rest: { method: 'GET', path: '/rename/{batchId}' },
    mcp: { tool: 'quark_rename_read', action: 'status' },
    skill: [],
    async run(ctx, { batchId, cursor }) {
      const s = await open(ctx, batchId.toLowerCase())
      return result(s, terminal(current(s.record)), Number(cursor ?? 0))
    },
  }),
  defineOperation({
    ...write,
    id: 'rename.resume',
    summary: 'Resume a rename or revert',
    description:
      'Resume polling an accepted task after a pause. Without a task ID, resume the same batch only on explicit request.',
    zh: {
      summary: '继续重命名或撤销',
      description: '继续查询已受理任务的进度。没有任务标识时，仅按用户明确要求继续原批次。',
    },
    input: byId,
    output,
    rest: { method: 'POST', path: '/rename/{batchId}/resume' },
    mcp: { tool: 'quark_rename', action: 'resume' },
    skill: [],
    async run(ctx, { batchId }) {
      const s = await open(ctx, batchId.toLowerCase())
      const op = current(s.record)
      if (terminal(op)) return result(s, true)
      if (op.status === 'running' && op.jobId) {
        const id = op.jobId
        const job = await ctx.jobs.get(id).catch((e) => {
          if (!(e instanceof AppError && e.code === 'not_found')) throw e
          return ctx.jobs.start(
            'rename.run',
            { accountKey: s.accountKey, batchId: s.batchId, kind: op.kind },
            id,
          )
        })
        // The alarm journal can stop between accepting a task in D1 and
        // publishing the next step. Only a saved task permits further polling.
        if (job.status === 'unknown' || job.status === 'failed') {
          if (op.taskId) {
            op.status = 'paused'
            resume(op, ctx.now())
            return schedule(s, op)
          }
          unknown(op, ctx.now())
          await s.store.save(s.record)
        } else if (job.resumable) await ctx.jobs.resume(job.id)
        return result(s)
      }
      if (op.status === 'paused') {
        check(canResume(op))
        resume(op, ctx.now())
      } else check(op.status === 'running')
      return schedule(s, op)
    },
  }),
  defineOperation({
    ...write,
    id: 'rename.revert',
    confirm: 'token',
    summary: 'Undo a rename',
    description:
      'Only undo a finished, accepted rename on explicit request. Quark checks the 30-day window.',
    zh: {
      summary: '撤销重命名',
      description: '仅在用户明确要求后撤销已受理并完成的批次。是否仍在 30 天内由夸克判定。',
    },
    input: byId,
    output,
    rest: { method: 'POST', path: '/rename/{batchId}/revert' },
    mcp: { tool: 'quark_rename', action: 'revert' },
    skill: ['files.rename_revert'],
    skillOptions: {
      ...cliOptions,
      '--batch-id': 'batchId',
      '--record-file': { omitted: 'Server record selected by batch ID' },
    },
    binding: (ctx, input) => bind(ctx, input, true),
    async preview(_ctx, input) {
      const record = selections.get(input)?.record
      if (!record) return stale
      check(record.forward?.status === 'success')
      return `Undo the rename of up to ${record.approved?.total ?? record.forward.total} items? 撤销最多 ${record.approved?.total ?? record.forward.total} 项重命名？`
    },
    async run(ctx, input) {
      const s = selected(ctx, input)
      const r = s.record
      check(r.forward?.status === 'success')
      if (r.revert) return result(s, terminal(r.revert))
      r.revert = begin('REVERT', r.approved?.total ?? r.forward.total, ctx.now())
      return schedule(s, r.revert)
    },
  }),
]
