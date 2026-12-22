import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { defineOperation } from '../../registry/operation'
import { cliOptions, readResult, view, jobFields } from '../share/results'
import type { Result, State } from './jobs'

const optional = z.string().optional()
const block = z.object({
  title: optional,
  sub_title: optional,
  text: optional,
  reasoning_text: optional,
})
const output = z.object({
  jobId: z.string(),
  ...jobFields,
  taskId: optional,
  attempts: z.number().optional(),
  progress: optional,
  outcome: z.enum(['completed', 'failed', 'unknown', 'timeout']).optional(),
  code: z.number().optional(),
  upstreamCode: z.number().optional(),
  message: optional,
  title: optional,
  finishReason: optional,
  text_block: block.optional(),
})

// Slice across fields, without normalizing Markdown or bisecting surrogate pairs.
export function pageBlock(answer: NonNullable<Result['answer']>, offset: number) {
  let available = 8000
  let position = 0
  const page: z.infer<typeof block> = {}
  for (const key of ['title', 'sub_title', 'text', 'reasoning_text'] as const) {
    const value = answer[key]
    if (typeof value !== 'string') continue
    const start = Math.max(0, offset - position)
    position += value.length
    if (start > value.length || (start === value.length && value.length > 0)) continue
    if (!available && value.length) return { page, nextCursor: String(position - value.length) }
    let end = Math.min(value.length, start + available)
    if (end < value.length && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff)
      end--
    page[key] = value.slice(start, end)
    available -= end - start
    if (end < value.length) return { page, nextCursor: String(position - value.length + end) }
  }
  if (offset > position) throw new AppError('invalid_input')
  return { page, nextCursor: undefined }
}

export const operations = [
  defineOperation({
    id: 'assistant.ask',
    commit: 'local',
    scope: 'ai',
    effect: 'write',
    idempotent: false,
    summary: 'Ask about files',
    description:
      'Start one summary or question for up to 100 IDs and 10,000 files including folder contents. This may consume quota. Never split or retry. Check assistant_result with the job ID.',
    zh: {
      summary: '询问文件内容',
      description:
        '对最多 100 个编号（含目录内容共限 10,000 个文件）进行总结或问答。可能消耗额度，请勿拆分或重试。使用任务编号查询结果。',
    },
    input: z.strictObject({
      intent: z.enum(['summary', 'qa']),
      query: z.preprocess(
        (value) => value ?? '',
        z.string().regex(/\S/, 'Enter the question or summary request. 请填写问题或总结要求。'),
      ),
      fids: z.preprocess(
        (value) => value ?? [],
        z
          .array(z.string().regex(/\S/, 'Replace the blank file ID. 请补全文件编号。'))
          .min(1, 'Select files or folders for the assistant. 请为助手选择文件或文件夹。'),
      ),
    }),
    output: z.object({ jobId: z.string(), ...jobFields }),
    rest: { method: 'POST', path: '/assistant' },
    mcp: { tool: 'quark_ai', action: 'ask' },
    skill: ['assistant.summary', 'assistant.qa'],
    skillOptions: { ...cliOptions, '--fid-list': 'fids' },
    async run(ctx, ask) {
      if (ask.fids.length > 100)
        throw new AppError(
          'invalid_input',
          `Selected ${ask.fids.length} IDs, maximum 100. 已选 ${ask.fids.length} 个编号，上限为 100。`,
          {
            recovery:
              'Review your selection. Do not split it to bypass quota. 请检查选择，请勿拆分绕过额度。',
            issues: [
              { path: 'fid_count', message: String(ask.fids.length) },
              { path: 'max_fid_count', message: '100' },
            ],
            upstream: {
              code: -1506,
              message: 'Too many files or folders. 文件或文件夹过多。',
            },
          },
        )
      const job = await ctx.jobs.start('assistant.ask', {
        accountKey: await ctx.quark.accountKey(),
        ask,
        time: 0,
        attempts: 0,
      } satisfies State)
      return { data: view(job) }
    },
  }),
  defineOperation({
    id: 'assistant.result',
    scope: 'ai',
    effect: 'read',
    idempotent: true,
    summary: 'Read an AI answer',
    description:
      'Poll by job ID. Follow nextCursor as cursor and concatenate each field in order. Display the final text and notice verbatim. Do not repeat the question after timeout.',
    zh: {
      summary: '查看回答',
      description:
        '用任务编号查询，按顺序使用下一页游标并拼接各字段，原样显示回答和提示。超时后请勿重复提问。',
    },
    input: z.strictObject({
      jobId: z.string().min(1),
      cursor: z.string().regex(/^\d+$/).optional(),
    }),
    output,
    rest: { method: 'GET', path: '/assistant/{jobId}' },
    mcp: { tool: 'quark_jobs', action: 'assistant_result' },
    skill: [],
    async run(ctx, { jobId, cursor }) {
      const { job, result } = await readResult<Result>(ctx, jobId, 'assistant.ask')
      const base = view(job)
      if (!result)
        return {
          data: {
            ...base,
            ...(job.summary?.startsWith('{')
              ? JSON.parse(job.summary)
              : { message: job.summary ?? undefined }),
          },
        }
      const { notice, answer, raw: _, ...fields } = result
      const { page, nextCursor } = answer
        ? pageBlock(answer, Number(cursor ?? 0))
        : { page: undefined, nextCursor: undefined }
      return {
        data: { ...base, ...fields, text_block: page },
        nextCursor,
        notice: !nextCursor ? notice : undefined,
      }
    },
  }),
]
