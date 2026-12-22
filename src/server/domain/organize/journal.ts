import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { hex } from '../../crypto'
import type { Row } from '../../quark/files'
import { diagnostic, routes, business, type ResponseBody } from '../../quark/organize'
import { identity, nonempty, object } from '../files/rows'
import { diagnostics, type Folder, type Plan } from './plan'

export const random = (size = 8) => hex(crypto.getRandomValues(new Uint8Array(size)))
export type Phase = 'forward' | 'undo'
type Keys = { phase: Phase; capability: 'CREATE' | 'MOVE'; batch_id: string }
export const output = z.object({
  operations_finished: z.literal(true),
  summary: z.object({
    total_count: z.number().optional(),
    success_count: z.number().optional(),
    fail_count: z.number().optional(),
    skip_count: z.number().optional(),
  }),
  detail_url: z.string().optional(),
})
type Output = z.infer<typeof output>
export type Intent = Keys & {
  kind: 'intent'
  request: Row
  folder_paths?: Record<string, string>
  operation_index?: number
  item_start?: number
}
export type Event =
  | {
      kind: 'plan'
      wal_version: 1
      organize_task_id: string
      proposal_file: 'proposal.json'
      plan_digest: string
    }
  | Intent
  | (Keys & { kind: 'accepted'; task_id: string })
  | (Keys & { kind: 'result'; response: ResponseBody })
  | { kind: 'undo_started' }
  | { kind: 'summary'; phase: Phase; output: Output }
export type Entry = Event & { at: string }
export function entry(event: Event): Entry {
  return { ...event, at: new Date().toISOString() }
}
export function groups(folders: Folder[]) {
  const groups = new Map<string, Folder[]>()
  for (const folder of folders) {
    const id = identity(folder.parent_fid)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id)?.push(folder)
  }
  const all: Folder[][] = []
  for (const group of groups.values()) {
    let batch: Folder[] = [],
      paths = new Set<string>()
    for (const folder of group) {
      const parts = folder.path.split('/').filter(Boolean)
      const nodes = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
      if (nodes.length > 100) throw new AppError('invalid_input')
      if (batch.length === 100 || new Set([...paths, ...nodes]).size > 100) {
        all.push(batch)
        batch = []
        paths = new Set()
      }
      batch.push(folder)
      for (const node of nodes) paths.add(node)
    }
    if (batch.length) all.push(batch)
  }
  return all
}
export function keys({ phase, capability, batch_id }: Keys) {
  return { phase, capability, batch_id }
}
export function replay(wal: Entry[], intent: Intent) {
  let task_id: string | undefined, response: ResponseBody | undefined
  for (const event of wal) {
    if (
      !('batch_id' in event) ||
      event.batch_id !== intent.batch_id ||
      event.phase !== intent.phase ||
      event.capability !== intent.capability
    )
      continue
    if (event.kind === 'accepted') {
      task_id = event.task_id
      response = undefined
    }
    if (event.kind === 'result') {
      const code = business(event.response)
      if (code === 43202) {
        task_id = undefined
        response = intent.phase === 'undo' ? event.response : undefined
      } else if (code === 0 || event.response.data?.finish === true) response = event.response
    }
  }
  return { task_id, response }
}
export function nextIntent(wal: Entry[], phase: Phase, p?: Plan): Intent | undefined {
  const head = wal[0]
  if (head?.kind !== 'plan') throw new AppError('conflict')
  const { organize_task_id } = head
  const intents = wal.filter((e): e is Entry & Intent => e.kind === 'intent')
  const forward = intents.filter((e) => e.phase === 'forward')
  if (phase === 'undo') {
    for (const f of forward.reverse()) {
      if (
        intents.some(
          (e) => e.phase === phase && e.batch_id === f.batch_id && e.capability === f.capability,
        )
      )
        continue
      const { capability, batch_id } = f
      return {
        kind: 'intent',
        phase,
        capability,
        batch_id,
        request: {
          batch_id,
          operation: 'REVERT',
          ...(capability === 'MOVE' ? { action_type: 3 } : {}),
        },
      }
    }
    return
  }
  if (!p || wal.some((e) => e.kind === 'undo_started')) throw new AppError('conflict')
  const batch_id = random()
  const created = new Map<string, { intent: Intent; path: string }>()
  for (const intent of forward)
    for (const [id, path] of Object.entries(intent.folder_paths ?? {}))
      created.set(id, { intent, path })
  for (const batch of groups(p.new_folders)) {
    if (created.has(batch[0].plan_id)) continue
    const folder_paths = Object.fromEntries(
      batch.map((f) => [f.plan_id, `/${f.path.split('/').filter(Boolean).join('/')}`]),
    )
    return {
      kind: 'intent',
      phase,
      capability: 'CREATE',
      batch_id,
      folder_paths,
      request: {
        organize_task_id,
        batch_id,
        operation: 'CREATE',
        parent_fid: batch[0].parent_fid,
        dir_paths: batch.map((f) => f.path),
        conflict_mode: 'REUSE',
        should_create: true,
      },
    }
  }
  const moved = new Set(forward.map((e) => `${e.operation_index}:${e.item_start}`))
  for (const [operation_index, op] of p.operations.entries()) {
    for (let item_start = 0; item_start < op.items.length; item_start += 100) {
      if (moved.has(`${operation_index}:${item_start}`)) continue
      let to_pdir_fid = op.to
      const folder = created.get(op.to)
      if (folder) {
        const { response, task_id } = replay(wal, folder.intent)
        const dirs = response?.data?.dir_results
        const result = object(dirs) ? dirs[folder.path] : undefined
        if (!object(result) || result.status !== 'success' || !nonempty(result.fid)) {
          throw new Dependency({
            code: 'DEPENDENCY_UNAVAILABLE',
            stage: 'move',
            source: 'local',
            msg: 'The destination folder has no usable ID. 目标目录缺少可用编号。',

            api_path: routes.CREATE,
            hint: 'Check the failed folder before continuing. 请检查创建失败的目录。',
            dir_result: object(result)
              ? Object.fromEntries(
                  Object.entries(result)
                    .filter(([key]) =>
                      [
                        'status',
                        'fid',
                        'msg',
                        'message',
                        'error_info',
                        'code',
                        'errno',
                        'fail_code',
                        'fail_msg',
                        'hint',
                        'reason',
                      ].includes(key),
                    )
                    .flatMap(([key, v]) => {
                      const value = typeof v === 'number' ? v : diagnostic(v)
                      return value === undefined ? [] : [[key, value] as const]
                    }),
                )
              : undefined,
            location: `operations.${operation_index}.to`,
            batch_id: folder.intent.batch_id,
            task_id,
            requested_path: diagnostic(folder.path),
            dir_result_keys: object(dirs)
              ? Object.keys(dirs)
                  .slice(0, 20)
                  .map((k) => diagnostic(k) ?? '')
              : [],
            response_code: response && business(response),
            response_finish: response?.data?.finish === true,
          })
        }
        to_pdir_fid = result.fid
      }
      return {
        kind: 'intent',
        phase,
        capability: 'MOVE',
        batch_id,
        operation_index,
        item_start,
        request: {
          organize_task_id,
          batch_id,
          operation: 'MOVE',
          action_type: 3,
          to_pdir_fid,
          move_list: op.items.slice(item_start, item_start + 100),
        },
      }
    }
  }
}
export const error = z.object({
  code: z.union([z.number(), z.string()]),
  recovery: z.string().optional(),
  stage: z.string(),
  location: z.string().optional(),
  batch_id: z.string().optional(),
  task_id: z.string().optional(),
  ...diagnostics,
  dir_result: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  requested_path: z.string().optional(),
  dir_result_keys: z.array(z.string()).optional(),
  response_code: z.number().optional(),
  response_finish: z.boolean().optional(),
})
export type Failure = z.infer<typeof error>
export class Dependency extends Error {
  constructor(public detail: Failure) {
    super('DEPENDENCY_UNAVAILABLE')
  }
}
export function summary(data: Row): Output {
  const url = data.result_page_url
  const detail_url =
    nonempty(url) &&
    /^https:\/\/(?:[\w-]+\.)*quark\.cn\//i.test(url) &&
    !/(?:signature|token|auth_key|expires|credential)=/i.test(url)
      ? url
      : undefined
  return output.parse({ operations_finished: true, summary: data, detail_url })
}
