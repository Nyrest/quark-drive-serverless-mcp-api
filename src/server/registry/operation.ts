import { z } from 'zod'
import type { Notice } from '../../shared/errors'
import type { Scope } from '../../shared/scopes'
import type { QuarkGateway } from '../quark/gateway'
import type { JobGateway } from '../durable/jobs'
import type { Env } from '../env'
import type { Principal } from './principal'
import type { Confirmations } from './confirmations'
export type ToolName =
  | 'quark_guide'
  | 'quark_account'
  | 'quark_account_disconnect'
  | 'quark_browse'
  | 'quark_files_change'
  | 'quark_rename_read'
  | 'quark_rename'
  | 'quark_organize_read'
  | 'quark_organize'
  | 'quark_album'
  | 'quark_share_read'
  | 'quark_share_write'
  | 'quark_transfers'
  | 'quark_transfers_change'
  | 'quark_ai'
  | 'quark_jobs'
  | 'quark_jobs_change'
export interface OpContext {
  accountKey?: string
  principal: Principal
  quark: QuarkGateway
  db: D1Database
  jobs: JobGateway
  confirmations: Confirmations
  env: Env
  requestId: string
  idempotencyKey?: string
  // Registry commits a conditional local change together with its validated response.
  stageLocal?(
    statement: D1PreparedStatement,
    expected?: number,
    afterReceipt?: D1PreparedStatement,
  ): void
  linkTransfer?(statement: D1PreparedStatement, id: string): Promise<void>
  now(): number
  signal: AbortSignal
  request?: Request
}
export interface OpResult<T> {
  data: T
  notice?: Notice
  nextCursor?: string
}
export type CommitMode = 'local' | 'remote' | 'accepted'
export function commitMode(op: OperationDef, input: Record<string, unknown>): CommitMode {
  return typeof op.commit === 'function' ? op.commit(input) : (op.commit ?? 'remote')
}
export interface OperationDef<
  I extends z.ZodObject = z.ZodObject,
  O extends z.ZodType = z.ZodType,
> {
  id: string
  summary: string
  description: string
  zh?: { summary: string; description: string }
  scope: Scope | 'job'
  input: I
  output: O
  effect: 'read' | 'write' | 'destructive'
  idempotent: boolean
  // Undeclared writes reserve the key first and never repeat an uncertain remote mutation.
  commit?: CommitMode | ((input: Record<string, unknown>) => CommitMode)
  onLostRace?: 'reread'
  resource?: 'transfer' | 'job'
  // conditional: preview decides per call. A summary means ask first, null means run now.
  confirm?: 'token' | 'conditional'
  rest: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; stream?: 'input' | 'output' }
  mcp: { tool: ToolName; action: string } | { restOnly: string }
  // Published files only. Never set this for account data or upstream replies.
  publicOutput?: true
  skill: string[]
  skillOptions?: Record<string, string | { omitted: string }>
  binding?(ctx: OpContext, input: z.output<I>): Promise<unknown>
  preview?(ctx: OpContext, input: z.output<I>): Promise<string | null>
  run(ctx: OpContext, input: z.output<I>): Promise<OpResult<z.output<O>>>
}
export function defineOperation<I extends z.ZodObject, O extends z.ZodType>(
  op: OperationDef<I, O>,
) {
  return op
}
export function wireInput(op: OperationDef) {
  return op.confirm ? op.input.safeExtend({ confirmationId: z.string().optional() }) : op.input
}
export const noticeSchema = z.object({
  kind: z.string(),
  text: z.string(),
  url: z.string().optional(),
})
export function wireOutput(op: OperationDef) {
  return z.object({
    data: op.output,
    notice: noticeSchema.optional(),
    nextCursor: z.string().optional(),
  })
}
