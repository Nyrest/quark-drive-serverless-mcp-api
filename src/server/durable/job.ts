import { DurableObject } from 'cloudflare:workers'
import { canonical, unseal } from '../crypto'
import { AppError } from '../../shared/errors'
import type { Env } from '../env'
import { owner, type Principal } from '../registry/principal'
import { quarkGateway } from './account'
import { handlers } from './handlers'
import {
  publicState,
  type JobContext,
  type JobGateway,
  type JobStatus,
  type JobSummary,
} from './jobs'
// Opt-in write-ahead checkpoint for handlers that atomically publish a result
// and a job receipt. Only the handler knows how to interpret the sealed data.
export type FinalisingContext = JobContext & {
  finalisation?: {
    stage(state: unknown, payload: string): Promise<void>
    read(): Promise<string>
    receipt(status: JobStatus, summary: string): D1PreparedStatement
  }
}
interface Journal {
  info: JobSummary
  principal: Principal
  state: unknown
  step: number
  pending: boolean
  due: number
  parts?: number
}
function view(info: JobSummary): JobSummary {
  const { id, kind, updatedAt, summary } = info
  return { id, kind, updatedAt, ...(summary != null ? { summary } : {}), ...publicState(info) }
}
export class JobObject extends DurableObject<Env> {
  private readonly handlers = handlers
  private receipt(j: Journal, info = j.info) {
    const { id, kind, status, updatedAt, summary } = info
    return this.env.DB.prepare(
      `INSERT INTO jobs(id,principal,kind,status,created_at,updated_at,summary,resumable,pause_reason) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at,summary=excluded.summary,resumable=excluded.resumable,pause_reason=excluded.pause_reason WHERE jobs.principal=excluded.principal AND jobs.updated_at<=excluded.updated_at AND jobs.status NOT IN ('completed','unknown')`,
    ).bind(
      id,
      owner(j.principal),
      kind,
      status,
      updatedAt,
      updatedAt,
      summary ?? null,
      Number(!!info.resumable),
      info.pauseReason ?? null,
    )
  }
  private async publish(j: Journal) {
    await this.receipt(j).run()
  }
  private finalisation(j: Journal): NonNullable<FinalisingContext['finalisation']> {
    return {
      stage: async (state, payload) => {
        // The payload can exceed the per-key limit. Persist every part and
        // the retry alarm before starting any external database transaction.
        j.parts = Math.ceil(payload.length / 100000)
        j.state = state
        j.info.summary = 'finalising'
        j.info.updatedAt = Date.now()
        j.due = j.info.updatedAt + 2000
        await this.ctx.storage.transaction(async (tx) => {
          for (let i = 0; i < payload.length; i += 100000)
            await tx.put(`final:${i}`, payload.slice(i, i + 100000))
          await tx.put('journal', j)
          await tx.setAlarm(j.due)
        })
      },
      read: async () => {
        const chunks: string[] = []
        for (let i = 0; i < (j.parts ?? 0); i++) {
          const part = await this.ctx.storage.get<string>(`final:${i * 100000}`)
          if (!part) throw new AppError('internal')
          chunks.push(part)
        }
        return chunks.join('')
      },
      receipt: (status, summary) =>
        this.receipt(j, { ...j.info, status, summary, updatedAt: Date.now(), resumable: false }),
    }
  }
  async start(id: string, kind: string, state: unknown, principal: Principal) {
    if (!this.handlers.some((h) => h.kind === kind)) throw new AppError('not_implemented')
    const now = Date.now()
    const j: Journal = {
      info: { id, kind, status: 'running', resumable: false, updatedAt: now },
      principal,
      state,
      step: 0,
      pending: false,
      due: now + 100,
    }
    const saved = await this.ctx.storage.transaction(async (tx) => {
      const existing = await tx.get<Journal>('journal')
      if (existing) {
        if (
          existing.info.id !== id ||
          existing.info.kind !== kind ||
          owner(existing.principal) !== owner(principal)
        )
          throw new AppError('conflict')
        return existing
      }
      await tx.put('journal', j)
      await tx.setAlarm(j.due)
      return j
    })
    // The journal and alarm are authoritative. The alarm and reads repair the list.
    await this.publish(saved).catch(() => undefined)
    return view(saved.info)
  }
  async inspect(principal: Principal) {
    const j = await this.ctx.storage.get<Journal>('journal')
    if (!j || owner(j.principal) !== owner(principal)) return null
    await this.publish(j).catch(() => undefined)
    return view(j.info)
  }
  async resumeAccess(principal: Principal) {
    const j = await this.ctx.storage.get<Journal>('journal')
    if (!j || owner(j.principal) !== owner(principal)) return 'not_found' as const
    const handler = this.handlers.find((h) => h.kind === j.info.kind)
    if (!handler?.scope) return 'job_not_resumable' as const
    if (!principal.scopes.has(handler.scope) || !j.principal.scopes.has(handler.scope))
      return 'forbidden' as const
    return null
  }
  async resume(principal: Principal, mode?: 'public') {
    const job = await this.ctx.storage.transaction(async (tx) => {
      const j = await tx.get<Journal>('journal')
      if (!j || owner(j.principal) !== owner(principal)) return null
      if (mode === 'public') {
        const handler = this.handlers.find((h) => h.kind === j.info.kind)
        if (
          !handler?.scope ||
          !principal.scopes.has(handler.scope) ||
          !j.principal.scopes.has(handler.scope) ||
          j.info.status !== 'paused' ||
          !j.info.resumable ||
          j.pending ||
          !handler.pause?.({ state: j.state, status: 'paused', summary: j.info.summary }).resumable
        )
          return false
      }
      if (j.info.status === 'paused' || j.info.status === 'failed') {
        j.due = Date.now() + 100
        j.info.status = 'running'
        j.info.resumable = false
        delete j.info.pauseReason
        delete j.info.summary
        j.info.updatedAt = Date.now()
        await tx.put('journal', j)
        await tx.setAlarm(j.due)
      }
      return j
    })
    if (job) await this.publish(job).catch(() => undefined)
    if (job === false) return false as const
    return job ? view(job.info) : undefined
  }
  async alarm() {
    const j = await this.ctx.storage.get<Journal>('journal')
    if (!j) return
    if (j.info.status !== 'running') return this.publish(j)
    if (j.due > Date.now()) {
      await this.ctx.storage.setAlarm(j.due)
      return
    }
    const handler = this.handlers.find((h) => h.kind === j.info.kind)
    const replay = j.pending
    j.pending = true
    await this.ctx.storage.put('journal', j)
    try {
      if (!handler) throw new AppError('not_implemented')
      const context: FinalisingContext = {
        env: this.env,
        quark: quarkGateway(this.env),
        principal: j.principal,
        id: j.info.id,
        step: j.step,
        replay,
        finalisation: this.finalisation(j),
      }
      const result = await handler.run(context, j.state)
      const pause = result.status === 'paused' ? handler.pause?.(result) : undefined
      j.info.status = result.status
      j.info.resumable = !!(
        handler.scope &&
        pause?.resumable &&
        pause.pauseReason !== 'needs_choice'
      )
      if (result.status === 'paused') j.info.pauseReason = pause?.pauseReason ?? 'temporary'
      else delete j.info.pauseReason
      j.info.summary = result.summary
      j.state = result.state
      j.step++
      j.pending = false
      j.due = Date.now() + Math.max(100, result.delayMs ?? 2000)
    } catch {
      // An interrupted step may already have reached the drive.
      j.info.status = 'unknown'
      j.info.resumable = false
      j.info.summary = 'step_failed'
    }
    j.info.updatedAt = Date.now()
    const clear = j.info.status === 'running' ? 0 : (j.parts ?? 0)
    if (clear) delete j.parts
    await this.ctx.storage.transaction(async (tx) => {
      for (let i = 0; i < clear; i++) await tx.delete(`final:${i * 100000}`)
      await tx.put('journal', j)
      if (j.info.status === 'running') await tx.setAlarm(j.due)
      else if (clear) await tx.deleteAlarm()
    })
    // A staged terminal receipt was committed with its result. While retrying,
    // D1 may still be unavailable and the durable alarm is authoritative.
    if (!clear || j.info.status === 'paused')
      await this.publish(j).catch((error) => {
        if (!j.parts) throw error
      })
  }
}
const columns =
  'id,kind,status,updated_at AS updatedAt,summary,resumable,pause_reason AS pauseReason'
export function jobGateway(env: Env, p: Principal): JobGateway {
  return {
    async start(kind, state, id = crypto.randomUUID()) {
      return env.JOBS.getByName(id).start(id, kind, state, p)
    },
    async get(id) {
      const current = await env.JOBS.getByName(id).inspect(p)
      if (current) return current
      // A start receipt may have committed just before a lost RPC. Recover
      // only the owner's encrypted request, always on the originally named object.
      const who = owner(p)
      const pending = await env.DB.prepare(
        'SELECT pending FROM job_starts WHERE principal=? AND id=?',
      )
        .bind(who, id)
        .first<string>('pending')
      if (pending) {
        const start = JSON.parse(
          await unseal(env.BETTER_AUTH_SECRET, 'job-start', canonical([who, id]), pending),
        )
        return env.JOBS.getByName(id).start(id, start.kind, start.state, p)
      }
      const job = await env.DB.prepare(`SELECT ${columns} FROM jobs WHERE principal=? AND id=?`)
        .bind(owner(p), id)
        .first<JobSummary>()
      if (!job) throw new AppError('not_found')
      return view(job)
    },
    async checkResumeScope(id) {
      const error = await env.JOBS.getByName(id).resumeAccess(p)
      if (error)
        throw new AppError(
          error,
          undefined,
          error === 'job_not_resumable' ? { existing: { kind: 'job', id } } : {},
        )
    },
    async resume(id, mode) {
      const info = await env.JOBS.getByName(id).resume(p, mode)
      if (info === false)
        throw new AppError('job_not_resumable', undefined, { existing: { kind: 'job', id } })
      if (!info) throw new AppError('not_found')
      return info
    },
    async list(limit = 50, before) {
      return (
        await env.DB.prepare(
          'SELECT ' +
            columns +
            ' FROM jobs WHERE principal=? AND (updated_at,id)<(?,?) ORDER BY updated_at DESC,id DESC LIMIT ?',
        )
          .bind(
            owner(p),
            before?.updatedAt ?? Number.MAX_SAFE_INTEGER,
            before?.id ?? '',
            Math.min(100, Math.max(1, limit)),
          )
          .all<JobSummary>()
      ).results.map(view)
    },
  }
}
