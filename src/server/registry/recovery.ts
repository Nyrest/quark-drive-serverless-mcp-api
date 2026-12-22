import { AppError, type ErrorOptions } from '../../shared/errors'
import { canonical, sha256, seal, unseal } from '../crypto'
import { owner } from './principal'
import {
  commitMode,
  type OpContext,
  type OperationDef,
  type OpResult,
  wireOutput,
} from './operation'

type Existing = NonNullable<ErrorOptions['existing']>
type Start = { kind: string; state: unknown; id: string }
function conflict(existing?: Existing) {
  return new AppError(
    'conflict',
    undefined,
    existing
      ? { existing, recovery: `Check this ${existing.kind} instead of sending the request again.` }
      : {},
  )
}

export async function recovery(
  op: OperationDef,
  ctx: OpContext,
  input: Record<string, unknown>,
  key?: string,
) {
  const mode = commitMode(op, input)
  const local = mode === 'local'
  const ids = [owner(ctx.principal), op.id, key]
  const aad = canonical(ids)
  const secret = ctx.env.BETTER_AUTH_SECRET
  const digest = key ? await sha256(canonical(input)) : ''
  const lookup = 'principal=? AND operation=? AND key=?'
  const db = ctx.db
  const who = owner(ctx.principal)
  const reserve = (id?: string) =>
    db
      .prepare(
        'INSERT INTO idempotency(principal,operation,key,digest,created_at,transfer_id) VALUES(?,?,?,?,?,?)',
      )
      .bind(...ids, digest, ctx.now(), id ?? null)
  const transferId =
    op.resource === 'transfer' && typeof input.id === 'string' ? input.id : undefined
  async function owned(id?: string | null): Promise<Existing | undefined> {
    if (op.resource === 'job' && typeof input.jobId === 'string') {
      const job = await ctx.jobs.get(input.jobId).catch(() => null)
      if (job) return { kind: 'job', id: job.id }
    }
    if (
      id &&
      (await db.prepare('SELECT 1 FROM transfers WHERE principal=? AND id=?').bind(who, id).first())
    )
      return { kind: 'transfer', id }
  }
  async function dispatch(start: Start) {
    try {
      await ctx.jobs.start(start.kind, start.state, start.id)
    } catch {
      // A lost RPC reply is safe to reconcile against this exact object.
      try {
        await ctx.jobs.start(start.kind, start.state, start.id)
      } catch {
        throw conflict({ kind: 'job', id: start.id })
      }
    }
    await db
      .prepare('UPDATE job_starts SET pending=NULL WHERE principal=? AND id=?')
      .bind(who, start.id)
      .run()
      .catch(() => undefined)
  }
  async function replay() {
    const row = await db
      .prepare(
        `SELECT digest,i.result,transfer_id,j.id,j.pending,j.result AS answer FROM idempotency i LEFT JOIN job_starts j USING(principal,operation,key) WHERE i.principal=? AND i.operation=? AND i.key=?`,
      )
      .bind(...ids)
      .first<{
        digest: string
        result: string | null
        transfer_id: string | null
        id: string | null
        pending: string | null
        answer: string | null
      }>()
    if (!row) return
    const cipher = row.result ?? row.answer
    if (row.digest !== digest || !cipher)
      throw conflict(row.id ? { kind: 'job', id: row.id } : await owned(row.transfer_id))
    if (row.pending && row.id) {
      const start: Start = JSON.parse(
        await unseal(secret, 'job-start', canonical([who, row.id]), row.pending),
      )
      await dispatch(start)
    }
    return JSON.parse(await unseal(secret, 'idempotency', aad, cipher)) as OpResult<unknown>
  }

  async function prepare() {
    if (key) {
      const saved = await replay()
      if (saved) return saved
      if (!local) {
        try {
          await reserve((await owned(transferId))?.id).run()
        } catch (error) {
          const saved = await replay()
          if (saved) return saved
          throw error
        }
      }
    }
  }
  async function release() {
    if (key && !local)
      await db
        .prepare(`DELETE FROM idempotency WHERE ${lookup}`)
        .bind(...ids)
        .run()
  }
  async function perform(context = ctx, reread = true): Promise<OpResult<unknown>> {
    let staged:
      | { statement: D1PreparedStatement; expected: number; afterReceipt?: D1PreparedStatement }
      | undefined
    let start: Start | undefined
    const run: OpContext = { ...context }
    if (key && local)
      run.stageLocal = (statement, expected = 1, afterReceipt) => {
        if (staged) throw new AppError('internal')
        staged = { statement, expected, afterReceipt }
      }
    if (key && !local)
      run.linkTransfer = async (statement, id) => {
        await db.batch([
          statement,
          db.prepare(`UPDATE idempotency SET transfer_id=? WHERE ${lookup}`).bind(id, ...ids),
        ])
      }
    // Validate and persist the exact receipt and encrypted input before scheduling.
    if (key || mode === 'accepted')
      run.jobs = {
        ...ctx.jobs,
        async start(kind, state, id = crypto.randomUUID()) {
          if (start) throw new AppError('internal')
          start = { id, kind, state }
          return { id, kind, status: 'running', resumable: false, updatedAt: ctx.now() }
        },
      }
    let result: OpResult<unknown>
    try {
      result = wireOutput(op).parse(await op.run(run, input))
    } catch (error) {
      if (error instanceof AppError && error.code === 'conflict' && !error.options.existing) {
        const existing = await owned(transferId)
        if (existing) throw conflict(existing)
      }
      throw error
    }
    if (!key && !start) return result
    const encrypted = await seal(secret, 'idempotency', aad, JSON.stringify(result))
    const data = result.data as { jobId?: string }
    const recordId = op.resource === 'transfer' ? (transferId ?? data?.jobId) : undefined
    const writes: D1PreparedStatement[] = key && local ? [reserve(recordId)] : []
    if (start) {
      const pending = await seal(
        secret,
        'job-start',
        canonical([who, start.id]),
        JSON.stringify(start),
      )
      writes.push(
        db
          .prepare(
            'INSERT INTO job_starts(id,principal,operation,key,result,pending) VALUES(?,?,?,?,?,?)',
          )
          .bind(start.id, who, op.id, key ?? null, encrypted, pending),
      )
    } else {
      if (staged) writes.push(staged.statement)
      const update = `UPDATE idempotency SET result=? WHERE ${lookup}`
      writes.push(
        staged
          ? db.prepare(`${update} AND changes()=?`).bind(encrypted, ...ids, staged.expected)
          : db.prepare(update).bind(encrypted, ...ids),
      )
      if (staged?.afterReceipt) writes.push(staged.afterReceipt)
      if (staged)
        writes.push(
          db.prepare(`DELETE FROM idempotency WHERE ${lookup} AND result IS NULL`).bind(...ids),
        )
    }
    try {
      const saved = await db.batch(writes)
      if (staged && !saved[2].meta.changes) {
        // The conditional update lost a race. Re-read state to classify it.
        if (reread && op.onLostRace === 'reread') return perform(context, false)
        throw conflict(await owned(transferId))
      }
    } catch (error) {
      if (key) {
        const saved = await replay().catch((e) => {
          if (local || !(e instanceof AppError) || e.options.existing) throw e
          return undefined
        })
        if (saved) return saved
      }
      if (start && !local) {
        // The move is already accepted. Only retry the local receipt, never the move.
        await db.batch(writes)
      } else throw error
    }
    if (start) await dispatch(start)
    return result
  }

  return { prepare, release, perform }
}
