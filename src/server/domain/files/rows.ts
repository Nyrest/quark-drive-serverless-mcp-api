import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import type { Row } from '../../quark/files'
export function identity(fid: string) {
  const i = fid.lastIndexOf('|')
  return i >= 0 && i + 1 < fid.length ? `fingerprint:${fid.slice(i + 1)}` : `full-fid:${fid}`
}
export function object(v: unknown): v is Row {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}
export function nonempty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}
export function strictPath(fid: string, row: Row) {
  if (fid === '0') return '/'
  const ancestors = row.full_path === undefined ? [] : row.full_path
  if (!Array.isArray(ancestors) || !nonempty(row.filename)) throw new AppError('upstream')
  const names = ancestors.map((a) => {
    if (!object(a)) throw new AppError('upstream')
    if (nonempty(a.file_name)) return a.file_name
    if (nonempty(a.missing)) return a.missing
    throw new AppError('upstream')
  })
  return `/${[...names, row.filename].join('/')}`
}
const text = z.string().optional()
const scalar = z.union([z.number(), z.string(), z.boolean()]).optional()
export const file = z.object({
  fid: text,
  parent_fid: text,
  category: scalar,
  filename: text,
  size: scalar,
  includeItems: scalar,
  file_type: scalar,
  format_type: z.unknown().optional(),
  full_path: z.unknown().optional(),
  obj_category: scalar,
  created_at: scalar,
  updated_at: scalar,
  file: scalar,
  path: text,
  ancestors: z
    .array(z.object({ fid: z.string().min(1), name: z.string().min(1) }))
    .max(64)
    .optional(),
  big_thumbnail: text,
  check_link: text,
  content_hash: text,
  duration: scalar,
  video_width: scalar,
  video_height: scalar,
  video_max_resolution: scalar,
  l_shot_at: scalar,
  source_display: text,
  upload_device: text,
  shoot_device: text,
  shoot_address: text,
  file_local_path: text,
  image_info: z.object({ width: scalar, height: scalar }).optional(),
  series_info_v2: z.object({ series_id: scalar, series_name: text }).optional(),
})
export type FileRow = z.infer<typeof file>
export const base = 'https://pan.quark.cn/open/v1/oauth/agent#/skill-'
// Preserve Quark's nested metadata without forwarding credential fields or signed links.
function metadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(metadata)
  if (object(value))
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/token|signature|password|passcode|cookie|secret|credential|authorization|auth_code|page_code/i.test(
              key,
            ),
        )
        .map(([key, entry]) => [key, metadata(entry)]),
    )
  if (
    typeof value === 'string' &&
    /https?:|bearer\s|qdm_|(?:token|signature|cookie|secret|credential|password|auth_key)\s*[:=]/i.test(
      value,
    )
  )
    return '[redacted]'
  return value
}
export function project(raw: Row, search?: { sp?: string }) {
  const row: Row = {}
  for (const [key, schema] of Object.entries(file.shape)) {
    const value = key === 'includeItems' ? raw.include_items : raw[key]
    if ((key === 'full_path' || key === 'format_type') && value !== undefined) {
      row[key] = metadata(value)
      continue
    }
    if (value == null || key === 'check_link' || key === 'ancestors') continue
    const result = schema.safeParse(value)
    if (result.success) row[key] = result.data
  }
  if (Array.isArray(raw.full_path)) {
    const ancestors = []
    for (const part of raw.full_path.slice(0, 64)) {
      if (!object(part) || !nonempty(part.fid)) break
      const name = nonempty(part.file_name) ? part.file_name : part.missing
      if (!nonempty(name)) break
      ancestors.push({ fid: part.fid, name })
    }
    // An incomplete chain could identify the wrong folder.
    if (ancestors.length === Math.min(raw.full_path.length, 64)) row.ancestors = ancestors
  }
  if (
    typeof row.big_thumbnail === 'string' &&
    (!/^https:\/\/[^?#@]+$/.test(row.big_thumbnail) ||
      !['1', '3', 'image', 'video'].includes(String(row.category)))
  )
    delete row.big_thumbnail
  if (search && nonempty(row.fid)) {
    const fid = encodeURIComponent(row.fid)
    if (row.file_type === '0') row.check_link = `${base}sub-file-list?fid=${fid}`
    else
      row.check_link = `${base}search-result?sp=${encodeURIComponent(search.sp ?? '')}&preview_fid=${fid}`
  }
  return row as FileRow
}
