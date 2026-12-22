import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { seal, sha256, unseal } from '../../crypto'
import type { Env } from '../../env'
import type { Item } from '../../quark/rename'
import { owner, type Principal } from '../../registry/principal'
import { readSnapshot } from '../files/storage'
import { operation } from './state'

const draft = z.object({
  planId: z.uuid(),
  digest: z.string(),
  summary: z.string(),
  total: z.int().min(1).max(5000),
})
const record = z.object({
  draft: draft.optional(),
  approved: draft.optional(),
  forward: operation.optional(),
  revert: operation.optional(),
  remaining: z.int().nonnegative().default(0),
})
export type RecordData = z.infer<typeof record>
export function storage(env: Env, p: Principal, account: string, batch: string) {
  const principal = owner(p)
  const binding = JSON.stringify([account, batch, principal])
  let revision = 0
  return {
    binding,
    async load(allowNew = false): Promise<RecordData> {
      const row = await env.DB.prepare(
        'SELECT principal,revision,record FROM rename_batches WHERE account=? AND batch=?',
      )
        .bind(account, batch)
        .first<{ principal: string; revision: number; record: string }>()
      if (!row && allowNew) return { remaining: 0 }
      if (!row || row.principal !== principal) throw new AppError('not_found')
      revision = row.revision
      return record.parse(
        JSON.parse(
          await unseal(env.BETTER_AUTH_SECRET, 'rename-record', binding + revision, row.record),
        ),
      )
    },
    async save(data: RecordData, promote?: string) {
      const encrypted = await seal(
        env.BETTER_AUTH_SECRET,
        'rename-record',
        binding + (revision + 1),
        JSON.stringify(record.parse(data)),
      )
      const write = revision
        ? env.DB.prepare(
            'UPDATE rename_batches SET revision=revision+1,record=? WHERE account=? AND batch=? AND principal=? AND revision=?',
          ).bind(encrypted, account, batch, principal, revision)
        : env.DB.prepare(
            'INSERT OR IGNORE INTO rename_batches(account,batch,principal,revision,record) VALUES(?,?,?,1,?)',
          ).bind(account, batch, principal, encrypted)
      const [result] = await env.DB.batch(
        promote
          ? [
              write,
              env.DB.prepare(
                'UPDATE file_snapshots SET expires=NULL WHERE id=? AND changes()=1',
              ).bind(promote),
            ]
          : [write],
      )
      if (!result.meta.changes) throw new AppError('conflict')
      revision++
    },
    async items(plan: z.infer<typeof draft>) {
      const items = await readSnapshot<Item[]>(env, binding, plan.planId)
      if (items.length !== plan.total || (await sha256(JSON.stringify(items))) !== plan.digest)
        throw new AppError('conflict')
      return items
    },
  }
}
