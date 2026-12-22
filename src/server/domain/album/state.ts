import { z } from 'zod'
import { AppError, type Notice } from '../../../shared/errors'
import { clean } from '../share/results'
import { safeNotice } from '../../quark/envelope'
import { seal, unseal } from '../../crypto'
import type { Env } from '../../env'
import { owner, type Principal } from '../../registry/principal'
import type { Envelope, QuarkGateway } from '../../quark/gateway'
import { filesApi, type Row } from '../../quark/files'
import type { Action } from '../../quark/album'
import { base, object, nonempty } from '../files/rows'
import { readSnapshot, saveSnapshot } from '../files/storage'
const scalar = z.union([z.number(), z.string()]).optional()
const dir = z.object({
  fid: z.string().optional(),
  filename: z.string().optional(),
  file_type: scalar,
  category: scalar,
  include_items: scalar,
})
export const mode = z.enum(['copy', 'move'])
export const status = z.object({
  jobId: z.uuid(),
  task_id: z.string().optional(),
  status: z.enum([
    'running',
    'paused',
    'confirmation_required',
    'completed',
    'failed',
    'timeout',
    'unknown',
  ]),
  resumable: z.boolean().default(false),
  pauseReason: z.enum(['reconnect', 'temporary', 'needs_choice']).optional(),
  recovery: z.string().optional(),
  title: z.string().optional(),
  finish_reason: z.string().optional(),
  finish: z.literal(1).optional(),
  code: z.number().optional(),
  errno: z.number().optional(),
  reason: z.string().optional(),
  mode: mode.optional(),
  choices: z.object({ copy: z.string(), move: z.string() }).optional(),
  retry: z.number().optional(),
  progress: z.array(z.string()).optional(),
  target_dir_list: z.array(dir).optional(),
  total_file_count: z.number().optional(),
  total_dir_count: z.number().optional(),
  organize_path: z.string().optional(),
  check_all_link: z.string().optional(),
  browse_hint: z.string().optional(),
})
export type Album = {
  targets?: string
  data: z.input<typeof status>
  query?: string
  cursor: number
  deadline?: number
  sending?: boolean
  notice?: Notice
}
export function storage(env: Env, p: Principal, id: string, account: string) {
  if (!account) throw new AppError('not_connected')
  const principal = owner(p),
    binding = JSON.stringify([principal, account, id])
  let revision = 0
  return {
    async load(): Promise<Album> {
      const row = await env.DB.prepare(
        'SELECT account_key, revision, record FROM album_jobs WHERE id=? AND principal=?',
      )
        .bind(id, principal)
        .first<{ account_key: string; record: string; revision: number }>()
      if (!row) throw new AppError('not_found')
      if (row.account_key !== account) throw new AppError('account_changed')
      revision = row.revision
      return JSON.parse(
        await unseal(env.BETTER_AUTH_SECRET, 'album-record', binding + revision, row.record),
      )
    },
    async save(a: Album) {
      const record = await seal(
        env.BETTER_AUTH_SECRET,
        'album-record',
        binding + (revision + 1),
        JSON.stringify(a),
      )
      const stmt = revision
        ? env.DB.prepare(
            'UPDATE album_jobs SET revision=revision+1,record=? WHERE id=? AND principal=? AND revision=?',
          ).bind(record, id, principal, revision)
        : env.DB.prepare(
            'INSERT INTO album_jobs(id,principal,account_key,revision,record) VALUES(?,?,?,1,?)',
          ).bind(id, principal, account, record)
      if (!(await stmt.run()).meta.changes) throw new AppError('conflict')
      revision++
    },
    async storeTargets(a: Album) {
      if (a.data.target_dir_list) {
        const snapshot = await saveSnapshot(env, binding, a.data.target_dir_list, null)
        delete a.data.target_dir_list
        return snapshot
      }
    },
    async targets(snapshot: string) {
      return readSnapshot<z.infer<typeof dir>[]>(env, binding, snapshot)
    },
  }
}
export function unknown(a: Album) {
  a.data.status = 'unknown'
  a.data.resumable = false
  delete a.data.pauseReason
  a.data.reason =
    'Outcome and quota use are unknown. Check Quark before making a new request. 结果及额度使用情况未知，请先查看夸克网盘，再决定是否重新发起。'
  a.data.recovery = a.data.reason
}
export function action(a: Album, now: number): Action | undefined {
  if (a.data.status !== 'running') return
  if (a.sending && (!a.data.task_id || a.data.mode)) {
    unknown(a)
    return
  }
  const { task_id, mode } = a.data
  if (mode && task_id) return { kind: 'confirm', task_id, mode }
  if (task_id) {
    if (!a.deadline || now >= a.deadline) {
      a.data.status = 'timeout'
      a.data.code = -1604
      a.data.reason = 'Album processing timed out after 15 minutes. 相册整理等待已超过 15 分钟。'
      a.data.recovery = 'Check the album in Quark. 请在夸克查看相册。'
      return
    }
    return { kind: 'poll', task_id, cursor: a.cursor }
  }
  if (a.query) return { kind: 'start', query: a.query }
  unknown(a)
}
export function update(a: Album, act: Action, res: Envelope<Row>, now: number) {
  const d = a.data,
    r = res.data
  a.sending = false
  a.notice = safeNotice(res)
  if (res.status !== 0 || !object(r) || (act.kind === 'confirm' && res.errno !== 0)) {
    d.status = 'failed'
    d.code = act.kind === 'start' ? -1602 : act.kind === 'confirm' ? -1608 : -1603
    d.errno = res.errno
    d.title = clean(res.agent_msg || res.error_info)
    d.reason =
      act.kind === 'start'
        ? 'Album request failed. 相册整理提交失败。'
        : act.kind === 'poll'
          ? 'Album progress unavailable. 无法查询相册进度。'
          : 'Album confirmation failed. 相册整理确认失败。'
    d.recovery = 'Check the album and task status in Quark. 请在夸克检查相册和任务状态。'
    return
  }
  if (act.kind === 'start') {
    delete a.query
    if (nonempty(r.task_id)) d.task_id = r.task_id
    if (r.finish === 1 && r.finish_reason !== 'STOP') {
      d.status = 'failed'
      d.code = -1611
      if (nonempty(r.title)) d.title = clean(r.title)
      if (nonempty(r.finish_reason)) d.finish_reason = r.finish_reason
    } else if (!d.task_id) unknown(a)
    else {
      a.deadline = now + 900000
      a.notice = undefined
    }
    return
  }
  if (act.kind === 'poll') {
    d.retry = (d.retry ?? 0) + 1
    const events = Array.isArray(r.skill_progress_events) ? r.skill_progress_events : []
    const last = events.at(-1)?.msg_time
    if (typeof last === 'number' && last > a.cursor) a.cursor = last + 1
    d.progress = events
      .map((e) => clean(e?.content))
      .filter(nonempty)
      .slice(-100)
    if (r.finish !== 1) {
      a.notice = undefined
      return
    }
    if (nonempty(r.finish_reason)) d.finish_reason = r.finish_reason
    if (r.finish_reason !== 'STOP') {
      if (nonempty(r.title)) d.title = clean(r.title)
      if (r.finish_reason === 'CONFIRM') {
        a.notice = undefined
        d.status = 'confirmation_required'
        d.pauseReason = 'needs_choice'
        d.resumable = false
        d.recovery = 'Choose copy or move to continue. 请选择复制或移动后继续。'
        d.code = -1609
        d.choices = {
          copy: 'Keep originals and put copies in the new folders. 保留原文件，在新文件夹中创建副本。',
          move: 'Move originals into the new folders. They leave their current folders. 将原文件移到新文件夹，原位置不再保留。',
        }
      } else {
        d.status = 'failed'
        d.code = -1612
      }
      return
    }
  }
  d.status = 'completed'
  d.finish = 1
  d.target_dir_list = Array.isArray(r.target_dir_list)
    ? r.target_dir_list.flatMap((v) => dir.safeParse(v).data ?? [])
    : []
  const meta = object(r.meta_data) ? r.meta_data : {}
  d.total_file_count = typeof meta.total_file_count === 'number' ? meta.total_file_count : 0
  d.total_dir_count = typeof meta.total_dir_count === 'number' ? meta.total_dir_count : 0
  const fid = d.target_dir_list[0]?.fid
  if (fid) {
    d.check_all_link = `${base}sub-file-list?fid=${encodeURIComponent(fid)}`
    d.browse_hint =
      '当前页面如果无法保持网盘登录状态，建议复制链接前往夸克APP打开，以获得更稳定、完整的浏览体验。 If sign-in expires, copy the link and open it in the Quark app.'
  }
}
export async function display(q: QuarkGateway, key: string, fid: string) {
  if (fid === '0') return '网盘根目录'
  try {
    const data = await filesApi(q, key).info(fid)
    const names = Array.isArray(data.full_path)
      ? data.full_path.map((v) => (object(v) ? v.file_name || Object.values(v)[0] || '' : ''))
      : []
    return ['夸克网盘', ...names].join('/')
  } catch {
    return undefined
  }
}
