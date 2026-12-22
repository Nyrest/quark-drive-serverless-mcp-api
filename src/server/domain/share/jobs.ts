import { AppError } from '../../../shared/errors'
import type { JobContext, JobHandler, JobStatus } from '../../durable/jobs'
import { unseal } from '../../crypto'
import { owner } from '../../registry/principal'
import { shareApi, type Save, type Task } from '../../quark/share'
import type { QuarkReply } from '../../quark/gateway'
import { resolvePath } from './pages'
import { safeNotice } from '../../quark/envelope'
import { beforeDispatch, finalise, type Finalising, clean, terminal } from './results'
import type { State } from './save'
const pollWindow = 900000

export interface Result {
  pwdId: string
  taskId?: string
  outcome: 'completed' | 'failed' | 'paused' | 'unknown'
  mode?: 'inc'
  destinationLookedUp: boolean
  code?: number
  message?: string
  stage?: 'submission' | 'polling' | 'timeout' | 'failed' | 'paused'
  recovery?: string
  destinationOmitted: boolean
  savePath?: string
  notice?: ReturnType<typeof safeNotice>
  task?: Task
}

async function run(ctx: JobContext, raw: unknown) {
  const s = raw as State & Finalising
  const api = shareApi(ctx.quark, s.accountKey)
  async function submission(cipher: string): Promise<{ body: Save; passcode?: string }> {
    return JSON.parse(
      await unseal(
        ctx.env.BETTER_AUTH_SECRET,
        'share-submit',
        JSON.stringify([owner(ctx.principal), s.accountKey, s.pwdId]),
        cipher,
      ),
    )
  }
  const privateValues = ({ body, passcode }: { body: Save; passcode?: string }) => [
    body.stoken,
    passcode ?? '',
    ...(body.fid_token_list ?? []),
  ]
  async function finish(
    outcome: Result['outcome'],
    reply?: QuarkReply<Task>,
    secrets: string[] = [],
  ) {
    if (s.submitted && reply) secrets = privateValues(await submission(s.submitted))
    const body = reply?.body
    const task = body?.data
    const fail = task?.fail_code
    const code =
      body?.errno ||
      (task?.status === 3 && fail && Number.isSafeInteger(fail) && fail > 0 ? fail : undefined)
    const returned = task?.save_as?.to_pdir_fid?.trim()
    const lookup = !!returned && (returned !== s.destination || !s.savePath)
    const leaf = task?.save_as?.to_pdir_name
    let path = s.savePath ?? leaf
    if (lookup) {
      try {
        path = await resolvePath(api, returned, leaf)
      } catch {
        path = leaf
      }
    }
    const savePath = clean(path, secrets)
    const stage =
      outcome === 'completed'
        ? undefined
        : s.payload
          ? 'submission'
          : outcome === 'unknown'
            ? s.deadline && Date.now() >= s.deadline
              ? 'timeout'
              : 'polling'
            : outcome
    const fallback = {
      submission:
        outcome === 'unknown'
          ? 'Save submission unconfirmed. 转存提交结果未知。'
          : 'Save submission rejected. 转存提交失败。',
      polling: 'Could not read save progress. 无法查询转存进度。',
      timeout: 'Save polling timed out after 15 minutes. 转存查询已超时（15 分钟）。',
      failed: 'Save task failed. 转存任务失败。',
      paused: 'Quark paused the save. 夸克已暂停转存。',
    }
    const message =
      outcome === 'completed' && s.mode === 'inc' && savePath
        ? `已将新增文件存入「${savePath}」`
        : clean(
            task?.fail_msg?.trim() || body?.agent_msg || body?.error_info || task?.msg,
            secrets,
          ) ||
          (stage && fallback[stage])
    const taskId = s.taskId ?? task?.task_id
    const result: Result = {
      outcome,
      stage,
      ...(stage && stage !== 'paused'
        ? {
            recovery:
              outcome === 'unknown'
                ? 'Check the destination in Quark before another save. 请先在夸克核对转存位置。'
                : 'Check the share and failed items in Quark. 请检查分享和未转存的项目。',
          }
        : {}),
      taskId,
      code,
      message,
      task: task
        ? JSON.parse(
            JSON.stringify(task, (_key, value) =>
              typeof value === 'string' ? clean(value, secrets) : value,
            ),
          )
        : undefined,
      notice: body ? safeNotice(body, secrets) : undefined,
      pwdId: s.pwdId,
      destinationOmitted: s.destinationOmitted,
      savePath,
      mode: s.mode,
      destinationLookedUp: !!s.destinationLookedUp || lookup,
    }
    return finalise(ctx, finished(result).state, finished, result)
  }
  function finished({ outcome, taskId }: Result) {
    const status: JobStatus = outcome
    return {
      status,
      state: {
        ...s,
        finalising: undefined,
        renewPoll: status === 'paused' && !!taskId,
        payload: undefined,
        submitted: status === 'paused' ? s.submitted : undefined,
        taskId,
        done: status !== 'paused',
      },
      summary: outcome,
    }
  }
  if (s.finalising) return finalise(ctx, s, finished)
  if (s.payload && ctx.replay) return finish('unknown')
  if (ctx.replay || s.done) {
    const saved = await terminal<Result>(ctx)
    if (saved) return finished(saved)
  }
  if (s.done) return { status: 'unknown' as const, state: s }
  if (!s.accountKey) return { status: 'paused' as const, state: s, summary: 'account_changed' }
  const running = (state: State) => ({ state, status: 'running' as const, delayMs: 2000 })
  if (s.renewPoll && s.taskId && !s.payload) {
    s.renewPoll = false
    s.deadline = Date.now() + pollWindow
    s.failures = 0
  }
  if (!s.payload && (!s.deadline || Date.now() >= s.deadline || !s.taskId)) return finish('unknown')
  let reply: QuarkReply<Task>
  let secrets: string[] = []
  try {
    if (s.payload) {
      const submitted = await submission(s.payload)
      secrets = privateValues(submitted)
      reply = await api.save(submitted.body)
    } else reply = await api.poll(s.taskId ?? '')
  } catch (e) {
    const reason = beforeDispatch(e)
    if (reason)
      return { status: 'paused' as const, state: { ...s, renewPoll: !!s.taskId }, summary: reason }
    if (e instanceof AppError && e.code === 'outcome_unknown') return finish('unknown')
    if (s.payload || s.failures >= 2) return finish('unknown')
    return running({ ...s, failures: s.failures + 1 })
  }
  const { status, errno, data } = reply.body
  if (s.payload) {
    if (status !== 0 || errno) return finish('failed', reply, secrets)
    if (!data?.task_id?.trim()) return finish('unknown', reply, secrets)
    return running({
      ...s,
      payload: undefined,
      submitted: s.payload,
      taskId: data.task_id,
      deadline: Date.now() + pollWindow,
    })
  }
  if (status !== 0 || errno || typeof data?.status !== 'number') {
    if (s.failures >= 2) return finish('unknown', reply)
    return running({ ...s, failures: s.failures + 1 })
  }
  if (data.status === 2) return finish('completed', reply)
  if (data.status === 3) return finish('failed', reply)
  if (data.status === 4) {
    s.failures = 0
    return finish('paused', reply)
  }
  if (Date.now() >= (s.deadline ?? 0)) return finish('unknown')
  return running({ ...s, failures: 0 })
}
export const jobs: JobHandler[] = [
  {
    kind: 'share.save',
    scope: 'share',
    run,
    pause(step) {
      const state = step.state as State
      const quark = step.summary === 'paused'
      return {
        resumable:
          !!state.accountKey && !state.done && !!(state.taskId || (!quark && state.payload)),
        pauseReason: quark ? 'quark' : 'reconnect',
      }
    },
  },
]
