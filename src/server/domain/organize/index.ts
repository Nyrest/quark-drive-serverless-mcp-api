import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { defineOperation, type OpContext } from '../../registry/operation'
import { owner } from '../../registry/principal'
import { cliOptions } from '../files'
import { saveSnapshot } from '../files/storage'
import { retryWarning, windowMs } from './jobs'
import { entry, error, output, random } from './journal'
import { digest, issue, preview, previewSchema, scope } from './plan'
import { offline, journalState, selected, storage, type Task } from './store'

const taskId = z.uuid(),
  candidateId = z.string().min(1).max(100),
  hash = z.string().regex(/^[0-9a-f]{64}$/)
const taskInput = z.strictObject({ taskId })
const exact = taskInput.extend({ candidateId, digest: hash })
const status = z.object({
  taskId,
  status: z.enum(['draft', 'approved', 'running', 'paused', 'completed']),
  resumable: z.boolean(),
  pauseReason: z.enum(['reconnect', 'temporary', 'quark', 'needs_choice']).optional(),
  recovery: z.string().optional(),
  phase: z.enum(['forward', 'undo']).optional(),
  jobId: z.uuid().optional(),
  candidateId: candidateId.optional(),
  digest: hash.optional(),
  approvedAt: z.number().optional(),
  organize_task_id: z.string().optional(),
  is_resume: z.boolean().optional(),
  operations_finished: z.boolean().optional(),
  error: error.optional(),
  summary: output.shape.summary.optional(),
  detail_url: z.string().optional(),
})
function view(id: string, t: Task) {
  return {
    data: status.parse({
      taskId: id,
      status: t.status,
      // Only the domain resume operation can authorize replay of an uncertain batch.
      resumable:
        t.error?.code === 'outcome_unknown' ||
        t.error?.code === 'DISPATCH_UNCERTAIN' ||
        !!t.pause?.resumable,
      pauseReason: t.pause?.pauseReason,
      recovery: t.error?.recovery,
      phase: t.phase,
      jobId: t.jobId,
      candidateId: t.approval?.candidateId,
      digest: t.approval?.digest,
      approvedAt: t.approval?.at,
      organize_task_id: t.organizeId,
      is_resume: t.resumed,
      operations_finished: t.finished,
      error: t.error,
      ...t.result,
    }),
  }
}
async function draftAccount(ctx: OpContext) {
  try {
    return await ctx.quark.accountKey()
  } catch (e) {
    if (e instanceof AppError && ['not_connected', 'disconnected', 'reconnect'].includes(e.code))
      return offline
    throw e
  }
}
async function load(ctx: OpContext, id: string, draft = false) {
  const account = ctx.accountKey ?? (await (draft ? draftAccount(ctx) : ctx.quark.accountKey()))
  const store = storage(ctx.env, ctx.principal, id, account)
  return { store, task: await store.load(), account }
}
async function snapshot(ctx: OpContext, id: string) {
  const current = await load(ctx, id)
  const wal = await current.store.journal(current.task)
  return { ...current, wal }
}
// The registry passes the same parsed input through binding, preview and execution.
// Store the corresponding CAS revision with it so later journal changes cannot slip through.
const undoSnapshots = new WeakMap<object, Awaited<ReturnType<typeof snapshot>>>()
async function undoSnapshot(ctx: OpContext, input: { taskId: string }) {
  const current = undoSnapshots.get(input) ?? (await snapshot(ctx, input.taskId))
  undoSnapshots.set(input, current)
  return current
}
function conflict(reason: string): never {
  throw new AppError('conflict', reason, {
    recovery:
      'Check task status and review the latest proposal before proceeding. 请查看任务状态，核对最新方案后再继续。',
  })
}
function editable(task: Task) {
  if (task.phase)
    conflict(
      task.phase === 'undo' ? 'TASK_REVERTED' : task.finished ? 'TASK_FINISHED' : 'PLAN_CHANGED',
    )
}
async function launch(
  ctx: OpContext,
  id: string,
  mode: 'apply' | 'resume' | 'undo',
  input?: z.infer<typeof exact>,
  saved?: Awaited<ReturnType<typeof snapshot>>,
) {
  const { task, store, account, wal } = saved ?? (await snapshot(ctx, id))
  const approval = task.approval
  if (!approval) conflict('APPROVAL_REQUIRED')
  if (mode === 'apply') {
    if (task.phase === 'undo') conflict('TASK_REVERTED')
    if (input?.candidateId !== approval.candidateId || input.digest !== approval.digest)
      conflict('PLAN_CHANGED')
  } else if (!task.phase) conflict('PLAN_MISSING')
  const undo = mode === 'undo' && task.phase !== 'undo'
  if (task.status === 'running' && task.jobId) {
    const jobId = task.jobId
    const job = await ctx.jobs.get(jobId).catch((e) => {
      if (e instanceof AppError && e.code === 'not_found') return null
      throw e
    })
    if (!job) {
      if (undo) conflict('TASK_BUSY')
      // A crash between freeze and scheduling is recoverable with the same object ID.
      await ctx.jobs.start('organize.run', journalState(id, account, wal), jobId)
      return view(id, task)
    }
    if (job.status === 'running') {
      if (undo) conflict('TASK_BUSY')
      return view(id, task)
    }
  }
  if (task.status === 'completed' && !undo) return view(id, task)
  if (task.phase && !undo && mode !== 'resume')
    throw new AppError('conflict', 'RESUME_REQUIRED', { recovery: retryWarning })
  const append = []
  if (undo) {
    task.phase = 'undo'
    task.finished = false
    task.result = undefined
    task.resumed = false
    append.push(entry({ kind: 'undo_started' }))
  } else {
    task.resumed = !!task.phase
    if (task.phase !== 'undo') {
      const c = selected(task, approval.candidateId)
      if (!c.checked || c.digest !== approval.digest) conflict('PLAN_CHANGED')
      const { value } = await store.candidate(c)
      if (!value) conflict('PROPOSAL_INVALID')
      if (!task.phase) {
        const errors = await scope(value, ctx.quark, account)
        if (errors.length) {
          const { code, field, msg, hint, req_id } = errors[0]
          throw new AppError('conflict', [code, field, msg].filter(Boolean).join(' '), {
            recovery: hint,
            upstream:
              typeof code === 'number'
                ? { code, message: msg ?? 'Folder check failed. 目录校验失败。', requestId: req_id }
                : undefined,
          })
        }
        task.phase = 'forward'
        task.organizeId = random(16)
        append.push(
          entry({
            kind: 'plan',
            wal_version: 1,
            organize_task_id: task.organizeId,
            proposal_file: 'proposal.json',
            plan_digest: approval.digest,
          }),
        )
      }
    }
  }
  task.jobId = crypto.randomUUID()
  task.status = 'running'
  task.error = undefined
  task.pause = undefined
  task.deadline = ctx.now() + windowMs
  await store.save(task, wal, append)
  await ctx.jobs.start('organize.run', journalState(id, account, wal), task.jobId)
  return view(id, task)
}
function operation(action: string, summary: string, zh: string, method: 'POST' | 'GET' = 'POST') {
  const read = ['check', 'preview', 'status'].includes(action)
  const path =
    action === 'init'
      ? '/organize'
      : '/organize/{taskId}' +
        (action === 'status' ? '' : `/${action === 'propose' ? 'proposals' : action}`)
  const baseline = ['init', 'apply', 'check', 'undo'].includes(action)
  return {
    id: `organize.${action}`,
    summary,
    description: summary,
    zh: { summary: zh, description: zh },
    scope: read ? ('drive.read' as const) : ('drive.write' as const),
    effect: read ? ('read' as const) : ('write' as const),
    idempotent: read,
    mcp: { tool: read ? ('quark_organize_read' as const) : ('quark_organize' as const), action },
    rest: { method, path },
    skill: baseline ? [`files.organize.${action}`] : [],
    skillOptions: {
      ...cliOptions,
      '--base-dir': { omitted: 'Durable task replaces local directory' },
      '--task-dir': 'taskId',
      '--proposal-file': action === 'check' ? 'candidateIds' : 'candidateId',
      '--resume': { omitted: 'Use organize.resume' },
    },
  }
}
export const operations = [
  defineOperation({
    commit: 'local',
    ...operation('init', 'Create a workspace for file organisation.', '创建文件整理任务。'),
    input: z.strictObject({}),
    output: status,
    async run(ctx) {
      const id = crypto.randomUUID()
      const task: Task = { candidates: [], status: 'draft' }
      await storage(ctx.env, ctx.principal, id, await draftAccount(ctx)).save(
        task,
        [],
        [],
        ctx.stageLocal,
      )
      return view(id, task)
    },
  }),
  defineOperation({
    ...operation(
      'propose',
      'Replace draft candidates with version 4 proposals. This clears approval.',
      '提交第 4 版整理方案，替换草稿并清除原有批准。',
    ),
    commit: 'local',
    input: taskInput.extend({
      candidates: z
        .array(
          z.strictObject({
            candidateId,
            proposal: z
              .unknown()
              .describe(
                'Raw JSON checked per candidate by organize.check. Use {version:4,new_folders:[{plan_id,parent_fid,path}],operations:[{op:"move",to,items:[{fid,parent_fid,origin_name,new_name?}]}],target_root?,target_path?,source_scope?:[{fid,path}],unplanned?:[{name,reason,fid?}]}. Include both target fields together. Extra keys affect the digest.',
              ),
          }),
        )
        .min(1),
    }),
    output: z.object({ taskId, candidates: z.array(z.object({ candidateId, digest: hash })) }),
    async run(ctx, { taskId: id, candidates }) {
      const { task, store } = await load(ctx, id, true)
      editable(task)
      if (
        new Set(candidates.map((c) => c.candidateId)).size !== candidates.length ||
        candidates.some((c) => c.proposal === undefined)
      )
        throw new AppError('invalid_input')
      const next: Task = { status: 'draft', candidates: [] }
      const snapshots = { ids: [] as string[], parts: 0 }
      const expires = Date.now() + 60 * 60 * 1000
      for (const c of candidates) {
        const snapshot = await saveSnapshot(
          ctx.env,
          store.binding,
          c.proposal,
          expires,
          undefined,
          snapshots,
        )
        next.candidates.push({ id: c.candidateId, snapshot, digest: await digest(c.proposal) })
      }
      await store.save(next, [], [], ctx.stageLocal, snapshots)
      return {
        data: {
          taskId: id,
          candidates: next.candidates.map((c) => ({ candidateId: c.id, digest: c.digest })),
        },
      }
    },
  }),
  defineOperation({
    ...operation(
      'check',
      'Validate draft candidates and verify folder paths. Review all preview pages before approving.',
      '校验草稿及文件夹路径。批准前请查看所有预览页。',
    ),
    input: taskInput.extend({
      candidateIds: z.array(candidateId).min(1).optional(),
      cursor: z.string().regex(/^\d+$/).optional(),
    }),
    output: z.object({
      taskId,
      proposal_count: z.number(),
      code: z.literal('PROPOSAL_INVALID').optional(),
      results: z.array(
        z.object({
          candidateId,
          valid: z.boolean(),
          preview: previewSchema.optional(),
          errors: z.array(issue).optional(),
          errorCount: z.number().optional(),
        }),
      ),
    }),
    async run(ctx, { taskId: id, candidateIds, cursor }) {
      const { task, store, account } = await load(ctx, id, true)
      if (task.phase === 'undo') conflict('TASK_REVERTED')
      const candidates = candidateIds
        ? Array.from(new Set(candidateIds), (c) => selected(task, c))
        : task.candidates
      const start = Number(cursor ?? 0)
      const list = candidates.slice(start, start + 100)
      if (!list.length) throw new AppError('invalid_input')
      const results = []
      for (const c of list) {
        const { value, errors } = await store.candidate(c)
        if (account === offline && (value?.target_root || value?.source_scope?.length))
          throw new AppError('not_connected')
        if (value) errors.push(...(await scope(value, ctx.quark, account)))
        if (task.phase && task.approval?.digest !== c.digest)
          errors.unshift({
            field: 'digest',
            code: task.finished ? 'TASK_FINISHED' : 'PLAN_CHANGED',
          })
        const valid = !!value && !errors.length
        if (!task.phase) c.checked = valid
        if (!task.phase && !valid && task.approval?.candidateId === c.id) {
          task.approval = undefined
          task.status = 'draft'
        }
        results.push({
          candidateId: c.id,
          valid,
          ...(value && valid
            ? {
                preview: preview(
                  value,
                  c.digest,
                  '0',
                  Math.floor(100 / list.length),
                  Math.floor(38000 / list.length),
                ),
              }
            : {
                errors: errors.slice(0, Math.floor(100 / list.length)),
                errorCount: errors.length,
              }),
        })
      }
      if (!task.phase) await store.save(task)
      return {
        data: {
          taskId: id,
          proposal_count: candidates.length,
          code: results.some((r) => !r.valid) ? ('PROPOSAL_INVALID' as const) : undefined,
          results,
        },
        nextCursor:
          start + list.length < candidates.length ? String(start + list.length) : undefined,
      }
    },
  }),
  defineOperation({
    ...operation(
      'preview',
      'Review a checked proposal. Continue with nextCursor until absent.',
      '预览已校验的方案，使用下一页游标查看剩余内容。',
      'GET',
    ),
    input: taskInput.extend({ candidateId, cursor: z.string().regex(/^\d+$/).optional() }),
    output: previewSchema,
    async run(ctx, { taskId: id, candidateId, cursor }) {
      const { task, store } = await load(ctx, id, true)
      const c = selected(task, candidateId)
      const { value } = await store.candidate(c)
      if (!c.checked || !value) conflict('CHECK_REQUIRED')
      const data = preview(value, c.digest, cursor)
      return { data, nextCursor: data.nextCursor }
    },
  }),
  defineOperation({
    ...operation(
      'approve',
      'Record explicit user approval for the selected preview and its exact digest.',
      '用户明确同意后，按预览中的方案和完整摘要记录批准。',
    ),
    commit: 'local',
    input: exact,
    output: status,
    async run(ctx, { taskId: id, candidateId, digest }) {
      const { task, store } = await load(ctx, id)
      editable(task)
      const c = selected(task, candidateId)
      if (!c.checked || c.digest !== digest) conflict('CHECK_REQUIRED')
      task.approval = { candidateId, digest, by: owner(ctx.principal), at: ctx.now() }
      task.status = 'approved'
      await store.save(task, [], [], ctx.stageLocal)
      return view(id, task)
    },
  }),
  defineOperation({
    ...operation(
      'apply',
      'Apply the approved plan with its exact digest.',
      '按已批准的完整摘要执行方案。',
    ),
    input: exact,
    output: status,
    run: (ctx, i) => launch(ctx, i.taskId, 'apply', i),
  }),
  defineOperation({
    ...operation(
      'resume',
      'With explicit permission, continue apply or undo using the original batch ID.',
      '明确同意后，沿用原批次编号继续整理或撤销。',
    ),
    input: taskInput,
    output: status,
    run: (ctx, i) => launch(ctx, i.taskId, 'resume'),
  }),
  defineOperation({
    ...operation(
      'undo',
      'Undo all attempted changes in reverse order. This permanently stops forward work.',
      '按相反顺序撤销所有尝试过的变更，之后无法继续执行原方案。',
    ),
    confirm: 'token',
    effect: 'destructive',
    input: taskInput,
    output: status,
    async binding(ctx, input) {
      const { task, wal } = await undoSnapshot(ctx, input)
      return {
        organizeId: task.organizeId,
        digest: task.approval?.digest,
        phase: task.phase,
        length: wal.length,
      }
    },
    async preview(ctx, input) {
      const { task, wal } = await undoSnapshot(ctx, input)
      if (!task.phase) conflict('PLAN_MISSING')
      const count = wal.filter((e) => e.kind === 'intent' && e.phase === 'forward').length
      return (
        'Undo ' +
        count +
        ' attempted batches, including uncertain ones? This permanently stops this plan. 撤销已尝试的 ' +
        count +
        ' 批变更（包括结果未知的批次）？原方案将永久停止。'
      )
    },
    run: async (ctx, i) => launch(ctx, i.taskId, 'undo', undefined, await undoSnapshot(ctx, i)),
  }),
  defineOperation({
    ...operation(
      'status',
      'Check progress and server-reported success, failure and skip counts.',
      '查看进度，以及夸克返回的成功、失败和跳过数量。',
      'GET',
    ),
    input: taskInput,
    output: status,
    async run(ctx, { taskId }) {
      return view(taskId, (await load(ctx, taskId)).task)
    },
  }),
]
