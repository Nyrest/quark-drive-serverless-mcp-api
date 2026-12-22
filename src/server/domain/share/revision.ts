import { AppError } from '../../../shared/errors'
import type { OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import { canonical, sha256 } from '../../crypto'
import { shareApi } from '../../quark/share'
import { parseShare } from './handles'
import { changes, resolvePath, required, updateToken } from './pages'
import { shareData } from './results'

interface History {
  revision: number
  active_job: string | null
  claimed_by: string | null
  abandoned: number
}
export function pinned(ctx: OpContext) {
  if (!ctx.accountKey) throw new AppError('not_connected')
  return ctx.accountKey
}

async function history(ctx: OpContext, id: string) {
  // Repair only a matching terminal receipt. The revision stays consumed so
  // any subsequent save still needs a fresh preview of the current changes.
  await ctx.db
    .prepare(`UPDATE share_incremental SET active_job=NULL
    WHERE account_key=? AND pwd_id=? AND active_job IS NOT NULL AND EXISTS (
      SELECT 1 FROM jobs WHERE jobs.id=active_job AND jobs.principal=claimed_by
      AND jobs.kind='share.save' AND jobs.status IN ('completed','failed','unknown'))`)
    .bind(pinned(ctx), id)
    .run()
  // A receipt can recover its original job even if the scheduling RPC was lost.
  // Only an unscheduled reservation older than the approval window can be reclaimed.
  return ctx.db
    .prepare(`SELECT revision,active_job,claimed_by,
 (claimed_at<=? AND NOT EXISTS(SELECT 1 FROM job_starts WHERE id=active_job)) AS abandoned
 FROM share_incremental WHERE account_key=? AND pwd_id=?`)
    .bind(ctx.now() - 900000, pinned(ctx), id)
    .first<History>()
}
function conflict(ctx: OpContext, prior: History | null) {
  const job = prior?.claimed_by === owner(ctx.principal) ? prior.active_job : null
  throw new AppError(
    'conflict',
    'Another save already claimed these updates. 这些更新已有转存任务。',
    {
      existing: job ? { kind: 'job', id: job } : undefined,
      recovery: job
        ? `Check job ${job} before trying again. 请先查看该任务。`
        : 'Check the latest save before trying again. 请先查看最近的转存。',
    },
  )
}

type Changed = Awaited<ReturnType<typeof changes>>
interface Snapshot {
  id: string
  revision: number
  token: string
  destination?: string
  savePath?: string
  updates?: Changed
}
// Each execution gets a fresh parsed object. Only the facts digest leaves this request.
const snapshots = new WeakMap<{ url: string }, Snapshot>()
export async function updateBinding(ctx: OpContext, input: { url: string }) {
  const key = pinned(ctx)
  const { id } = parseShare(input.url)
  const prior = await history(ctx, id)
  if (prior?.active_job && !prior.abandoned) conflict(ctx, prior)
  const api = shareApi(ctx.quark, key)
  const token = await updateToken(api, id)
  const revision = prior?.revision ?? 0
  const snapshot: Snapshot = { id, revision, token }
  const rows: Changed['items'][number][] = []
  let page = 1
  if (revision) {
    for (;;) {
      const current = await changes(api, id, token, page++, input.url)
      snapshot.updates ??= current
      if (current.total !== snapshot.updates.total || current.outcome !== snapshot.updates.outcome)
        throw new AppError('conflict')
      rows.push(...current.items)
      if (!current.more) break
    }
    if (
      rows.length !== snapshot.updates.total ||
      new Set(rows.map((i) => i.fid)).size !== rows.length
    )
      throw new AppError('upstream')
  }
  if (!revision || rows.length) {
    const dir = shareData(await api.dir(id), [token])
    snapshot.destination = required(dir.pdir_fid, 'saved folder ID / 转存目录编号')
    snapshot.savePath = await resolvePath(api, snapshot.destination, dir.pdir_name)
  }
  if (snapshot.updates) snapshot.updates.items = rows
  snapshots.set(input, snapshot)
  return {
    id,
    revision,
    destination: snapshot.destination,
    savePath: snapshot.savePath,
    count: snapshot.updates?.total,
    selection: await sha256(canonical(rows)),
    outcome: snapshot.updates?.outcome,
  }
}
export function snapshotFor(input: { url: string }) {
  const snapshot = snapshots.get(input)
  if (!snapshot) throw new AppError('confirmation_required')
  return snapshot
}
export async function repeatPreview(_ctx: OpContext, input: { url: string }) {
  const { updates, savePath, destination } = snapshotFor(input)
  if (!updates?.items.length) return null
  const names = updates.items.slice(0, 20).map((row) => row.title.replace(/[\r\n]/g, ' '))
  const more = updates.total - names.length
  return [
    `Save updates again to ${savePath ?? destination} · 再次转存到此目录`,
    ...names,
    ...(more > 0 ? [`+${more}`] : []),
    updates.updateQuestion,
  ].join('\n')
}
export async function claim(ctx: OpContext, id: string, revision: number, jobId: string) {
  const key = pinned(ctx),
    who = owner(ctx.principal),
    now = ctx.now()
  const statement =
    revision === 0
      ? ctx.db
          .prepare(
            'INSERT OR IGNORE INTO share_incremental(account_key,pwd_id,revision,active_job,claimed_by,claimed_at) VALUES(?,?,1,?,?,?)',
          )
          .bind(key, id, jobId, who, now)
      : ctx.db
          .prepare(`UPDATE share_incremental SET revision=revision+1,active_job=?,claimed_by=?,claimed_at=?
 WHERE account_key=? AND pwd_id=? AND revision=? AND (active_job IS NULL OR
 (claimed_at<=? AND NOT EXISTS(SELECT 1 FROM job_starts WHERE id=active_job)))`)
          .bind(jobId, who, now, key, id, revision, now - 900000)
  if (!(await statement.run()).meta.changes) conflict(ctx, await history(ctx, id))
}
