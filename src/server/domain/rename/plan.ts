import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { sha256 } from '../../crypto'
import type { Item } from '../../quark/rename'
import { identity } from '../files/rows'
export const batch = z.string().regex(/^[a-fA-F0-9]{16}$/)
const name = z.string().min(1)
export const item = z.strictObject({
  fid: name,
  old_name: name,
  new_name: name.max(255).refine((value) => value.length <= 255),
  parent_fid: name.optional(),
  skip: z.boolean().optional(),
})
export const preview = z.strictObject({
  batchId: batch.optional(),
  items: z.array(item).min(1),
  rule: name.max(500).optional(),
})
export async function plan(input: z.infer<typeof preview>) {
  const seen = new Map<string, number>()
  const targets = new Map<string, number[]>()
  const items: Item[] = []
  let missingParents = 0
  for (const [i, { fid, old_name, new_name, parent_fid, skip }] of input.items.entries()) {
    const key = identity(fid)
    const first = seen.get(key)
    if (first !== undefined)
      throw new AppError(
        'invalid_input',
        `Duplicate file at rows ${first + 1} and ${i + 1}. 第 ${first + 1}、${i + 1} 行文件重复。`,
      )
    seen.set(key, i)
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
