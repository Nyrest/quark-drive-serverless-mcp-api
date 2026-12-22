import { AppError, type ErrorCode, type ErrorOptions } from '../../shared/errors'
export type Rpc<T> =
  { value: T } | { failure: { code: ErrorCode; message: string; options: ErrorOptions } }
export function unwrap<T>(r: Rpc<T>): T {
  if ('failure' in r) throw new AppError(r.failure.code, r.failure.message, r.failure.options)
  return r.value
}
export interface AccountStatus {
  phase: 'disconnected' | 'waiting' | 'connected' | 'expired' | 'failed' | 'reauthorize'
  lastError?: string | null
  upstreamCode?: number | null
  generation: number
  expiresAt: number | null
  nextRefreshAt: number | null
  lastSuccessAt: number | null
}
export type Fields = Record<string, string | number | boolean | null | undefined>
export interface RequestSpec {
  accountKey?: string
  transportRetry?: boolean
  method: 'GET' | 'POST'
  path: string
  agentId?: string
  query?: Fields
  body?: Record<string, unknown>
  queryMode?: 'file' | 'share' | 'download' | 'organize' | 'account'
  timeoutMs?: number
}
export interface Envelope<T = unknown> {
  status?: number
  data?: T
  errno?: number
  error_info?: string
  errorInfo?: string
  agent_msg?: string
  req_id?: string
  reqId?: string
  metadata?: Record<string, unknown>
  member_hint?: string
}
export interface QuarkReply<T = unknown> {
  httpStatus: number
  body: Envelope<T>
  accepted: boolean
  authError: boolean
}
export interface QuarkGateway {
  status(): Promise<AccountStatus>
  request<T = unknown>(spec: RequestSpec): Promise<QuarkReply<T>>
  accountKey(): Promise<string>
  prepareUpload(
    options?: AccountOptions,
  ): Promise<{ generation: number; seed1: string; reservation: string; expiresAt: number }>
  uploadPre(
    reservation: string,
    body: Record<string, unknown>,
    options?: AccountOptions,
  ): Promise<QuarkReply>
  downloadHeaders(
    options?: AccountOptions,
  ): Promise<{ generation: number; headers: Record<string, string> }>
  stream(url: string, options?: StreamOptions): Promise<Response>
}
export interface AccountOptions {
  accountKey?: string
}
export interface StreamOptions extends AccountOptions {
  range?: string
  ifRange?: string
  signal?: AbortSignal
}
