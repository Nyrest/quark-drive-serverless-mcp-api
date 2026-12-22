import { z } from 'zod'
import type { JobHandler } from '../../durable/jobs'
import { AppError } from '../../../shared/errors'
import { filesApi } from '../../quark/files'

const move = z.object({
  accountKey: z.string().min(1),
  taskId: z.string().min(1),
  attempt: z.int().nonnegative(),
})
export const jobs: JobHandler[] = [
  {
    kind: 'files.move',
    scope: 'drive.write',
    pause(step) {
      return {
        resumable: true,
        pauseReason: step.summary === 'RECONNECT' ? 'reconnect' : 'temporary',
      }
    },
    async run(ctx, raw) {
      const state = move.parse(raw)
      if (state.attempt >= 60) state.attempt = 0
      let status: unknown
      try {
        status = (await filesApi(ctx.quark, state.accountKey).poll(state.taskId)).status
      } catch (error) {
        const reconnect =
          error instanceof AppError &&
          ['reconnect', 'account_changed', 'not_connected', 'disconnected'].includes(error.code)
        return {
          state,
          status: 'paused',
          summary: reconnect ? 'RECONNECT' : 'move_poll_interrupted',
        }
      }
      state.attempt++
      if (status === 2) return { state, status: 'completed', summary: 'move_completed' }
      if (status === 3) return { state, status: 'failed', summary: 'move_failed' }
      if (state.attempt >= 60) return { state, status: 'paused', summary: 'move_outcome_unknown' }
      return { state, status: 'running', delayMs: 1000 }
    },
  },
]
