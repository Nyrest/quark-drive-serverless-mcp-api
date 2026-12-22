import { z } from 'zod'
import { sha256 } from '../../crypto'
import type { Item } from '../../quark/rename'
import { identity } from '../files/rows'
export const batch = z.string().regex(/^[a-fA-F0-9]{16}$/)
const name = z.string().min(1)
export const item = z.strictObject({
  fid: name,
  old_name: name,
  new_name: name.refine((value) => value.length <= 255).meta({ maxLength: 255 }),
  parent_fid: name.optional(),
  skip: z.boolean().optional(),
})
export const preview = z.strictObject({
  batchId: batch.optional(),
  items: z.array(item).min(1),
  rule: name.max(500).optional(),
})
// Collect issues before opening a batch, including duplicates on otherwise invalid rows.
export const previewRequest = z.strictObject({
  batchId: z
    .unknown()
    .meta({ type: 'string', pattern: '^[a-fA-F0-9]{16}$' })
    .optional()
    .describe('16 hexadecimal digits. Omit for a new batch.'),
  items: z
    .unknown()
    .meta({ type: 'array', items: z.toJSONSchema(item, { target: 'draft-2020-12' }) })
    .describe('Ordered rename items.'),
  rule: preview.shape.rule,
  cursor: z.string().regex(/^\d+$/).optional(),
})
const issue = z.object({
  item_index: z.int().optional(),
  first_index: z.int().optional(),
  field: z.string(),
  reason: z.string(),
})
export const rework = z.object({
  result_status: z.literal('NEEDS_REWORK'),
  batchId: batch.optional(),
  error_count: z.int(),
  errors: z.array(issue),
})
export function validate(input: z.infer<typeof previewRequest>) {
  const errors: z.infer<typeof issue>[] = []
  const id = batch.optional().safeParse(input.batchId)
  if (!id.success) errors.push({ field: 'batch_id', reason: 'INVALID_BATCH_ID' })
  const seen = new Map<string, number>()
  const exact = new Map<string, number>()
  if (!Array.isArray(input.items)) errors.push({ field: 'items', reason: 'INVALID_FIELD_TYPE' })
  else if (!input.items.length) errors.push({ field: 'items', reason: 'EMPTY_ITEMS' })
  else
    for (const [item_index, row] of input.items.entries()) {
      const result = item.safeParse(row)
      if (!result.success)
        for (const problem of result.error.issues) {
          const field = String(problem.path[0] ?? 'item')
          const reason =
            problem.code === 'custom' && field === 'new_name'
              ? 'FILE_NAME_TOO_LONG'
              : problem.code === 'unrecognized_keys'
                ? 'UNEXPECTED_FIELD'
                : field !== 'item' && (row[field] === undefined || row[field] === '')
                  ? 'MISSING_FIELD'
                  : 'INVALID_FIELD_TYPE'
          errors.push({ item_index, field, reason })
        }
      const fid = row?.fid
      if (typeof fid !== 'string' || !fid) continue
      const key = identity(fid)
      const first_index = exact.get(fid) ?? seen.get(key)
      if (first_index !== undefined)
        errors.push({
          item_index,
          first_index,
          field: 'fid',
          reason: exact.has(fid) ? 'DUPLICATE_FID' : 'DUPLICATE_FILE_FINGERPRINT',
        })
      if (!exact.has(fid)) exact.set(fid, item_index)
      if (!seen.has(key)) seen.set(key, item_index)
    }
  if (errors.length)
    return {
      result_status: 'NEEDS_REWORK' as const,
      batchId: id.data?.toLowerCase(),
      error_count: errors.length,
      errors,
    }
  return preview.parse({ items: input.items, batchId: input.batchId, rule: input.rule })
}
export async function plan(input: z.infer<typeof preview>) {
  const targets = new Map<string, number[]>()
  const items: Item[] = []
  let missingParents = 0
  for (const [i, { fid, old_name, new_name, parent_fid, skip }] of input.items.entries()) {
    if (skip || old_name === new_name) continue
    if (parent_fid) {
      const target = JSON.stringify([parent_fid, new_name])
      const indices = targets.get(target) ?? []
      indices.push(i + 1)
      targets.set(target, indices)
    } else missingParents++
    items.push({ fid, old_name, new_name })
  }
  const collisions = Array.from(targets.values()).filter((rows) => rows.length > 1)
  const executable = items.slice(0, 5000)
  const pairs = executable.slice(0, 5).map(({ old_name, new_name }) => ({ old_name, new_name }))
  const remaining = items.length - executable.length
  const summary = [
    `Rename ${executable.length} items? 重命名 ${executable.length} 项？`,
    input.rule && JSON.stringify(input.rule),
    ...pairs.map((p) => `${JSON.stringify(p.old_name)} → ${JSON.stringify(p.new_name)}`),
    remaining ? 'Ask again before the next batch. 下一批需再次确认。' : undefined,
  ]
    .filter(Boolean)
    .join('\n')
  return {
    items: executable,
    digest: await sha256(JSON.stringify(executable)),
    summary,
    counts: {
      total: input.items.length,
      skipped: input.items.length - items.length,
      executable: executable.length,
      remaining,
      missingParents,
      collisionCount: collisions.length,
      collisions: collisions.slice(0, 10).map((rows) => rows.slice(0, 10)),
      pairs,
    },
  }
}
