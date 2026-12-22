import { AppError } from '../../../shared/errors'
import { seal, unseal } from '../../crypto'
import { publicState, type JobContext, type JobSummary, type Step } from '../../durable/jobs'
import type { FinalisingContext } from '../../durable/job'
import { z } from 'zod'
import type { OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import type { QuarkReply } from '../../quark/gateway'
import { requireData, safeNotice } from '../../quark/envelope'

export const cliOptions = Object.fromEntries(
  ['--verbose', '--session-input', '--raw-query', '--session-id', '--skill-updated'].map((k) => [
    k,
    { omitted: 'CLI display or tracing only' },
  ]),
)

export function clean(text?: string, secrets: string[] = []) {
  if (!text) return text
  if (
    /(?:[?&](?:pwd|signature|token|auth_key|expires)=|(?:stoken|passcode|share_fid_token)\s*[:=])/i.test(
      text,
    )
  )
    return '[redacted]'
  return secrets.some((s) => s && (text.includes(s) || text.includes(encodeURIComponent(s))))
    ? '[redacted]'
    : text
}

export function shareData<T>(reply: QuarkReply<T>, secrets: string[] = []) {
  const { body } = reply
  try {
    return requireData(
      body.errno ? { ...reply, accepted: false, body: { ...body, status: -1 } } : reply,
    )
  } catch (e) {
    if (e instanceof AppError) {
      e.options.notice = safeNotice(body, secrets)
      const message = clean(body.agent_msg || body.error_info, secrets)
      if (e.options.upstream && message) e.options.upstream.message = message
    }
    throw e
  }
}
export const jobFields = {
  status: z.enum(['running', 'paused', 'completed', 'failed', 'unknown']),
  resumable: z.boolean(),
  pauseReason: z.enum(['reconnect', 'temporary', 'quark', 'needs_choice']).optional(),
  recovery: z.string().optional(),
}
export function view(job: JobSummary) {
  const state = publicState(job)
  return {
    jobId: job.id,
    ...state,
    recovery:
      job.recovery ??
      state.recovery ??
      (state.status === 'paused' && state.resumable
        ? state.pauseReason === 'quark'
          ? 'Check the paused task in Quark, then resume polling. 请检查夸克中的暂停任务，再恢复查询。'
          : 'Reconnect the original drive and resume this job. 请重新连接原网盘并继续此任务。'
        : undefined),
  }
}

// For consequential requests the gateway only raises these before dispatch
// (or after a proved refusal). Never allow an unfamiliar error to resend one.
export function beforeDispatch(error: unknown) {
  return error instanceof AppError &&
    ['account_changed', 'not_connected', 'disconnected', 'reconnect'].includes(error.code)
    ? error.code
    : undefined
}
export interface Finalising {
  finalising?: { failures: number; cipher?: string }
}
function encryptResult(ctx: JobContext, value: unknown) {
  return seal(
    ctx.env.BETTER_AUTH_SECRET,
    'share-assistant-result',
    JSON.stringify([owner(ctx.principal), ctx.id]),
    JSON.stringify(value),
  )
}
async function decryptResult<T>(
  ctx: Pick<JobContext, 'env' | 'principal' | 'id'>,
  cipher: string,
): Promise<T> {
  return JSON.parse(
    await unseal(
      ctx.env.BETTER_AUTH_SECRET,
      'share-assistant-result',
      JSON.stringify([owner(ctx.principal), ctx.id]),
      cipher,
    ),
  )
}
// A failed publication can only re-enter this local step. The staged state
// contains neither a submission nor instructions to poll the remote task.
export async function finalise<T extends { outcome: string }>(
  ctx: FinalisingContext,
  state: Finalising,
  finished: (value: T) => Step,
  value?: T,
): Promise<Step> {
  const store = ctx.finalisation
  const pending = state.finalising ?? { failures: 0 }
  const retry = { ...state, finalising: pending }
  if (value) {
    const cipher = await encryptResult(ctx, value)
    if (store) await store.stage(retry, cipher)
    else pending.cipher = cipher
    return commit(value, cipher)
  }
  try {
    // The D1 transaction may have committed before the journal acknowledged it.
    const committed = await terminal<T>(ctx)
    if (committed) return finished(committed)
    const cipher = pending.cipher ?? (await store?.read())
    if (!cipher) throw new AppError('internal')
    return commit(await decryptResult<T>(ctx, cipher), cipher)
  } catch {
    return backoff()
  }
  async function commit(result: T, cipher: string) {
    try {
      return finished(await publish(ctx, result, cipher))
    } catch {
      return backoff()
    }
  }
  function backoff(): Step {
    const delayMs = Math.min(300000, 2000 * 2 ** Math.min(8, pending.failures++))
    return { status: 'running', summary: 'finalising', delayMs, state: retry }
  }
}
// Keep long answers and partial outcomes out of job listings and below D1's row size.
export async function publish<T extends { outcome: string }>(
  ctx: FinalisingContext,
  value: T,
  encrypted?: string,
): Promise<T> {
  const previous = await savedResult<T>(ctx)
  if (previous && previous.result.outcome !== 'paused') return previous.result
  const principal = owner(ctx.principal)
  const cipher = encrypted ?? (await encryptResult(ctx, value))
  const db = ctx.env.DB
  // An existing terminal first chunk is never deleted. Replace only the exact
  // paused snapshot we read. A concurrent winner makes INSERT fail atomically.
  const statements: D1PreparedStatement[] = []
  if (previous)
    statements.push(
      db
        .prepare(
          'DELETE FROM share_assistant_results WHERE job_id=? AND principal=? AND (SELECT payload FROM share_assistant_results WHERE job_id=? AND principal=? AND part=0)=?',
        )
        .bind(ctx.id, principal, ctx.id, principal, previous.first),
    )
  for (let i = 0; i < cipher.length; i += 100000) {
    statements.push(
      db
        .prepare('INSERT INTO share_assistant_results VALUES(?,?,?,?)')
        .bind(ctx.id, principal, i, cipher.slice(i, i + 100000)),
    )
  }
  if (value.outcome !== 'paused') {
    statements.push(
      db
        .prepare('UPDATE share_incremental SET active_job=NULL WHERE active_job=? AND claimed_by=?')
        .bind(ctx.id, principal),
      db
        .prepare('UPDATE job_starts SET pending=NULL WHERE principal=? AND id=?')
        .bind(principal, ctx.id),
    )
    const status =
      value.outcome === 'completed' || value.outcome === 'failed' ? value.outcome : 'unknown'
    if (ctx.finalisation) statements.push(ctx.finalisation.receipt(status, value.outcome))
  }
  try {
    await db.batch(statements)
    return value
  } catch (error) {
    const winner = await savedResult<T>(ctx)
    if (winner && winner.result.outcome !== 'paused') return winner.result
    throw error
  }
}
async function savedResult<T>(ctx: Pick<JobContext, 'env' | 'principal' | 'id'>) {
  const principal = owner(ctx.principal)
  const jobId = ctx.id
  const rows = await ctx.env.DB.prepare(
    'SELECT payload FROM share_assistant_results WHERE job_id=? AND principal=? ORDER BY part',
  )
    .bind(jobId, principal)
    .all<{ payload: string }>()
  if (!rows.results.length) return
  const result = await decryptResult<T>(ctx, rows.results.map((r) => r.payload).join(''))
  return { first: rows.results[0].payload, result }
}
export async function terminal<T extends { outcome: string }>(ctx: JobContext) {
  const saved = await savedResult<T>(ctx)
  if (saved && saved.result.outcome !== 'paused') return saved.result
}
export async function readResult<T extends { outcome: string }>(
  ctx: OpContext,
  jobId: string,
  kind: string,
) {
  const job = await ctx.jobs.get(jobId)
  if (job.kind !== kind) throw new AppError('not_found')
  const result = (await savedResult<T>({ ...ctx, id: jobId }))?.result
  if (result && result.outcome !== 'paused') {
    const status =
      result.outcome === 'completed'
        ? ('completed' as const)
        : result.outcome === 'failed'
          ? ('failed' as const)
          : ('unknown' as const)
    return {
      job: {
        ...job,
        status,
        resumable: false,
        pauseReason: undefined,
        recovery: status === job.status ? job.recovery : undefined,
      },
      result,
    }
  }
  return { job, result: job.pauseReason === 'quark' ? result : undefined }
}
