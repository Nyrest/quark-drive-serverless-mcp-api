import { z } from 'zod'
import { AppError, type Notice } from '../../../shared/errors'
import { seal, unseal } from '../../crypto'
import type { OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import { serviceOrigin } from '../guide'

export const bytes = z.number().int().nonnegative()
export const fid = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s/?#&=]+$/)
export const identity = z.strictObject({ id: z.uuid() })
const recordFields = z.object({
  id: z.uuid(),
  direction: z.enum(['upload', 'download']),
  name: z.string(),
  size: bytes,
  transferred: bytes,
  current: bytes.optional(),
  total: bytes.optional(),
  percent: bytes.optional(),
  status: z.enum([
    'pending',
    'hashing',
    'uploading',
    'post_hashing',
    'downloading',
    'publishing',
    'paused',
    'failed',
    'cancelled',
    'success',
    'completed',
    'skipped',
  ]),
  directory: z.boolean(),
  parentId: z.uuid().optional(),
  replaces: z.uuid().optional(),
  parentFid: fid.optional(),
  sourceName: z.string().optional(),
  fullPath: z.string().optional(),
  destination: z.string().optional(),
  fid: fid.optional(),
  strategy: z.enum(['form', 'prepositive', 'postattribute']).optional(),
  partSize: bytes.optional(),
  attempt: z.uuid().optional(),
  restart: z.literal('discarded').optional(),
  reported: z.boolean().optional(),
  instant: z.boolean().optional(),
  mtimeMs: bytes.optional(),
  errorCode: z.string().optional(),
  recovery: z.enum(['reconcile', 'inspect_destination']).optional(),
  createdAt: bytes,
  updatedAt: bytes,
})
export const record = recordFields.overwrite((value) => ({
  ...value,
  current: value.transferred,
  total: value.size,
  percent: value.size
    ? Math.round((value.transferred / value.size) * 100)
    : value.status === 'success' || value.status === 'completed'
      ? 100
      : 0,
}))
export type Transfer = z.output<typeof record>
export type Secret = {
  accountKey: string
  agentId?: string
  mime?: string
  task?: string
  headers?: Record<string, string>
  challenge?: {
    job: string
    size: number
    id: string
    reservation: string
    generation: number
    seed1: string
    expiresAt: number
  }
  digests?: { md5: string; sha1: string }
  rereported?: boolean
  finishing?: boolean
  resumed?: boolean
  notice?: Notice
  sourceUpdatedAt?: number
}
export interface Job {
  r: Transfer
  s: Secret
  save: () => Promise<void>
}
type Row = {
  id: string
  principal: string
  details: string
  state: string
  download_identity: string | null
  status: Transfer['status']
  transferred: number
  progress_at: number | null
  updated_at: number
}
function project(row: Row) {
  return record.parse({
    ...JSON.parse(row.details),
    status: row.status,
    transferred: row.transferred,
    updatedAt: row.updated_at,
  })
}
const selection =
  'SELECT id,principal,details,status,transferred,progress_at,updated_at FROM transfers'
type Access = Pick<OpContext, 'db' | 'principal' | 'now' | 'stageLocal'>
function partition(ctx: Access) {
  return ctx.principal.kind === 'session' ? null : owner(ctx.principal)
}
async function load(ctx: Access, id: string, secret = false) {
  const who = partition(ctx)
  const row = await ctx.db
    .prepare(
      (secret ? 'SELECT * FROM transfers' : selection) +
        ' WHERE id=? AND (? IS NULL OR principal=?)',
    )
    .bind(id, who, who)
    .first<Row>()
  if (!row) throw new AppError('not_found')
  return row
}
export async function get(ctx: Access, id: string) {
  return project(await load(ctx, id))
}
export const filters = z.strictObject({
  direction: record.shape.direction.optional(),
  state: z
    .string()
    .toLowerCase()
    .pipe(record.shape.status)
    .optional()
    .describe('Case-insensitive. Returned states are lowercase.'),
  limit: z.coerce.number().int().min(1).max(20).optional(),
  cursor: z
    .string()
    .regex(/^\d+:[a-f0-9-]{36}$/)
    .optional(),
})
export async function list(ctx: Access, input: z.output<typeof filters>) {
  const { direction = null, state = null, limit = 20, cursor } = input
  const [time, id] = cursor?.split(':') ?? [Number.MAX_SAFE_INTEGER, '']
  const who = partition(ctx)
  const where =
    ' WHERE (? IS NULL OR principal=?) AND (? IS NULL OR direction=?) AND (? IS NULL OR status=?)'
  const args = [who, who, direction, direction, state, state]
  const totalCount = await ctx.db
    .prepare(`SELECT count(*) AS n FROM transfers${where}`)
    .bind(...args)
    .first<number>('n')
  const rows = await ctx.db
    .prepare(
      `${selection}${where} AND (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?`,
    )
    .bind(...args, Number(time), id, limit + 1)
    .all<Row>()
  const items = rows.results.slice(0, limit).map(project)
  const last = items.at(-1)
  return {
    data: { items, totalCount: totalCount ?? 0 },
    nextCursor: rows.results.length > limit && last ? `${last.createdAt}:${last.id}` : undefined,
  }
}
async function receipt(ctx: OpContext, r: Transfer) {
  const file = r.direction === 'upload' && !r.directory ? ' --file PATH' : ''
  const origin = await serviceOrigin(ctx)
  // Apps cache tool lists, so tell agents that cannot see quark_guide where the script is.
  const help = origin
    ? ` # Script missing? Call quark_guide, or unzip ${origin}/skill/quark-drive.zip and read SKILL.md`
    : ''
  return {
    jobId: r.id,
    record: r,
    command: `python scripts/quark_drive.py resume ${r.id}${file}${help}`,
  }
}
export async function replacement(ctx: OpContext, replaces: string) {
  const row = await ctx.db
    .prepare(`${selection} WHERE principal=? AND json_extract(details,'$.replaces')=?`)
    .bind(owner(ctx.principal), replaces)
    .first<Row>()
  return row ? receipt(ctx, project(row)) : undefined
}
export async function insert(ctx: OpContext, r: Transfer, s: Secret) {
  const principal = owner(ctx.principal)
  const cipher = await seal(
    ctx.env.BETTER_AUTH_SECRET,
    'transfer',
    `${principal}:${r.id}`,
    JSON.stringify(s),
  )
  const statement = ctx.db
    .prepare(
      'INSERT INTO transfers(id,principal,direction,name,status,size,created_at,updated_at,details,state) VALUES(?,?,?,?,?,?,?,?,?,?)' +
        (r.replaces ? ' ON CONFLICT DO NOTHING' : ''),
    )
    .bind(
      r.id,
      principal,
      r.direction,
      r.name,
      r.status,
      r.size,
      r.createdAt,
      r.updatedAt,
      JSON.stringify(r),
      cipher,
    )
  if (ctx.stageLocal) ctx.stageLocal(statement)
  else if (ctx.linkTransfer) await ctx.linkTransfer(statement, r.id)
  else if (!(await statement.run()).meta.changes) {
    const winner = r.replaces && (await replacement(ctx, r.replaces))
    if (!winner) throw new AppError('conflict')
    return winner
  }
  return receipt(ctx, r)
}
export async function secretFor(ctx: OpContext, id: string) {
  const row = await load(ctx, id, true)
  const s: Secret = JSON.parse(
    await unseal(ctx.env.BETTER_AUTH_SECRET, 'transfer', `${row.principal}:${id}`, row.state),
  )
  if (!s.accountKey || s.accountKey !== (await ctx.quark.accountKey()))
    throw new AppError('account_changed')
  return {
    r: project(row),
    s,
    principal: row.principal,
    downloadIdentity: row.download_identity,
    progressAt: row.progress_at,
  }
}
// D1 single-writer lease. Never hold a SQL transaction across an upstream call.
// Persist uncertain intent before calling pre/finish, even if the client goes away.
export async function locked<T>(ctx: OpContext, id: string, work: (job: Job) => Promise<T>) {
  const lease = crypto.randomUUID()
  const who = partition(ctx)
  const row = await ctx.db
    .prepare(
      'UPDATE transfers SET lease=?,lease_until=? WHERE id=? AND (? IS NULL OR principal=?) AND lease_until<=? RETURNING *',
    )
    .bind(lease, ctx.now() + 300000, id, who, who, ctx.now())
    .first<Row>()
  if (!row) {
    await get(ctx, id)
    throw new AppError('conflict', undefined, { retryable: true })
  }
  try {
    const r = project(row)
    const aad = `${row.principal}:${id}`
    const s: Secret = JSON.parse(
      await unseal(ctx.env.BETTER_AUTH_SECRET, 'transfer', aad, row.state),
    )
    if (!s.accountKey) throw new AppError('account_changed')
    async function save() {
      r.updatedAt = ctx.now()
      Object.assign(r, record.parse(r))
      const cipher = await seal(ctx.env.BETTER_AUTH_SECRET, 'transfer', aad, JSON.stringify(s))
      const saved = await ctx.db
        .prepare(
          'UPDATE transfers SET state=?,details=?,status=?,transferred=?,updated_at=?,lease_until=? WHERE id=? AND lease=?',
        )
        .bind(
          cipher,
          JSON.stringify(r),
          r.status,
          r.transferred,
          r.updatedAt,
          r.updatedAt + 300000,
          id,
          lease,
        )
        .run()
      if (!saved.meta.changes) throw new AppError('conflict')
    }
    return await work({ r, s, save })
  } finally {
    await ctx.db
      .prepare('UPDATE transfers SET lease=NULL,lease_until=0 WHERE id=? AND lease=?')
      .bind(id, lease)
      .run()
  }
}
export function ended(r: Transfer) {
  return ['success', 'completed', 'cancelled', 'skipped'].includes(r.status)
}
export async function local(ctx: Access, id: string, remove: boolean) {
  const r = await get(ctx, id)
  if (!remove && r.status === 'publishing') throw transferError(id, 'transfer_finishing')
  if (!remove && ended(r)) return r
  const now = ctx.now()
  const sql = remove
    ? 'DELETE FROM transfers WHERE id=? AND lease_until<=?'
    : "UPDATE transfers SET status='cancelled',updated_at=? WHERE id=? AND lease_until<=? AND status=?"
  const statement = ctx.db.prepare(sql).bind(...(remove ? [id, now] : [now, id, now, r.status]))
  if (ctx.stageLocal) {
    ctx.stageLocal(statement)
    return remove ? r : { ...r, status: 'cancelled' as const, updatedAt: now }
  }
  const result = await statement.run()
  if (!result.meta.changes) {
    if (!remove && (await get(ctx, id)).status === 'publishing')
      throw transferError(id, 'transfer_finishing')
    throw transferError(id)
  }
  return remove ? r : get(ctx, id)
}
function transferError(
  id: string,
  code: 'conflict' | 'transfer_finishing' | 'transfer_cancelled' = 'conflict',
) {
  return new AppError(code, undefined, {
    existing: { kind: 'transfer', id },
    ...(code === 'conflict'
      ? { recovery: 'Check this transfer instead of sending the request again.' }
      : {}),
  })
}
export async function publish(ctx: OpContext, id: string, size: number) {
  const { r } = await secretFor(ctx, id)
  if (r.direction !== 'download' || r.directory || r.size !== size)
    throw new AppError('invalid_input')
  if (r.status === 'publishing') return r
  if (r.status === 'cancelled') throw transferError(id, 'transfer_cancelled')
  const now = ctx.now()
  const statement = ctx.db
    .prepare(
      "UPDATE transfers SET status='publishing',transferred=size,updated_at=? WHERE id=? AND direction='download' AND size=? AND status IN ('pending','downloading') AND lease_until<=? RETURNING *",
    )
    .bind(now, id, size, now)
  if (ctx.stageLocal) {
    if (!['pending', 'downloading'].includes(r.status)) throw transferError(id)
    ctx.stageLocal(statement)
    return { ...r, status: 'publishing' as const, transferred: size, updatedAt: now }
  }
  const saved = await statement.first<Row>()
  if (saved) return project(saved)
  const current = await get(ctx, id)
  if (current.status === 'publishing') return current
  throw transferError(id, current.status === 'cancelled' ? 'transfer_cancelled' : 'conflict')
}
export const progressInput = identity.extend({
  transferred: bytes,
  status: z.enum(['paused', 'failed', 'completed']).optional(),
})
export async function progress(ctx: OpContext, input: z.output<typeof progressInput>) {
  const { id, transferred, status } = input
  const { r, progressAt } = await secretFor(ctx, id)
  if (
    r.directory ||
    transferred > r.size ||
    (status === 'completed' && (r.direction !== 'download' || transferred !== r.size))
  )
    throw new AppError('invalid_input')
  if (status === 'completed') {
    if (r.status === 'completed') return r
    if (r.status !== 'publishing')
      throw transferError(id, r.status === 'cancelled' ? 'transfer_cancelled' : 'conflict')
  } else if (ended(r) || r.status === 'publishing' || r.recovery) return r
  const now = ctx.now()
  if (!status && progressAt !== null && progressAt > now - 1000) return r
  const statement = ctx.db
    .prepare(
      'UPDATE transfers SET status=?,transferred=?,progress_at=?,updated_at=? WHERE id=? AND status=? AND lease_until<=? AND (? OR progress_at IS NULL OR progress_at<=?)',
    )
    .bind(
      status ?? (r.direction === 'download' ? 'downloading' : r.status),
      transferred,
      now,
      now,
      id,
      r.status,
      now,
      status ? 1 : 0,
      now - 1000,
    )
  if (ctx.stageLocal) {
    ctx.stageLocal(statement)
    return {
      ...r,
      status: status ?? (r.direction === 'download' ? ('downloading' as const) : r.status),
      transferred,
      updatedAt: now,
    }
  }
  await statement.run()
  const current = await get(ctx, id)
  if (status === 'completed' && current.status !== 'completed') throw transferError(id)
  return current
}
