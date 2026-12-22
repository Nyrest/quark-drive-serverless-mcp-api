import type { Scope } from '../../shared/scopes'
import type { Env } from '../env'
import type { QuarkGateway } from '../quark/gateway'
import type { Principal } from '../registry/principal'
export type JobStatus = 'running' | 'paused' | 'failed' | 'completed' | 'unknown'
export type PauseReason = 'reconnect' | 'temporary' | 'quark' | 'needs_choice'
export interface JobPause {
  resumable: boolean
  pauseReason: PauseReason
}
export interface JobSummary {
  id: string
  kind: string
  status: JobStatus
  resumable: boolean
  pauseReason?: PauseReason
  recovery?: string
  updatedAt: number
  summary?: string
}
export interface Step {
  state: unknown
  status: JobStatus
  summary?: string
  delayMs?: number
}
export interface JobContext {
  env: Env
  quark: QuarkGateway
  principal: Principal
  id: string
  step: number
  replay: boolean
}
export interface JobHandler {
  kind: string
  // Only opt in when the next step is provably unsent or polls an accepted task.
  scope?: Scope
  pause?(step: Step): JobPause
  run(ctx: JobContext, state: unknown): Promise<Step>
}
export interface JobGateway {
  start(kind: string, state: unknown, reservedId?: string): Promise<JobSummary>
  get(id: string): Promise<JobSummary>
  checkResumeScope(id: string): Promise<void>
  resume(id: string, mode?: 'public'): Promise<JobSummary>
  list(limit?: number, before?: Pick<JobSummary, 'updatedAt' | 'id'>): Promise<JobSummary[]>
}

export const unknownRecovery =
  'Check your drive first. The outcome is unknown. Do not send the request again.'
export function publicState(info: JobSummary) {
  if (info.status === 'unknown')
    return { status: info.status, resumable: false, recovery: unknownRecovery }
  if (info.status === 'paused')
    return {
      status: info.status,
      resumable: !!info.resumable,
      pauseReason: info.pauseReason ?? ('temporary' as const),
    }
  return { status: info.status, resumable: false }
}
