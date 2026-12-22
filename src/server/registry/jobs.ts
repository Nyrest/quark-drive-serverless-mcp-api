import { z } from 'zod'
import { defineOperation } from './operation'
import { publicState } from '../durable/jobs'
export const jobStatus = z.enum(['running', 'paused', 'completed', 'failed', 'unknown'])
export const jobFields = {
  status: jobStatus,
  resumable: z.boolean(),
  pauseReason: z.enum(['reconnect', 'temporary', 'quark', 'needs_choice']).optional(),
  recovery: z.string().optional(),
}
export const resumeJob = defineOperation({
  id: 'jobs.resume',
  scope: 'job',
  effect: 'write',
  idempotent: false,
  summary: 'Resume a paused job',
  description:
    'Use only when resumable is true, with the same permission and connection. Check the drive first for unknown outcomes.',
  zh: {
    summary: '继续已暂停的任务',
    description: '仅在任务可继续时使用原连接和权限。结果未知时，请先检查网盘。',
  },
  input: z.strictObject({ id: z.uuid() }),
  output: z.object({ id: z.uuid(), kind: z.string(), updatedAt: z.number(), ...jobFields }),
  rest: { method: 'POST', path: '/jobs/{id}/resume' },
  mcp: { tool: 'quark_jobs_change', action: 'resume' },
  skill: [],
  async run(ctx, { id }) {
    const job = await ctx.jobs.resume(id, 'public')
    return { data: { id: job.id, kind: job.kind, updatedAt: job.updatedAt, ...publicState(job) } }
  },
})
