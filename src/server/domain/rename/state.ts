import { z } from 'zod'
import type { Row } from '../../quark/files'
import type { JobPause } from '../../durable/jobs'
import type { Envelope } from '../../quark/gateway'
import { nonempty, object } from '../files/rows'

const nat = z.int().nonnegative()
export const failure = z.object({
  fid: z.string().optional(),
  final_name: z.string().optional(),
  finish: z.union([z.boolean(), z.number()]).optional(),
  errno: z.number().optional(),
  error_info: z.string().optional(),
})
export const operation = z.object({
  kind: z.enum(['RENAME', 'REVERT']),
  status: z.enum(['running', 'paused', 'needs_correction', 'success', 'failed', 'outcome_unknown']),
  total: nat,
  taskId: z.string().min(1).optional(),
  jobId: z.string().optional(),
  startedAt: nat,
  finishedAt: nat.optional(),
  deadline: nat.optional(),
  pollAfter: nat.optional(),
  retries: nat.max(1),
  unsent: z.boolean().optional(),
  pollPauses: nat.optional(),
  successCount: nat,
  failCount: nat,
  unknownCount: nat,
  skipCount: nat.optional(),
  failureId: z.string().optional(),
  failureCount: nat,
  serverErrno: z.number().optional(),
  message: z.string().optional(),
  reason: z.string().optional(),
  resultPageUrl: z.string().optional(),
})
export type Op = z.infer<typeof operation>
export function begin(kind: Op['kind'], total: number, now: number): Op {
  return {
    kind,
    total,
    status: 'running',
    startedAt: now,
    retries: 0,
    successCount: 0,
    failCount: 0,
    unknownCount: kind === 'REVERT' ? total : 0,
    failureCount: 0,
  }
}
export function terminal(op: Op) {
  return ['success', 'failed', 'outcome_unknown'].includes(op.status)
}
export function canResume(op: Op) {
  return op.status === 'paused' && (!!op.taskId || !!op.unsent || op.retries < 1)
}
export function pauseInfo(op: Op): JobPause {
  const pauseReason =
    op.status === 'needs_correction'
      ? 'needs_choice'
      : op.reason === 'RECONNECT'
        ? 'reconnect'
        : 'temporary'
  // Generic job recovery can only poll an accepted task or send a known
  // unsent request. An ambiguous write requires explicit rename.resume.
  return {
    pauseReason,
    resumable: canResume(op) && (!!op.taskId || !!op.unsent),
  }
}
export function recovery(op: Op) {
  if (op.status === 'outcome_unknown')
    return 'Check your drive before taking any further action. 请先核对网盘中的文件。'
  if (op.status === 'needs_correction')
    return 'Correct the names and preview this batch again. 请修正名称并重新预览本批次。'
  if (op.status !== 'paused') return
  if (!canResume(op))
    return 'Check your drive before taking any further action. 请先核对网盘中的文件。'
  if (op.reason === 'RECONNECT')
    return 'Reconnect the original account and resume. 请重新连接原账号后继续。'
  if (op.taskId) return 'Wait and resume polling the same task. 请稍后继续查询原任务。'
  if (op.reason === 'THROTTLED') return 'Wait before resuming this batch. 请稍后继续本批次。'
  return 'Check your drive first. Only rename.resume can retry the same batch once. 请先核对网盘。仅可通过 rename.resume 重试原批次一次。'
}
export function resume(op: Op, now: number) {
  if (!canResume(op)) throw new Error('Cannot resume this operation')
  if (op.taskId) {
    const pauses = op.pollPauses ?? 0
    op.pollAfter = now + Math.min(60000, 2000 * 2 ** Math.min(pauses, 5))
    op.pollPauses = pauses + 1
    op.deadline = op.pollAfter + 900000
  } else if (!op.unsent) op.retries++
  op.unsent = undefined
  op.status = 'running'
  op.reason = undefined
}
export function unknown(op: Op, now: number) {
  op.status = 'outcome_unknown'
  op.finishedAt = now
  op.unknownCount = op.total
}
function positive(n: unknown): n is number {
  return Number.isSafeInteger(n) && Number(n) > 0
}
function count(n: unknown) {
  return positive(n) ? n : 0
}
function safe(v: unknown) {
  return nonempty(v) && !/(https?:\/\/|bearer |qdm_|cookie|token[=:])/i.test(v)
    ? v.slice(0, 500)
    : undefined
}
export function update(op: Op, body: Envelope<Row>, now: number) {
  const query = !!op.taskId
  const forward = op.kind === 'RENAME'
  const ok = body.status === 0 && (body.errno === undefined || body.errno === 0)
  const code = positive(body.errno) ? body.errno : positive(body.status) ? body.status : undefined
  const data = object(body.data) ? body.data : {}
  op.serverErrno = ok ? 0 : code
  op.message = ok ? undefined : safe(body.agent_msg) || safe(body.error_info)
  op.reason = undefined
  if (!query && nonempty(data.task_id)) op.taskId = data.task_id
  if (query && ok && !object(body.data)) {
    unknown(op, now)
    return
  }
  if (ok && (data.finish === true || data.finish === 1)) {
    op.status = 'success'
    op.finishedAt = now
    if (data.total === 0 || positive(data.total)) op.total = data.total
    op.successCount = count(data.success_count)
    op.failCount = count(data.fail_count)
    op.unknownCount = count(data.unknown_count)
    if (data.skip_count === 0 || positive(data.skip_count)) op.skipCount = data.skip_count
    const url = data.result_page_url
    if (
      forward &&
      nonempty(url) &&
      /^https:\/\/(?:[\w-]+\.)*quark\.cn\//i.test(url) &&
      !/(signature|token|auth_key|expires|credential|sign)=/i.test(url)
    )
      op.resultPageUrl = url
    const failures = Array.isArray(data.failed_results)
      ? data.failed_results.filter(object).map((row) =>
          failure.parse({
            fid: nonempty(row.fid) ? row.fid : undefined,
            final_name: nonempty(row.final_name) ? row.final_name : undefined,
            finish:
              typeof row.finish === 'number' || typeof row.finish === 'boolean'
                ? row.finish
                : undefined,
            errno: typeof row.errno === 'number' ? row.errno : undefined,
            error_info: safe(row.error_info),
          }),
        )
      : []
    op.failureCount = failures.length
    return failures
  }
  if ((query && ok) || (!query && op.taskId)) {
    op.unknownCount = 0
    op.deadline ??= now + 900000
    op.pollAfter = now + 2000
    return
  }
  if (code === 429 || code === 42900 || code === 11000) {
    op.status = 'paused'
    op.reason = code === 11000 ? 'RECONNECT' : 'THROTTLED'
  } else if (code === 53000 || (code === 20001 && (query || forward))) {
    op.status = 'paused'
    op.unknownCount = op.total
    op.reason = code === 53000 ? 'SYSTEM_EXECUTION_ERROR' : 'REQUEST_TIMEOUT'
  } else if (query || !code) unknown(op, now)
  else if (forward && code === 14001) op.status = 'needs_correction'
  else {
    op.status = 'failed'
    op.finishedAt = now
    op.failCount = op.total
    op.unknownCount = 0
    if (!forward && code === 20001) op.reason = 'REVERT_WINDOW_EXPIRED'
  }
}
