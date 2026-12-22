import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { canonical, sha256 } from '../../crypto'
import { identity, nonempty, object, strictPath } from '../files/rows'
import type { Row } from '../../quark/files'
import type { QuarkGateway } from '../../quark/gateway'
import { info, details, diagnostic, business } from '../../quark/organize'

const text = z.string().min(1)
const name = text.refine((v) => v.length <= 255 && !/[\\:<>|*?,/%]/.test(v))
const folder = z.object({ plan_id: text, parent_fid: text, path: text })
const item = z.object({
  fid: text,
  parent_fid: text,
  origin_name: name,
  new_name: z
    .string()
    .refine((v) => !v.trim() || name.safeParse(v).success)
    .optional(),
})
const reason = z.enum([
  'missing_parent_fid',
  'search_hit_uncertain',
  'status_abnormal',
  'out_of_scope_limit',
  'other',
])
const omitted = z.object({ name: text, reason })
export const plan = z.object({
  version: z.literal(4),
  new_folders: z.array(folder),
  operations: z.array(z.object({ op: z.literal('move'), to: text, items: z.array(item).min(1) })),
  target_root: text.optional(),
  target_path: text.optional(),
  source_scope: z.array(z.object({ fid: text, path: text })).optional(),
  unplanned: z.array(omitted.extend({ fid: text.optional() })).optional(),
})
export type Plan = z.infer<typeof plan>
export type Folder = z.infer<typeof folder>
export const diagnostics = {
  source: z.string().optional(),
  api_path: z.string().optional(),
  req_id: z.string().optional(),
  msg: z.string().optional(),
  hint: z.string().optional(),
}
export const issue = z.object({
  ...diagnostics,
  field: z.string(),
  code: z.union([z.string(), z.number()]),
  expected_path: z.string().optional(),
  actual_path: z.string().optional(),
})
export type Issue = z.infer<typeof issue>
export const digest = (raw: unknown) => sha256(canonical(raw))
export function validate(raw: unknown): { value?: Plan; errors: Issue[] } {
  const parsed = plan.safeParse(raw)
  if (!parsed.success)
    return {
      errors: parsed.error.issues.map((e) => ({
        field: e.path.join('.') || 'proposal',
        code: e.code,
        source: 'local',
        hint: 'Check this field against the version 4 proposal format. 请按第 4 版方案格式核对此字段。',
      })),
    }
  const p = parsed.data,
    errors: Issue[] = []
  const fail = (field: string, code: string) =>
    errors.push({
      field,
      code,
      source: 'local',
      hint:
        code === 'REQUIRED'
          ? 'Supply both target_root and target_path for a named target. 请同时填写指定目标的编号和路径。'
          : 'Correct this field and check the proposal again. 请修正该字段后重新检查方案。',
    })
  const ids = new Set(p.new_folders.map((f) => f.plan_id)),
    seen = new Set<string>(),
    paths = new Set<string>(),
    names = new Set<string>(),
    files = new Set<string>()
  const destinations = new Map<string, string>()
  const key = (fid: string, path = '') => JSON.stringify([identity(fid), path])
  function existing(fid: string, field: string) {
    if (ids.has(fid)) fail(field, 'PLAN_ID_AS_FID')
  }
  for (const [i, f] of p.new_folders.entries()) {
    const at = `new_folders.${i}.`
    existing(f.parent_fid, `${at}parent_fid`)
    if (seen.has(f.plan_id)) fail(`${at}plan_id`, 'DUPLICATE_ID')
    seen.add(f.plan_id)
    const path = key(f.parent_fid, f.path)
    if (paths.has(path)) fail(`${at}path`, 'DUPLICATE_PATH')
    paths.add(path)
    const parts = f.path.split('/')
    if (parts.includes('.') || parts.includes('..')) fail(`${at}path`, 'RELATIVE_SEGMENT')
    if (parts.filter(Boolean).length > 100) {
      fail(`${at}path`, 'PATH_TOO_DEEP')
      continue
    }
    if (!parts.includes('')) {
      destinations.set(f.plan_id, path)
      for (const [j, part] of parts.entries())
        names.add(`${key(f.parent_fid, parts.slice(0, j).join('/'))}\0${part}`)
    }
  }
  for (const [i, op] of p.operations.entries()) {
    const at = `operations.${i}.`
    if (op.to.startsWith('s_') && !ids.has(op.to)) fail(`${at}to`, 'UNKNOWN_PLAN_ID')
    const dest = ids.has(op.to) ? (destinations.get(op.to) ?? `plan:${op.to}`) : key(op.to)
    for (const [j, it] of op.items.entries()) {
      const field = `${at}items.${j}.`
      existing(it.fid, `${field}fid`)
      existing(it.parent_fid, `${field}parent_fid`)
      const id = identity(it.fid)
      if (files.has(id)) fail(`${field}fid`, 'DUPLICATE_FILE')
      files.add(id)
      const effective = it.new_name?.trim() ? 'new_name' : 'origin_name'
      const k = `${dest}\0${it[effective]}`
      if (names.has(k)) fail(field + effective, 'DUPLICATE_NAME')
      names.add(k)
    }
  }
  if (p.target_root) existing(p.target_root, 'target_root')
  if (Boolean(p.target_root) !== Boolean(p.target_path))
    fail(p.target_root ? 'target_path' : 'target_root', 'REQUIRED')
  return { value: errors.length ? undefined : p, errors }
}

export async function scope(p: Plan, q: QuarkGateway, account: string): Promise<Issue[]> {
  const cache = new Map<string, Row>()
  let field = ''
  function fail(code: string | number, extra: Partial<Issue> = {}): never {
    const hint =
      code === 'SCOPE_PATH_MISMATCH'
        ? 'Verify the requested path and folder ID. 请核对用户指定的路径和目录编号。'
        : code === 'TARGET_OUT_OF_SCOPE'
          ? 'Choose the target root or one of its descendants. 请使用目标目录或其子目录。'
          : 'Check the folder with file info before proceeding. 请先查询并核实目录信息。'
    throw { field, code, source: 'local', ...extra, hint: extra.hint ?? hint }
  }
  async function get(fid: string) {
    const id = identity(fid),
      cached = cache.get(id)
    if (cached) return cached
    const res = await info(q, account, fid),
      code = business(res)
    if (code !== 0) fail(code ?? 'RESPONSE_INVALID', details(res, '/open/v1/file/info'))
    const data = res.data
    if (!object(data)) fail('RESPONSE_INVALID')
    if (data.file_type !== undefined && data.file_type !== '0') fail('NOT_DIRECTORY')
    try {
      strictPath(fid, data)
    } catch {
      fail('RESPONSE_INVALID')
    }
    cache.set(id, data)
    return data
  }
  async function path(fid: string, expected_path: string) {
    const actual_path = fid === '0' ? '/' : strictPath(fid, await get(fid))
    if (actual_path !== expected_path)
      fail('SCOPE_PATH_MISMATCH', {
        actual_path: diagnostic(actual_path),
        expected_path,
        msg: 'The declared path differs from Quark’s path. 声明路径与夸克返回的路径不一致。',
      })
  }
  async function inside(fid: string, root: string) {
    if (root === '0') {
      if (fid !== '0') await get(fid)
      return
    }
    const seen = new Set<string>()
    while (identity(fid) !== identity(root)) {
      if (fid === '0') fail('TARGET_OUT_OF_SCOPE')
      if (seen.has(identity(fid))) fail('PARENT_CYCLE')
      seen.add(identity(fid))
      const data = await get(fid)
      if (!nonempty(data.parent_fid)) fail('RESPONSE_INVALID')
      if (!Array.isArray(data.full_path) || !data.full_path.length) fail('TARGET_OUT_OF_SCOPE')
      fid = data.parent_fid
    }
  }
  try {
    if (p.target_root && p.target_path) {
      field = 'target_path'
      await path(p.target_root, p.target_path)
      const anchors = new Map<string, string>()
      for (const [i, f] of p.new_folders.entries()) {
        field = `new_folders.${i}.parent_fid`
        anchors.set(f.plan_id, f.parent_fid)
        await inside(f.parent_fid, p.target_root)
      }
      for (const [i, o] of p.operations.entries()) {
        field = `operations.${i}.to`
        await inside(anchors.get(o.to) ?? o.to, p.target_root)
      }
    }
    for (const [i, s] of (p.source_scope ?? []).entries()) {
      field = `source_scope.${i}.path`
      await path(s.fid, s.path)
    }
    return []
  } catch (e) {
    if (
      e instanceof AppError &&
      ['account_changed', 'not_connected', 'reconnect', 'disconnected', 'unauthorized'].includes(
        e.code,
      )
    )
      throw e
    return [
      issue.safeParse(e).data ?? {
        field,
        code: e instanceof AppError ? (e.options.upstream?.code ?? e.code) : 'FILE_INFO_FAILED',
        source: 'local',
        api_path: '/open/v1/file/info',
        msg: e instanceof AppError ? diagnostic(e.options.upstream?.message) : undefined,
      },
    ]
  }
}

export const previewSchema = z.object({
  plan_digest: z.string(),
  affected_object_count: z.number(),
  rename_count: z.number(),
  new_folder_count: z.number(),
  operation_count: z.number(),
  new_folders: z.array(folder),
  renames: z.array(item.extend({ to: text, new_name: text })),
  target_summary: z.array(z.object({ target: text, landing_count: z.number() })),
  unplanned_total: z.number().optional(),
  unplanned_by_reason: z.record(z.string(), z.number()).optional(),
  unplanned_sample: z.array(omitted).optional(),
  nextCursor: z.string().optional(),
})
export function preview(
  p: Plan,
  plan_digest: string,
  cursor = '0',
  limit = 100,
  bytes = 50000,
): z.infer<typeof previewSchema> {
  const counts = new Map<string, number>()
  let total = 0
  const renames = []
  for (const { to, items } of p.operations) {
    counts.set(to, (counts.get(to) ?? 0) + items.length)
    total += items.length
    for (const it of items)
      if (it.new_name?.trim()) renames.push({ ...it, to, new_name: it.new_name })
  }
  const targets = Array.from(counts, ([target, landing_count]) => ({ target, landing_count }))
  const reasons: Record<string, number> = {}
  for (const { reason } of p.unplanned ?? []) reasons[reason] = (reasons[reason] ?? 0) + 1
  const sample = (p.unplanned ?? []).slice(0, 20).map(({ name, reason }) => ({ name, reason }))
  const start = Number(cursor)
  let offset = start
  const pages = [p.new_folders, renames, targets, sample]
  const length = pages.reduce((n, arr) => n + arr.length, 0)
  if (start > length) throw new AppError('invalid_input')
  let base = 0
  function take<T>(arr: T[]) {
    const out: T[] = []
    while (offset >= base && offset < base + arr.length && offset - start < limit) {
      const row = arr[offset - base]
      const size = new TextEncoder().encode(JSON.stringify(row)).length + 1
      if (size > bytes) break
      bytes -= size
      out.push(row)
      offset++
    }
    base += arr.length
    return out
  }
  const result = {
    plan_digest,
    affected_object_count: total,
    rename_count: renames.length,
    new_folder_count: p.new_folders.length,
    operation_count: p.operations.length,
    new_folders: take(p.new_folders),
    renames: take(renames),
    target_summary: take(targets),
    ...(sample.length
      ? {
          unplanned_total: p.unplanned?.length,
          unplanned_by_reason: reasons,
          unplanned_sample: take(sample),
        }
      : {}),
    nextCursor: offset < length ? String(offset) : undefined,
  }
  if (offset === start && offset < length && limit === 100) throw new AppError('too_large')
  return result
}
