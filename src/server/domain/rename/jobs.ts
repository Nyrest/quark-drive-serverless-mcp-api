import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import type { JobHandler, Step } from '../../durable/jobs'
import { renameRequest } from '../../quark/rename'
import { saveSnapshot } from '../files/storage'
import { pauseInfo, resume, unknown, update } from './state'
import { storage } from './store'

const job = z.object({
  batchId: z.string(),
  accountKey: z.string(),
  kind: z.enum(['RENAME', 'REVERT']),
  pause: z
    .object({
      resumable: z.boolean(),
      pauseReason: z.enum(['temporary', 'reconnect', 'needs_choice', 'quark']),
    })
    .optional(),
})
export const jobs: JobHandler[] = [
  {
    kind: 'rename.run',
    scope: 'drive.write',
    pause(step) {
      return job.parse(step.state).pause ?? { resumable: false, pauseReason: 'needs_choice' }
    },
    async run(ctx, raw): Promise<Step> {
      const state = job.parse(raw)
      const { batchId, accountKey, kind } = state
      const store = storage(ctx.env, ctx.principal, accountKey, batchId)
      const record = await store.load()
      const op = kind === 'REVERT' ? record.revert : record.forward
      if (!op || !record.approved) throw new AppError('conflict')
      // Older batches could have been scheduled before saving the job ID.
      if (!op.jobId && ctx.step < 5) return { state, status: 'running', delayMs: 500 }
      if (op.jobId !== ctx.id) return { state, status: 'failed', summary: 'superseded' }
      // Only a returned paused step carries this marker. A replay after a
      // crash before publication must not silently continue the batch.
      if (
        !ctx.replay &&
        state.pause?.resumable &&
        op.status === 'paused' &&
        pauseInfo(op).resumable
      ) {
        resume(op, Date.now())
        await store.save(record)
      }
      delete state.pause
      if (op.status === 'running') {
        const now = Date.now()
        if (op.taskId && op.deadline && now >= op.deadline) {
          op.status = 'paused'
          op.reason = 'POLL_TIMEOUT'
          op.unknownCount = op.total
        } else if (op.taskId && op.pollAfter && op.pollAfter > now)
          return { state, status: 'running', delayMs: op.pollAfter - now }
        else if (ctx.replay && !op.taskId) {
          // An interrupted dispatch may already have reached Quark.
          unknown(op, now)
        } else {
          const items =
            kind === 'RENAME' && !op.taskId ? await store.items(record.approved) : undefined
          let response: Awaited<ReturnType<typeof renameRequest>> | undefined
          try {
            response = await renameRequest(ctx.quark, accountKey, batchId, op.taskId, items)
          } catch (e) {
            if (
              e instanceof AppError &&
              ['account_changed', 'not_connected', 'disconnected', 'reconnect'].includes(e.code)
            ) {
              op.status = 'paused'
              op.reason = 'RECONNECT'
              // Account checks reject before a request is sent. A business
              // error received from Quark is handled separately in update().
              op.unsent = !op.taskId
            } else if (
              (e instanceof AppError && e.code === 'upstream' && !e.options.upstream) ||
              ['AbortError', 'TimeoutError'].includes((e as Error)?.name) ||
              ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EHOSTUNREACH'].includes(
                (e as { code: string })?.code,
              )
            ) {
              op.status = 'paused'
              op.reason = 'NETWORK_UNKNOWN'
              op.unknownCount = op.total
            } else unknown(op, Date.now())
          }
          if (response) {
            const failures = update(op, response, Date.now())
            if (failures?.length)
              op.failureId = await saveSnapshot(ctx.env, store.binding, failures, null)
          }
          // Persist the allowance before the next alarm. A replay after a crash
          // still cannot infer whether the interrupted dispatch reached Quark.
          if (
            !op.taskId &&
            !op.retries &&
            ['NETWORK_UNKNOWN', 'SYSTEM_EXECUTION_ERROR', 'REQUEST_TIMEOUT'].includes(
              op.reason ?? '',
            )
          ) {
            op.retries = 1
            resume(op, Date.now())
          }
        }
        await store.save(record)
      }
      let status: Step['status']
      if (op.status === 'success') status = 'completed'
      else if (op.status === 'outcome_unknown') status = 'unknown'
      else if (op.status === 'paused' || op.status === 'needs_correction') {
        state.pause = pauseInfo(op)
        status = 'paused'
      } else status = op.status
      return {
        state,
        status,
        delayMs: 2000,
        summary: op.failCount || op.failureCount ? 'file_failures' : (op.reason ?? op.status),
      }
    },
  },
]
