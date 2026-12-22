import { z } from 'zod'
import { AppError, type Notice } from '../../../shared/errors'
import { identity as service, uploadAgents } from '../../quark/auth'
import { filesApi } from '../../quark/files'
import { safeNotice } from '../../quark/envelope'
import type { QuarkReply } from '../../quark/gateway'
import { freeName, grants, outcome, upstream, uploadData } from '../../quark/transfer'
import type { OpContext } from '../../registry/operation'
import { active, count, reconcile, remember, taskInput, words } from './parts'
import {
  bytes,
  ended,
  fid,
  identity,
  insert,
  type Job,
  locked,
  secretFor,
  type Transfer,
} from './records'
const types: Record<string, string> = {
  txt: 'text/plain',
  json: 'application/json',
  js: 'application/javascript',
  html: 'text/html',
  css: 'text/css',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  pdf: 'application/pdf',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
}
export const createInput = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(512)
    .regex(/^(?!\.{1,2}$)[^/\\]+$/u)
    // Not in the pattern: clients that compile published schemas in Python reject \p{}.
    .refine((name) => !/\p{Cc}/u.test(name)),
  size: bytes,
  mime: z
    .string()
    .max(128)
    .regex(/^[\w.+-]+\/[\w.+-]+$/)
    .optional(),
  agentId: z.enum(uploadAgents).optional(),
  mtimeMs: bytes.optional(),
  directory: z.boolean().optional(),
  parentFid: fid.optional(),
  parentId: z.uuid().optional(),
  policy: z.enum(['ask', 'skip', 'keep_both']).optional(),
})
export function strategy(size: number) {
  return size <= 10485760 ? 'form' : size <= 104857600 ? 'prepositive' : 'postattribute'
}
// A withheld reply may represent a completed write. Only explicit failures at
// the account gate are evidence that the mutation did not reach Quark.
async function send(job: Job, dispatch: () => Promise<QuarkReply>) {
  try {
    const reply = await dispatch()
    if (
      typeof reply.body.status === 'number' &&
      reply.body.status !== 0 &&
      !job.r.directory &&
      reply.body.errno !== 43009 &&
      !reply.accepted
    ) {
      job.r.status = 'failed'
      job.r.errorCode = String(reply.body.errno ?? reply.httpStatus)
      await job.save()
    }
    return reply
  } catch (error) {
    if (
      error instanceof AppError &&
      [
        'account_changed',
        'not_connected',
        'disconnected',
        'reconnect',
        'conflict',
        'upload_challenge_expired',
        'signature_rejected',
      ].includes(error.code)
    )
      throw error
    const { r, s } = job
    r.status = 'paused'
    r.errorCode = 'outcome_unknown'
    r.recovery = s.task ? 'reconcile' : 'inspect_destination'
    delete r.restart
    await job.save()
    if (error instanceof AppError && error.code === 'outcome_unknown') throw error
    throw new AppError('outcome_unknown')
  }
}
function destinationError(error: unknown, r: Transfer) {
  return !r.parentFid &&
    error instanceof AppError &&
    /upload dir blank/i.test(error.options.upstream?.message ?? '')
    ? new AppError('destination_required', undefined, error.options)
    : error
}
export async function createUpload(ctx: OpContext, input: z.output<typeof createInput>) {
  const { name, size, directory = false, parentId, mtimeMs, policy } = input
  let parentFid = input.parentFid
  if ((parentId && parentFid) || (directory && size !== 0)) throw new AppError('invalid_input')
  const accountKey = await ctx.quark.accountKey()
  if (parentId) {
    const parent = await secretFor(ctx, parentId)
    if (
      !parent.r.directory ||
      parent.r.status !== 'success' ||
      !parent.r.fid ||
      parent.s.accountKey !== accountKey
    )
      throw new AppError('conflict')
    parentFid = parent.r.fid
  }
  const target = parentFid
    ? await freeName(ctx, accountKey, parentFid, name, policy ?? 'ask', directory)
    : name
  const r: Transfer = {
    id: crypto.randomUUID(),
    direction: 'upload',
    name: target ?? name,
    sourceName: target && target !== name ? name : undefined,
    size,
    mtimeMs,
    directory,
    parentId,
    parentFid,
    destination: parentFid ?? 'chosen by Quark',
    status: target ? 'pending' : 'skipped',
    strategy: directory ? undefined : strategy(size),
    transferred: 0,
    createdAt: ctx.now(),
    updatedAt: ctx.now(),
  }
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  const mime = input.mime ?? (Object.hasOwn(types, ext) ? types[ext] : 'application/octet-stream')
  const result = await insert(ctx, r, {
    accountKey,
    mime,
    agentId: input.agentId,
  })
  if (directory && target) {
    result.record = await locked(ctx, r.id, async (job) => {
      const { r, s, save } = job
      let rejected = false
      try {
        const reply = await send(job, () =>
          ctx.quark.request({
            accountKey,
            method: 'POST',
            path: '/open/v1/dir',
            body: { dir_path: target, ...(parentFid ? { pdir_fid: parentFid } : {}) },
          }),
        )
        rejected = typeof reply.body.status === 'number' && reply.body.status !== 0
        const data = upstream(z.object({ fid }), uploadData(reply))
        s.notice = safeNotice(reply.body)
        r.status = 'success'
        r.fid = data.fid
      } catch (error) {
        if (r.recovery) throw error
        // An interrupted request may have created the folder. Keep it blocked
        // for inspection instead of reporting failure or retrying creation.
        r.status = rejected ? 'failed' : 'paused'
        if (!rejected) r.recovery = 'inspect_destination'
        r.errorCode = !rejected
          ? 'unknown'
          : error instanceof AppError
            ? String(error.options.upstream?.code ?? error.code)
            : 'upstream'
        await save()
        throw destinationError(error, r)
      }
      await save()
      return terminal(job)
    })
  }
  return result
}
const md5 = z.string().regex(/^[a-f0-9]{32}$/)
const sha1 = z.string().regex(/^[a-f0-9]{40}$/)
const sample = z
  .string()
  .max(12)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
export const preInput = identity.extend({
  challengeId: z.uuid(),
  seed1: md5,
  seed2: md5,
  code1: sample,
  code2: sample,
  md5: md5.optional(),
  sha1: sha1.optional(),
  formH: words.optional(),
})
export const hashInput = taskInput.extend({ md5, sha1 })
function checkNew(r: Transfer) {
  if (r.recovery) throw new AppError('outcome_unknown')
  if (ended(r) || r.direction !== 'upload' || r.directory || r.attempt)
    throw new AppError('conflict')
}
export async function challenge(ctx: OpContext, id: string) {
  return locked(ctx, id, async ({ s, r, save }) => {
    checkNew(r)
    const prepared = await ctx.quark.prepareUpload({ accountKey: s.accountKey })
    const challengeId = crypto.randomUUID()
    s.challenge = { ...prepared, job: id, size: r.size, id: challengeId }
    r.status = 'hashing'
    await save()
    return { challengeId, seed1: prepared.seed1, expiresAt: prepared.expiresAt }
  })
}
// A terminal notice is cached privately, and only projected onto the operation
// envelope. Public records (including list and progress) never contain it.
function terminal({ r, s }: Job): Transfer & { notice?: Notice } {
  return s.notice ? { ...r, notice: s.notice } : r
}
async function complete(ctx: OpContext, job: Job, id: unknown, instant: boolean, notice?: Notice) {
  const { r, s, save } = job
  r.fid = upstream(fid, id)
  r.instant = instant
  r.transferred = r.size
  r.status = 'success'
  s.notice = notice
  delete r.errorCode
  delete r.recovery
  delete r.restart
  delete s.headers
  delete s.task
  delete s.digests
  delete s.finishing
  await save()
  await ctx.db.prepare('DELETE FROM transfer_parts WHERE job=?').bind(r.id).run()
  try {
    const info = await filesApi(ctx.quark, s.accountKey).info(r.fid)
    if (r.parentFid === '0') {
      r.fullPath = '夸克网盘'
      await save()
    } else if (Array.isArray(info.full_path)) {
      const names = info.full_path.map((p) => p.file_name ?? Object.values(p)[0])
      if (names.every((n) => typeof n === 'string' && !/https?:|qdm_|bearer |[\r\n]/i.test(n))) {
        r.fullPath = ['夸克网盘', ...names].join('/')
        await save()
      }
    }
  } catch {
    // Metadata is optional. A failed lookup must never cause another upload.
  }
  return terminal(job)
}
export async function pre(ctx: OpContext, input: z.output<typeof preInput>) {
  return locked(ctx, input.id, async (job) => {
    const { r, s, save } = job
    const c = s.challenge
    if (
      !c ||
      c.job !== r.id ||
      c.size !== r.size ||
      c.id !== input.challengeId ||
      c.seed1 !== input.seed1 ||
      c.expiresAt <= ctx.now() ||
      c.generation !== (await ctx.quark.status()).generation
    )
      throw new AppError('upload_challenge_expired', undefined, { retryable: true })
    checkNew(r)
    const form = r.strategy === 'form'
    if (form ? !input.md5 || !input.sha1 || !input.formH : input.md5 || input.sha1 || input.formH)
      throw new AppError('invalid_input')
    for (const [seed, code] of [
      [input.seed1, input.code1],
      [input.seed2, input.code2],
    ]) {
      const offset = r.size ? Number(BigInt(`0x${seed.slice(0, 16)}`) % BigInt(r.size)) : 0
      if (atob(code).length !== Math.min(8, r.size - offset)) throw new AppError('invalid_input')
    }
    delete s.challenge
    // A lost pre response is uncertain even if the previous task was discarded.
    delete r.restart
    await save()
    const reply = await send(job, () =>
      ctx.quark.uploadPre(
        c.reservation,
        {
          file_name: r.name,
          size: r.size,
          sha1: input.sha1 ?? '',
          format_type: s.mime,
          parallel_upload: true,
          hash_update: !form,
          agent_id: s.agentId ?? service.agent_id,
          ...(r.parentFid ? { pdir_fid: r.parentFid } : {}),
          proof_version: 'v1',
          proof_seed1: c.seed1,
          proof_seed2: input.seed2,
          proof_code1: input.code1,
          proof_code2: input.code2,
          ...(form
            ? {
                md5: input.md5,
                part_info_list: [
                  {
                    part_number: 1,
                    part_size: r.size,
                    parallel_sha1_ctx: { part_offset: 0, h: input.formH },
                  },
                ],
              }
            : {}),
        },
        { accountKey: s.accountKey },
      ),
    )
    const secrets = [input.code1, input.code2, input.seed1, input.seed2, c.reservation]
    let accepted: unknown
    try {
      accepted = uploadData(reply, secrets)
    } catch (error) {
      const cause = destinationError(error, r)
      if (cause instanceof AppError && cause.code === 'destination_required') {
        r.status = 'failed'
        r.errorCode = cause.code
        await save()
      }
      throw cause
    }
    const data = upstream(outcome, accepted)
    if (data.finish && data.fid)
      return {
        record: await complete(ctx, job, data.fid, true, safeNotice(reply.body, secrets)),
      }
    if (!data.task_id || (!form && !data.part_size)) throw new AppError('upstream')
    s.task = data.task_id
    s.headers = data.common_headers ?? undefined
    r.attempt = crypto.randomUUID()
    r.partSize = form ? r.size : data.part_size
    r.reported = form
    r.status = form ? 'uploading' : r.strategy === 'prepositive' ? 'hashing' : 'post_hashing'
    await save()
    if (!form) return { record: r }
    const [grant] = await grants(ctx, data, [{ n: 1, size: r.size }], undefined, true)
    await remember(ctx, r, [grant])
    return { record: r, grant }
  })
}
async function report(ctx: OpContext, job: Job) {
  const { s, r, save } = job
  if (!s.digests || !s.task) throw new AppError('conflict')
  const reply = await send(job, () =>
    ctx.quark.request({
      accountKey: s.accountKey,
      method: 'POST',
      path: '/open/v1/file/update/hash',
      body: { task_id: s.task, ...s.digests },
    }),
  )
  // Only this endpoint acknowledges the hash with status alone.
  const data = upstream(
    outcome,
    reply.body.status === 0 ? (reply.body.data ?? {}) : uploadData(reply, [s.task]),
  )
  r.reported = true
  if (data.finish && data.fid) {
    const fresh = r.strategy === 'prepositive' && !s.resumed && !s.rereported
    return complete(
      ctx,
      job,
      data.fid,
      fresh || (data.same_path_file_reused ?? true),
      safeNotice(reply.body, [s.task]),
    )
  }
  r.status = 'uploading'
  await save()
  return r
}
export async function hash(ctx: OpContext, input: z.output<typeof hashInput>) {
  return locked(ctx, input.id, async (job) => {
    const { s, r, save } = job
    active(r, input.attempt)
    if (r.strategy === 'form' || s.finishing) throw new AppError('conflict')
    if (r.reported) return r
    s.digests = { md5: input.md5, sha1: input.sha1 }
    await save()
    return report(ctx, job)
  })
}
export async function resume(ctx: OpContext, id: string) {
  return locked(ctx, id, async (job) => {
    const { s, r, save } = job
    if (ended(r) || r.status === 'publishing') return r
    if (r.recovery && !s.task) throw new AppError('outcome_unknown')
    if (r.directory) throw new AppError('conflict')
    if (s.accountKey !== (await ctx.quark.accountKey())) throw new AppError('account_changed')
    if (!r.recovery) delete r.errorCode
    if (r.direction === 'download') {
      // A new client process must discard extents when there is no way to
      // identify the old representation. Only a range from zero can re-pin it.
      await ctx.db
        .prepare(`UPDATE transfers SET download_identity='{}' WHERE id=?
        AND json_extract(download_identity,'$.etag') IS NULL
        AND json_extract(download_identity,'$.modified') IS NULL
        AND json_extract(download_identity,'$.updated') IS NULL`)
        .bind(id)
        .run()
      r.status = 'downloading'
    } else if (s.task) {
      const result = await reconcile(ctx, job)
      if (result.fid) return complete(ctx, job, result.fid, false, result.notice)
      // A missing or still-open task does not prove that the uncertain
      // mutation was refused. Keep the attempt for a later read-only poll.
      if (r.recovery) throw new AppError('outcome_unknown')
      delete s.finishing
      if (result.restart) {
        await ctx.db.prepare('DELETE FROM transfer_parts WHERE job=?').bind(r.id).run()
        delete s.task
        delete s.headers
        delete s.rereported
        delete s.digests
        delete s.resumed
        r.restart = 'discarded'
        delete r.attempt
        delete r.partSize
        delete r.reported
        r.status = 'pending'
        r.transferred = 0
      } else {
        s.resumed = true
        r.status = r.reported ? 'uploading' : 'hashing'
      }
    } else r.status = 'pending'
    await save()
    return r
  })
}
export async function finish(ctx: OpContext, input: z.output<typeof taskInput>) {
  return locked(ctx, input.id, async (job) => {
    const { r, s, save } = job
    if (r.attempt === input.attempt && r.status === 'success') return terminal(job)
    active(r, input.attempt)
    if (!s.task || !r.reported || s.finishing)
      throw new AppError('conflict', undefined, {
        recovery: 'Resume and reconcile before finishing.',
      })
    const { results } = await ctx.db
      .prepare(
        'SELECT n AS part_number,etag FROM transfer_parts WHERE job=? AND attempt=? AND etag IS NOT NULL ORDER BY n',
      )
      .bind(r.id, input.attempt)
      .all<{ part_number: number; etag: string }>()
    if (results.length !== count(r) || results.some((p, i) => p.part_number !== i + 1))
      throw new AppError('conflict')
    // Quark lists stored parts without the quotes that storage puts around an ETag, and refuses such a list.
    for (const part of results) if (/^[a-f0-9]{32}$/i.test(part.etag)) part.etag = `"${part.etag}"`
    s.finishing = true
    await save()
    const commit = () =>
      send(job, () =>
        ctx.quark.request({
          accountKey: s.accountKey,
          method: 'POST',
          path: '/open/v1/file/upload_finish',
          body: { task_id: s.task, part_info_list: results },
        }),
      )
    let reply = await commit()
    if (reply.body.errno === 43009 && r.strategy !== 'form' && !s.rereported) {
      s.rereported = true
      await save()
      const result = await report(ctx, job)
      if (result.status === 'success') return result
      reply = await commit()
    }
    const data = upstream(outcome, uploadData(reply, [s.task]))
    const notice = safeNotice(reply.body, [s.task])
    if (!data.finish || !data.fid) throw new AppError('upstream', undefined, { notice })
    return complete(ctx, job, data.fid, false, notice)
  })
}
