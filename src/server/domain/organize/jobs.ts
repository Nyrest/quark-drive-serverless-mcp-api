import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import type { JobContext, JobHandler, Step } from '../../durable/jobs'
import { business, details, diagnostic, routes, send } from '../../quark/organize'
import { nonempty, object } from '../files/rows'
import {
  Dependency,
  type Entry,
  entry,
  type Failure,
  type Intent,
  keys,
  nextIntent,
  replay,
  summary,
} from './journal'
import { journalState, selected, storage } from './store'

const pauseSchema = z.object({
  resumable: z.boolean(),
  pauseReason: z.enum(['reconnect', 'temporary', 'quark', 'needs_choice']),
})
const job = z.object({
  taskId: z.string(),
  accountKey: z.string().min(1),
  pause: pauseSchema.optional(),
})
export const retryWarning =
  'Check Quark Drive first. Only resume with explicit permission. Quark’s handling of duplicate batch IDs is unverified. 请先检查夸克网盘，获得明确同意后再继续。夸克对重复批次编号的处理方式尚未验证。'
export const windowMs = 24 * 60 * 60 * 1000
export async function run(ctx: JobContext, raw: unknown): Promise<Step> {
  const { taskId, accountKey, pause: checkpoint } = job.parse(raw)
  const store = storage(ctx.env, ctx.principal, taskId, accountKey)
  const task = await store.load()
  if (task.jobId !== ctx.id || !task.phase)
    return { state: raw, status: 'failed', summary: 'superseded' }
  const phase = task.phase
  const wal = await store.journal(task)
  const head = wal[0]
  if (
    head?.kind !== 'plan' ||
    head.plan_digest !== task.approval?.digest ||
    wal.some((e) => e.kind === 'undo_started') !== (phase === 'undo')
  )
    throw new AppError('conflict')
  const state = () => journalState(taskId, accountKey, wal)
  const paused = (): Step => ({
    state: { ...state(), pause: task.pause },
    status: task.error?.code === 'outcome_unknown' ? 'unknown' : 'paused',
    summary: String(task.error?.code),
  })
  if (task.status === 'completed') return { state: state(), status: 'completed' }
  if (task.status === 'paused') {
    // A public resume reuses this object. A stale alarm has no committed pause checkpoint.
    if (!task.pause?.resumable || !checkpoint?.resumable) return paused()
    task.status = 'running'
    task.deadline = Date.now() + windowMs
    task.error = undefined
    task.pause = undefined
    task.resumed = true
    await store.save(task)
  }
  const last = wal.findLast((e): e is Intent & Entry => e.kind === 'intent' && e.phase === phase)
  const { task_id, response } = last ? replay(wal, last) : {}
  const batch = { batch_id: last?.batch_id, task_id }
  let submitted = false
  async function pause(error: Failure, append: Entry[] = []): Promise<Step> {
    const reconnect = ['account_changed', 'not_connected', 'reconnect', 'disconnected'].includes(
      String(error.code),
    )
    const uncertain =
      error.code === 'DISPATCH_UNCERTAIN' || (submitted && !error.task_id && !response)
    const poll =
      !!error.task_id &&
      error.code !== 43202 &&
      !response &&
      !append.length &&
      error.code !== 'DEPENDENCY_UNAVAILABLE'
    const safe = !uncertain && (poll || !!task.finished || (reconnect && !submitted))
    task.pause = {
      resumable: safe,
      pauseReason: uncertain
        ? 'needs_choice'
        : reconnect
          ? 'reconnect'
          : safe
            ? 'temporary'
            : 'quark',
    }
    error.recovery =
      error.code === 'outcome_unknown'
        ? 'Check the drive. With explicit permission use organize.resume for the same batch. 核实网盘后，经明确同意用 organize.resume 继续原批次。'
        : uncertain || error.code === 43202
          ? retryWarning
          : reconnect
            ? 'Reconnect the original account before continuing. 请重新连接原账号后再继续。'
            : safe
              ? 'Resume to check progress. 请继续任务以查询进度。'
              : 'Check the task and Quark Drive before continuing. 请先核对任务和夸克网盘。'
    error.source ??= 'local'
    error.api_path ??=
      error.stage === 'summary'
        ? routes.summary
        : error.stage === 'query'
          ? routes.query
          : last && routes[last.capability]
    task.status = 'paused'
    task.error = error
    await store.save(task, wal, append)
    return paused()
  }
  const running = (delayMs = 100): Step => ({ state: state(), status: 'running', delayMs })
  // The pending checkpoint cannot distinguish a crash just before sending from
  // a lost response after acceptance. Only organize.resume can authorize a resend.
  if (ctx.replay && last && !task_id && !response && !task.finished)
    return pause({
      ...batch,
      stage: phase === 'undo' ? 'undo' : last.capability.toLowerCase(),
      code: 'DISPATCH_UNCERTAIN',
    })
  if (Date.now() >= (task.deadline ?? 0))
    return pause({ ...batch, stage: 'query', code: 'PAUSED_AFTER_24H' })
  let stage = phase === 'undo' ? 'undo' : 'apply'
  try {
    if ((await ctx.quark.accountKey()) !== accountKey) throw new AppError('account_changed')
    if (task.finished) {
      stage = 'summary'
      const res = await send(ctx.quark, accountKey, 'summary', {
        organize_task_id: head.organize_task_id,
        operation: phase === 'undo' ? 'REVERT' : 'FORWARD',
        result_mode: 'SUMMARY',
      })
      const code = business(res)
      if (code !== 0 || !object(res.data))
        return pause({
          stage,
          code: code || 'RESPONSE_INVALID',
          ...details(res, routes.summary),
        })
      task.result = summary(res.data)
      task.status = 'completed'
      await store.save(task, wal, [entry({ kind: 'summary', phase, output: task.result })])
      return {
        state: state(),
        status: 'completed',
        summary: task.result.summary.fail_count ? 'file_failures' : 'summary',
      }
    }
    if (response && business(response) !== 0 && business(response) !== 43202)
      return pause({
        ...batch,
        stage,
        code: business(response) ?? 'RESPONSE_INVALID',
        ...details(response, task_id ? routes.query : last && routes[last.capability]),
      })
    if (!last || response) {
      const p =
        phase === 'forward'
          ? (await store.candidate(selected(task, task.approval?.candidateId))).value
          : undefined
      const intent = nextIntent(wal, phase, p)
      task.polls = 0
      if (!intent) task.finished = true
      await store.save(task, wal, intent ? [entry(intent)] : [])
      return running()
    }
    stage = task_id ? 'query' : phase === 'undo' ? 'undo' : last.capability.toLowerCase()
    submitted = !task_id
    let res: Awaited<ReturnType<typeof send>>
    try {
      res = await send(
        ctx.quark,
        accountKey,
        task_id ? 'query' : last.capability,
        task_id ? { task_id } : last.request,
      )
    } catch (error) {
      if (!submitted) throw error
      // Only the gateway's pre-dispatch account refusals permit a retry.
      if (
        error instanceof AppError &&
        ['account_changed', 'not_connected', 'reconnect', 'disconnected'].includes(error.code)
      ) {
        submitted = false
        throw error
      }
      return pause({ ...batch, stage, code: 'outcome_unknown' })
    }
    const accepted = task_id || (nonempty(res.data?.task_id) ? res.data.task_id : undefined)
    if (!task_id && accepted) {
      await store.save(task, wal, [entry({ kind: 'accepted', ...keys(last), task_id: accepted })])
    }
    const code = business(res)
    const done = res.data?.finish === true
    const saveResult = code === 43202 || (code !== undefined && (done || (!accepted && code !== 0)))
    const append = saveResult ? [entry({ kind: 'result', ...keys(last), response: res })] : []
    if (code === 43202 && phase === 'undo') {
      await store.save(task, wal, append)
      return running()
    }
    if (code !== 0 || (!done && !accepted))
      return pause(
        {
          ...batch,
          task_id: accepted,
          stage,
          code: code || 'RESPONSE_INVALID',
          ...details(res, task_id ? routes.query : routes[last.capability]),
        },
        append,
      )
    if (done) {
      await store.save(task, wal, append)
      return running()
    }
    if (!task_id) return running()
    task.polls = (task.polls ?? 0) + 1
    await store.save(task)
    return running(Math.min(30000, 2000 * 2 ** Math.min(task.polls - 1, 4)))
  } catch (e) {
    if (e instanceof Dependency) return pause(e.detail)
    if (e instanceof AppError && e.code === 'conflict') throw e
    return pause({
      ...batch,
      stage,
      code: e instanceof AppError ? (e.options.upstream?.code ?? e.code) : 'NETWORK_ERROR',
      msg: e instanceof AppError ? diagnostic(e.options.upstream?.message) : undefined,
    })
  }
}
export const jobs: JobHandler[] = [
  {
    kind: 'organize.run',
    scope: 'drive.write',
    pause: (step) =>
      job.parse(step.state).pause ?? { resumable: false, pauseReason: 'needs_choice' },
    run,
  },
]
