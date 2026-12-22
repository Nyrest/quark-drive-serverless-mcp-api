import { AppError } from '../../../shared/errors'
import { seal, unseal } from '../../crypto'
import type { OpContext } from '../../registry/operation'
import type { JobPause } from '../../durable/jobs'
import type { Env } from '../../env'
import { owner, type Principal } from '../../registry/principal'
import { readSnapshot } from '../files/storage'
import { digest, validate } from './plan'
import type { Entry, Failure, Phase, output } from './journal'
import type { z } from 'zod'

export const offline = 'unbound-draft'
type Candidate = {
  offline?: boolean
  id: string
  snapshot: string
  digest: string
  checked?: boolean
}
export interface Task {
  candidates: Candidate[]
  approval?: { candidateId: string; digest: string; by: string; at: number }
  status: 'draft' | 'approved' | 'running' | 'paused' | 'completed'
  phase?: Phase
  organizeId?: string
  jobId?: string
  deadline?: number
  polls?: number
  finished?: boolean
  result?: z.infer<typeof output>
  error?: Failure
  pause?: JobPause
  resumed?: boolean
  journalLength?: number
}
export function storage(env: Env, p: Principal, taskId: string, account: string) {
  const principal = owner(p),
    db = env.DB
  if (!account) throw new AppError('not_connected')
  const binding = JSON.stringify([principal, account, taskId]),
    secret = env.BETTER_AUTH_SECRET
  let revision = 0
  const aad = (seq: number) => `${binding}:${seq}`
  return {
    binding,
    async load(): Promise<Task> {
      const row = await db
        .prepare(
          'SELECT revision,record,account_key FROM organize_tasks WHERE principal=? AND id=?',
        )
        .bind(principal, taskId)
        .first<{ revision: number; record: string; account_key: string }>()
      if (!row) throw new AppError('not_found')
      const attaching = row.account_key === offline && account !== offline
      if (!attaching && row.account_key !== account) throw new AppError('account_changed')
      revision = row.revision
      const task: Task = JSON.parse(
        await unseal(
          secret,
          'organize-task',
          `${JSON.stringify([principal, row.account_key, taskId])}:${revision}`,
          row.record,
        ),
      )
      if (attaching) {
        if (task.phase || task.approval) throw new AppError('conflict')
        for (const c of task.candidates) c.offline = true
      }
      return task
    },
    async journal(task?: Task): Promise<Entry[]> {
      const rows = await db
        .prepare('SELECT seq,part,cipher FROM organize_journal WHERE task=? ORDER BY seq,part')
        .bind(taskId)
        .all<{ seq: number; part: number; cipher: string }>()
      const values: string[] = []
      for (const { seq, part, cipher } of rows.results) {
        if (seq !== values.length - (part ? 1 : 0)) throw new AppError('conflict', 'WAL_INVALID')
        values[seq] = (values[seq] ?? '') + cipher
      }
      // A missing tail could hide an accepted task. Never resubmit in that case.
      if (task && values.length !== (task.journalLength ?? 0))
        throw new AppError('conflict', 'WAL_INVALID')
      return Promise.all(
        values.map(async (cipher, i) =>
          JSON.parse(await unseal(secret, 'organize-event', aad(i), cipher)),
        ),
      )
    },
    async save(
      task: Task,
      wal: Entry[] = [],
      append: Entry[] = [],
      stage?: OpContext['stageLocal'],
      snapshots?: { ids: string[]; parts: number },
    ) {
      const journalLength = (task.journalLength ?? 0) + append.length
      if (append.length && wal.length !== (task.journalLength ?? 0))
        throw new AppError('conflict', 'WAL_INVALID')
      const record = await seal(
        secret,
        'organize-task',
        aad(revision + 1),
        JSON.stringify({ ...task, journalLength }),
      )
      // Every candidate, approval and phase change advances revision. A stale
      // approval cannot race past a replacement, freeze or undo.
      const ready = snapshots
        ? ' AND (SELECT count(*) FROM file_snapshots WHERE id IN (SELECT value FROM json_each(?)) AND expires>?)=?'
        : ''
      const stagedIds = JSON.stringify(snapshots?.ids ?? [])
      const statements = [
        revision
          ? db
              .prepare(
                `UPDATE organize_tasks SET revision=revision+1,account_key=?,state=?,digest=?,record=? WHERE id=? AND principal=? AND revision=?${ready}`,
              )
              .bind(
                account,
                task.status,
                task.approval?.digest ?? null,
                record,
                taskId,
                principal,
                revision,
                ...(snapshots ? [stagedIds, Date.now(), snapshots.parts] : []),
              )
          : db
              .prepare(
                'INSERT INTO organize_tasks(id,principal,account_key,revision,state,record) VALUES(?,?,?,1,?,?)',
              )
              .bind(taskId, principal, account, task.status, record),
      ]
      // Until the pointer and its receipt commit, chunks expire like unused previews.
      const promote = snapshots
        ? db
            .prepare(
              'UPDATE file_snapshots SET expires=NULL WHERE changes()=1 AND id IN (SELECT value FROM json_each(?))',
            )
            .bind(stagedIds)
        : undefined
      if (stage) {
        if (append.length) throw new AppError('internal')
        stage(statements[0], 1, promote)
        return
      }
      if (promote) statements.push(promote)
      for (const [i, event] of append.entries()) {
        const seq = wal.length + i
        const value = await seal(secret, 'organize-event', aad(seq), JSON.stringify(event))
        const chunk = 512 * 1024
        for (let start = 0; start < value.length; start += chunk) {
          statements.push(
            db
              .prepare(
                'INSERT INTO organize_journal(task,seq,part,cipher) SELECT ?,?,?,? WHERE changes()=1',
              )
              .bind(taskId, seq, start / chunk, value.slice(start, start + chunk)),
          )
        }
      }
      const [write] = await db.batch(statements)
      if (!write.meta.changes) throw new AppError('conflict')
      revision++
      task.journalLength = journalLength
      wal.push(...append)
    },
    async candidate(c: Candidate) {
      const raw = await readSnapshot<unknown>(
        env,
        c.offline ? JSON.stringify([principal, offline, taskId]) : binding,
        c.snapshot,
      )
      if ((await digest(raw)) !== c.digest) throw new AppError('conflict')
      return validate(raw)
    },
  }
}
export function selected(task: Task, id?: string) {
  const c = task.candidates.find((c) => c.id === id)
  if (!c) throw new AppError('not_found')
  return c
}
export function journalState(taskId: string, accountKey: string, wal: Entry[]) {
  // Large request/response bodies live in the encrypted journal at the matching sequence.
  return {
    taskId,
    accountKey,
    journal: wal.map((e, seq) => {
      if (e.kind === 'result') return { ...e, response: { seq } }
      if (e.kind === 'intent') return { ...e, request: { seq }, folder_paths: undefined }
      return e
    }),
  }
}
