import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { seal, unseal } from '../../crypto'
import { safeNotice } from '../../quark/envelope'
import { type Grant, grants, outcome, putPart, upstream, uploadData } from '../../quark/transfer'
import type { OpContext } from '../../registry/operation'
import { bytes, ended, identity, type Job, locked, secretFor, type Transfer } from './records'

export const taskInput = identity.extend({ attempt: z.uuid() })
export const words = z.array(z.number().int().min(0).max(4294967295)).length(5)
const number = z.number().int().positive()
export const partsInput = taskInput.extend({
  parts: z
    .array(
      z.strictObject({ n: number, size: bytes, offset: bytes.optional(), h: words.optional() }),
    )
    .min(1)
    .max(100),
})
export const ack = z.strictObject({
  n: number,
  etag: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\r\n]+$/),
})
export const ackInput = taskInput.extend({ parts: z.array(ack).min(1).max(100) })
export const proxyInput = taskInput.extend({ n: z.coerce.number().int().positive() })
export const pageInput = taskInput.extend({ cursor: z.coerce.number().int().positive().optional() })
export function active(r: Transfer, attempt: string) {
  if (r.recovery) throw new AppError('outcome_unknown')
  if (
    r.direction !== 'upload' ||
    r.directory ||
    ended(r) ||
    !r.strategy ||
    r.attempt !== attempt ||
    r.partSize === undefined
  )
    throw new AppError('conflict')
  return r.partSize
}
export function count(r: Transfer) {
  return r.strategy === 'form' ? 1 : Math.ceil(r.size / Number(r.partSize))
}
function check(r: Transfer, parts: { n: number }[]) {
  if (new Set(parts.map((p) => p.n)).size !== parts.length || parts.some((p) => p.n > count(r)))
    throw new AppError('invalid_input')
}
export async function remember(ctx: OpContext, r: Transfer, items: Grant[]) {
  const rows = await Promise.all(
    items.map(async (g) => ({
      n: g.n,
      c: await seal(
        ctx.env.BETTER_AUTH_SECRET,
        'transfer-part',
        `${r.id}:${r.attempt}:${g.n}`,
        JSON.stringify(g),
      ),
    })),
  )
  const result = await ctx.db
    .prepare(`INSERT INTO transfer_parts(job,attempt,n,grant_cipher)
 SELECT ?,?,json_extract(value,'$.n'),json_extract(value,'$.c') FROM json_each(?) WHERE true
 ON CONFLICT(job,attempt,n) DO UPDATE SET grant_cipher=excluded.grant_cipher WHERE etag IS NULL`)
    .bind(r.id, r.attempt, JSON.stringify(rows))
    .run()
  if (result.meta.changes !== rows.length) throw new AppError('conflict')
}
export async function authorize(ctx: OpContext, input: z.output<typeof partsInput>) {
  return locked(ctx, input.id, async ({ r, s }) => {
    const size = active(r, input.attempt)
    if (
      !s.task ||
      r.strategy === 'form' ||
      (r.strategy === 'prepositive' && !r.reported) ||
      s.finishing
    )
      throw new AppError('conflict')
    check(r, input.parts)
    const part_info_list = input.parts.map(({ n, size: length, h, offset }) => {
      const start = (n - 1) * size
      if (
        length !== Math.min(size, r.size - start) ||
        (n === 1 ? h !== undefined || offset !== undefined : !h || offset !== start)
      )
        throw new AppError('invalid_input')
      return {
        part_number: n,
        part_size: length,
        ...(h ? { parallel_sha1_ctx: { part_offset: offset, h } } : {}),
      }
    })
    for (let i = 0; i < 2; i++) {
      const data = upstream(
        outcome,
        uploadData(
          await ctx.quark.request({
            accountKey: s.accountKey,
            method: 'POST',
            path: '/open/v1/file/get_upload_urls',
            body: { task_id: s.task, part_info_list },
          }),
          [s.task],
        ),
      )
      const items = await grants(ctx, data, input.parts, s.headers)
      if (items.some((g) => g.expiresAt !== null && g.expiresAt <= ctx.now())) continue
      await remember(ctx, r, items)
      return { grants: items }
    }
    throw new AppError('upstream')
  })
}
export async function acknowledge(ctx: OpContext, input: z.output<typeof ackInput>) {
  const { id, attempt, parts } = input
  const { r } = await secretFor(ctx, id)
  active(r, attempt)
  check(r, parts)
  // A single conditional update admits only numbers with a grant for this exact attempt.
  const statement = ctx.db
    .prepare(`WITH incoming AS (SELECT json_extract(value,'$.n') n,json_extract(value,'$.etag') tag FROM json_each(?)),
 valid AS MATERIALIZED (SELECT p.n,i.tag FROM transfer_parts p JOIN incoming i ON p.n=i.n
 WHERE p.job=? AND p.attempt=? AND (p.grant_cipher IS NOT NULL OR p.etag=i.tag))
 UPDATE transfer_parts SET etag=(SELECT tag FROM valid WHERE valid.n=transfer_parts.n),grant_cipher=NULL
 WHERE job=? AND attempt=? AND n IN (SELECT n FROM valid) AND (SELECT count(*) FROM valid)=?
 AND EXISTS (SELECT 1 FROM transfers WHERE id=? AND lease_until<=? AND status NOT IN ('success','cancelled') AND json_extract(details,'$.attempt')=?)`)
    .bind(JSON.stringify(parts), id, attempt, id, attempt, parts.length, id, ctx.now(), attempt)
  if (ctx.stageLocal) {
    ctx.stageLocal(statement, parts.length)
    return { accepted: parts.length }
  }
  const result = await statement.run()
  if (result.meta.changes !== parts.length)
    throw new AppError('conflict', undefined, { retryable: true })
  return { accepted: parts.length }
}
export async function proxy(ctx: OpContext, input: z.output<typeof proxyInput>) {
  const { id, attempt, n } = input
  const { r } = await secretFor(ctx, id)
  active(r, attempt)
  check(r, [input])
  const cipher = await ctx.db
    .prepare('SELECT grant_cipher FROM transfer_parts WHERE job=? AND attempt=? AND n=?')
    .bind(id, attempt, n)
    .first<string>('grant_cipher')
  if (!cipher) throw new AppError('conflict')
  const g: Grant = JSON.parse(
    await unseal(ctx.env.BETTER_AUTH_SECRET, 'transfer-part', `${id}:${attempt}:${n}`, cipher),
  )
  const item = { n, etag: await putPart(ctx, g) }
  await acknowledge(ctx, { id, attempt, parts: [item] })
  return item
}
export async function page(ctx: OpContext, input: z.output<typeof pageInput>) {
  const { id, attempt, cursor = 0 } = input
  const { r } = await secretFor(ctx, id)
  active(r, attempt)
  const rows = await ctx.db
    .prepare(
      'SELECT n,etag FROM transfer_parts WHERE job=? AND attempt=? AND etag IS NOT NULL AND n>? ORDER BY n LIMIT 101',
    )
    .bind(id, attempt, cursor)
    .all<z.output<typeof ack>>()
  return {
    data: { parts: rows.results.slice(0, 100) },
    nextCursor: rows.results.length > 100 ? String(rows.results[99].n) : undefined,
  }
}
export async function reconcile(ctx: OpContext, { r, s }: Job) {
  const seen = new Set<string>()
  let marker: string | number | undefined
  let ready = false
  const found = new Map<number, string>()
  for (;;) {
    const reply = await ctx.quark.request({
      accountKey: s.accountKey,
      method: 'POST',
      transportRetry: true,
      path: '/open/v1/file/list_uploaded_parts',
      body: { task_id: s.task, ...(marker ? { next_part_number_marker: marker } : {}) },
    })
    if (reply.body.errno === 43006) return { restart: true }
    const data = upstream(
      z.object({
        finish_status: z.number().int(),
        fid: z.string().optional(),
        uploaded_parts: z.array(z.object({ part_number: number, etag: ack.shape.etag })).nullish(),
        next_part_number_marker: z.union([z.string(), z.number()]).nullish(),
      }),
      uploadData(reply, [s.task ?? '']),
    )
    if (data.finish_status === 2) {
      if (!data.fid) throw new AppError('upstream')
      return { fid: data.fid, notice: safeNotice(reply.body, [s.task ?? '']) }
    }
    ready ||= data.finish_status === 1
    for (const part of data.uploaded_parts ?? []) {
      if (part.part_number > count(r)) throw new AppError('upstream')
      found.set(part.part_number, part.etag)
    }
    marker = data.next_part_number_marker ?? undefined
    if (!marker) break
    if (seen.has(String(marker))) throw new AppError('upstream')
    seen.add(String(marker))
  }
  if (!found.size && r.strategy === 'form' && !ready) return { restart: true }
  const items = Array.from(found, ([n, etag]) => ({ n, etag }))
  // Only expose server-confirmed parts on resume. A ready task may omit its list.
  if (!ready)
    await ctx.db
      .prepare('DELETE FROM transfer_parts WHERE job=? AND attempt=?')
      .bind(r.id, r.attempt)
      .run()
  for (let i = 0; i < items.length; i += 100) {
    await ctx.db
      .prepare(`INSERT INTO transfer_parts(job,attempt,n,etag)
 SELECT ?,?,json_extract(value,'$.n'),json_extract(value,'$.etag') FROM json_each(?) WHERE true
 ON CONFLICT(job,attempt,n) DO UPDATE SET etag=excluded.etag,grant_cipher=NULL`)
      .bind(r.id, r.attempt, JSON.stringify(items.slice(i, i + 100)))
      .run()
  }
  return {}
}
