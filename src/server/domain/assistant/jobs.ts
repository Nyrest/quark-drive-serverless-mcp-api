import type { JobHandler } from '../../durable/jobs'
import { assistantApi, type Ask, type Answer } from '../../quark/assistant'
import { beforeDispatch, finalise, type Finalising, clean, terminal } from '../share/results'
import { safeNotice } from '../../quark/envelope'

const pollWindow = 300000
export type State = {
  accountKey: string
  ask?: Ask
  taskId?: string
  deadline?: number
  renewPoll?: boolean
  time: number
  attempts: number
  notice?: ReturnType<typeof safeNotice>
  done?: boolean
}
export interface Result {
  taskId?: string
  code?: number
  upstreamCode?: number
  message?: string
  recovery?: string
  finishReason?: string
  title?: string
  answer?: Answer['text_block']
  notice?: State['notice']
  raw?: Answer
  attempts: number
  outcome: 'completed' | 'failed' | 'unknown' | 'timeout'
}
export const jobs: JobHandler[] = [
  {
    kind: 'assistant.ask',
    scope: 'ai',
    pause(step) {
      const s = step.state as State
      return {
        resumable: !!s.accountKey && !s.done && !!(s.taskId || s.ask),
        pauseReason: 'reconnect',
      }
    },
    async run(ctx, raw) {
      const s = raw as State & Finalising
      const api = assistantApi(ctx.quark, s.accountKey)
      function finished(result: Result) {
        return {
          state: { ...s, ask: undefined, finalising: undefined, done: true },
          status: result.outcome === 'timeout' ? ('unknown' as const) : result.outcome,
          summary: result.outcome,
        }
      }
      async function end(result: Omit<Result, 'attempts'>) {
        const pending = result.finishReason === 'FILE_UNDERSTANDING_NOT_FINISHED'
        const advice = pending
          ? 'Quark is analysing your files. Try again in about 24 hours. 夸克正在分析文件，请约 24 小时后再问。'
          : result.outcome === 'timeout'
            ? 'The 5-minute wait ended. Choose a narrower folder before asking again. 等待已超过 5 分钟，请缩小文件夹范围后再问。'
            : result.outcome === 'unknown'
              ? 'Check the task in Quark before asking again. 请先在夸克查看任务。'
              : result.outcome === 'failed'
                ? 'Review the selected files and question. 请核对所选文件和问题。'
                : undefined
        const fallback =
          pending || result.outcome === 'timeout'
            ? advice
            : result.code === -1503
              ? 'No answer text returned. 未返回回答正文。'
              : result.code === -1501
                ? 'Could not start the assistant. 无法启动助手。'
                : result.code === -1502
                  ? 'Could not read the answer. 无法查询回答。'
                  : result.outcome === 'failed'
                    ? 'Analysis stopped. 分析中止。'
                    : undefined
        const value = {
          attempts: s.attempts,
          ...result,
          message: result.message || fallback,
          ...(advice && { recovery: advice }),
        }
        return finalise(ctx, finished(value).state, finished, value)
      }
      if (s.finalising) return finalise(ctx, s, finished)
      if (s.ask && ctx.replay) return end({ outcome: 'unknown', code: -1501 })
      if (ctx.replay || s.done) {
        const saved = await terminal<Result>(ctx)
        if (saved) return finished(saved)
      }
      if (s.done) return { state: s, status: 'unknown' }
      if (!s.accountKey) return { state: s, status: 'paused', summary: 'account_changed' }
      if (s.renewPoll && s.taskId && !s.ask) {
        s.renewPoll = false
        s.deadline = Date.now() + pollWindow
      }
      const timeout = () => end({ outcome: 'timeout', taskId: s.taskId, code: -1507 })
      if (s.deadline && Date.now() >= s.deadline) return timeout()
      const immediate = !!s.ask
      const code = immediate ? -1501 : -1502
      let reply: import('../../quark/gateway').QuarkReply<Answer>
      try {
        if (s.ask) reply = await api.ask(s.ask)
        else if (s.taskId) reply = await api.pull(s.taskId, s.time)
        else return end({ outcome: 'failed', code })
      } catch (e) {
        const reason = beforeDispatch(e)
        if (reason)
          return {
            status: 'paused' as const,
            state: { ...s, renewPoll: !!s.taskId },
            summary: reason,
          }
        return end({ outcome: 'unknown', code, taskId: s.taskId, notice: s.notice })
      }
      const { body } = reply
      const data = body.data
      const notice =
        body.member_hint !== undefined || body.metadata?.skill_vip_url ? safeNotice(body) : s.notice
      const taskId =
        s.taskId || (typeof data?.task_id === 'string' ? data.task_id.trim() : undefined)
      const base = {
        taskId,
        notice,
        raw: data ? { ...data, text_block: undefined } : undefined,
        upstreamCode: body.errno || undefined,
        message: clean(body.agent_msg || body.error_info),
        finishReason: data?.finish_reason,
        title: clean(data?.title),
      }
      if (!immediate) s.attempts++
      if (body.status !== 0 || !data || !taskId)
        return end({ ...base, raw: data, outcome: 'failed', code })
      if (data.finish === 1) {
        if (
          !immediate &&
          !data.text_block &&
          data.finish_reason !== 'FILE_UNDERSTANDING_NOT_FINISHED'
        )
          return end({ ...base, outcome: 'failed', code: -1503 })
        if (data.finish_reason !== 'STOP')
          return end({
            ...base,
            message: base.title || base.message,
            raw: data,
            outcome: 'failed',
            code: immediate ? -1610 : -1505,
          })
        if (typeof data.text_block?.text !== 'string')
          return end({ ...base, outcome: 'failed', code: -1503 })
        return end({ ...base, outcome: 'completed', answer: data.text_block })
      }
      const deadline = s.deadline ?? Date.now() + pollWindow
      if (Date.now() >= deadline) return timeout()
      const events = immediate ? undefined : data.skill_progress_events
      const last = events?.at(-1)?.msg_time
      const time = typeof last === 'number' && last > s.time ? last + 1 : s.time
      const progress = events
        ?.map((e) => clean(e.content))
        .filter(Boolean)
        .join('\n')
        .slice(-1000)
      return {
        state: {
          accountKey: s.accountKey,
          taskId,
          deadline,
          time,
          attempts: s.attempts,
          notice,
        } satisfies State,
        status: 'running',
        delayMs: 2000,
        summary: JSON.stringify({ attempts: s.attempts, progress }),
      }
    },
  },
]
