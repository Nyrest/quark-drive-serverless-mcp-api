import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import type { JobHandler, Step } from '../../durable/jobs'
import { albumRequest } from '../../quark/album'
import { storage, action, unknown, update, display, type Album } from './state'

function pause(a: Album, reason: 'reconnect' | 'temporary') {
  a.sending = false
  a.data.status = 'paused'
  a.data.pauseReason = reason
  a.data.resumable = true
  a.data.recovery =
    reason === 'reconnect'
      ? 'Reconnect the original account and resume. 请重新连接原账号后继续。'
      : 'Resume to check progress. 请继续任务以查询进度。'
}
function report(a: Album, state: unknown): Step {
  const summary = a.data.status
  if (summary === 'paused' || summary === 'confirmation_required')
    return { state, status: 'paused', summary: a.data.pauseReason }
  return { state, status: summary === 'timeout' ? 'unknown' : summary, summary, delayMs: 2000 }
}

export const jobs: JobHandler[] = [
  {
    kind: 'album.run',
    scope: 'ai',
    pause: ({ summary }) =>
      summary === 'reconnect' || summary === 'temporary'
        ? { resumable: true, pauseReason: summary }
        : { resumable: false, pauseReason: 'needs_choice' },
    async run(ctx, raw): Promise<Step> {
      const state = z.object({ accountKey: z.string().min(1) }).parse(raw)
      const { accountKey } = state
      const store = storage(ctx.env, ctx.principal, ctx.id, accountKey)
      const a = await store.load()
      if (a.data.status === 'paused') {
        if (ctx.replay || !a.data.resumable) return report(a, state)
        a.data.status = 'running'
        delete a.data.pauseReason
        delete a.data.recovery
        a.data.resumable = false
      }
      const act = action(a, Date.now())
      if (act) {
        // Never charge again after an interrupted start or confirmation.
        // A known task can still be polled after reconnecting.
        try {
          if ((await ctx.quark.accountKey()) !== accountKey) throw new AppError('account_changed')
        } catch {
          pause(a, 'reconnect')
          await store.save(a)
          return report(a, state)
        }
        a.sending = act.kind !== 'poll'
        await store.save(a)
        try {
          const res = await albumRequest(ctx.quark, accountKey, act)
          update(a, act, res, Date.now())
        } catch (e) {
          if (
            e instanceof AppError &&
            ['account_changed', 'not_connected', 'reconnect', 'disconnected'].includes(e.code)
          ) {
            pause(a, 'reconnect')
          } else if (act.kind === 'poll') pause(a, 'temporary')
          else unknown(a)
        }
        if (a.data.status === 'completed') {
          const fid = a.data.target_dir_list?.[0]?.fid
          a.targets = await store.storeTargets(a)
          await store.save(a)
          if (fid) a.data.organize_path = await display(ctx.quark, accountKey, fid)
        }
      }
      if (a.data.status === 'timeout')
        a.data.recovery =
          'Check Quark Drive before making another request. 请先查看夸克网盘，再决定是否重新发起。'
      await store.save(a)
      return report(a, state)
    },
  },
]
