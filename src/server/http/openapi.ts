import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from '@asteasolutions/zod-to-openapi'
import { z } from 'zod'
import { errors } from '../../shared/errors'
import { operations } from '../registry'
import { noticeSchema, wireInput, wireOutput } from '../registry/operation'
import { openOperations } from '../registry/principal'
import { examples } from './examples'

extendZodWithOpenApi(z)

const baseMessage = z.object({
  code: z.string(),
  message: z.string(),
  recovery: z.string(),
  retryable: z.boolean(),
  retryAfterMs: z.number().nonnegative().optional(),
  notice: noticeSchema.optional(),
  requestId: z.string(),
  existing: z.object({ kind: z.enum(['job', 'transfer']), id: z.string() }).optional(),
  upstream: z
    .object({ code: z.number(), message: z.string(), requestId: z.string().optional() })
    .optional(),
})
const preview = z.object({
  confirmationId: z.string(),
  summary: z.string(),
  expiresAt: z.number().int(),
})
const binary = {
  'application/octet-stream': { schema: { type: 'string' as const, format: 'binary' } },
}
const header = { schema: { type: 'string' as const } }
const validators = { ETag: header, 'Last-Modified': header }
const byteHeaders = {
  ...validators,
  'Content-Length': { schema: { type: 'integer' as const } },
  'Content-Disposition': header,
  'Accept-Ranges': header,
}
const range = { 'Content-Range': { ...header, required: true } }

export function openapi(locale = 'en') {
  const zh = locale === 'zh'
  const t = (en: string, cn: string) => (zh ? cn : en)
  const message = baseMessage.extend({
    issues: z
      .array(z.object({ path: z.string().max(160), message: z.string().max(200) }))
      .max(20)
      .optional()
      .describe(
        t(
          'Invalid fields, with dot-separated paths and zero-based indexes.',
          '有误的字段。路径用点分隔，序号从 0 开始。',
        ),
      ),
  })
  const samples = examples(zh)
  const reg = new OpenAPIRegistry()
  reg.registerComponent('securitySchemes', 'personal', { type: 'http', scheme: 'bearer' })
  const failure = (name: string, error: z.ZodObject) => reg.register(name, z.object({ error }))
  const common = failure('RequestError', message)
  const status = (n: number) =>
    failure(
      `Error${n}`,
      message.extend({
        code: z.enum(
          Object.keys(errors).filter(
            (k) =>
              errors[k as keyof typeof errors][0] === n &&
              !['confirmation_required', 'confirmation_changed'].includes(k),
          ),
        ),
      }),
    )
  const denied = status(401),
    forbidden = status(403),
    conflict = status(409).openapi({
      example: {
        error: {
          code: 'conflict',
          message: t('This request may already have run.', '此请求可能已执行。'),
          recovery: t(
            'Check this transfer before sending another request.',
            '请先查看这条传输记录。',
          ),
          retryable: false,
          requestId: 'example',
          existing: { kind: 'transfer', id: '5c7d8b4f-d33e-4eb0-9370-84c739ae3fa9' },
        },
      },
    }),
    limited = status(429)
  const approval = failure(
    'ConfirmationRequired',
    message.extend({ code: z.enum(['confirmation_required', 'confirmation_changed']), preview }),
  )
  const json = (description: string, schema: z.ZodType) => ({
    description,
    content: { 'application/json': { schema } },
  })
  for (const op of operations) {
    const method = op.rest.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'
    const input = wireInput(op)
    const sample = samples[op.id]
    if (!input.safeParse(sample).success) throw Error(`Invalid request example for ${op.id}`)
    const pathKeys = Array.from(op.rest.path.matchAll(/\{(\w+)\}/g), (m) => m[1])
    const entries = Object.entries(input.shape)
    const fields = z.strictObject(
      Object.fromEntries(entries.filter(([name]) => !pathKeys.includes(name))),
    )
    const example = Object.fromEntries(
      Object.entries(sample).filter(([name]) => !pathKeys.includes(name)),
    )
    const out = op.rest.stream === 'output',
      upload = op.rest.stream === 'input'
    const query = method === 'get' || method === 'delete' || upload
    const request = {
      headers: z.object({
        ...(op.effect === 'read'
          ? {}
          : {
              'Idempotency-Key': z
                .string()
                .regex(/^[!-~]{1,128}$/)
                .describe(t('Reuse only for an identical retry.', '仅在重试相同请求时复用。'))
                .optional(),
            }),
        ...(out
          ? {
              Range: z.string().openapi({ example: 'bytes=0-4095' }).optional(),
              'If-Range': z.string().openapi({ example: '"revision-1"' }).optional(),
              'If-None-Match': z.string().optional(),
            }
          : {}),
      }),
      params: z.object(Object.fromEntries(entries.filter(([name]) => pathKeys.includes(name)))),
      ...(query ? { query: fields } : {}),
      ...(!query || upload
        ? {
            body: {
              required: true,
              content: upload ? binary : { 'application/json': { schema: fields, example } },
            },
          }
        : {}),
    }
    const copy = zh && op.zh ? op.zh : op
    const path = `/api/v1${op.rest.path}`
    const url = path.replace(/\{(\w+)\}/g, (_, name) => encodeURIComponent(String(sample[name])))
    const search = query ? new URLSearchParams(example as Record<string, string>).toString() : ''
    const line = `${op.rest.method} ${url}${search ? `?${search}` : ''}`
    const scope =
      op.scope === 'job'
        ? t('the permission used to start this job', '启动此任务所用的权限')
        : openOperations.has(op.id)
          ? t('any permission', '任意权限')
          : op.scope
    reg.registerPath({
      method,
      path,
      operationId: op.id,
      summary: copy.summary,
      description: [
        copy.description,
        t('Permission: ', '所需权限：') + scope,
        t('Example (fictional values)', '示例（虚构数据）') +
          '\n\n    ' +
          line +
          (upload
            ? t('\n    [binary part]', '\n    [二进制分片]')
            : query
              ? ''
              : `\n    ${JSON.stringify(example)}`),
      ].join('\n\n'),
      request,
      responses: {
        ...(out
          ? {
              200: {
                description: t('Full response', '完整响应'),
                headers: byteHeaders,
                content: binary,
              },
              206: {
                description: t('Partial content', '部分内容'),
                headers: { ...byteHeaders, ...range },
                content: binary,
              },
              304: { description: t('Not modified', '未修改'), headers: validators },
              416: { description: t('Range not satisfiable', '请求范围无效'), headers: range },
            }
          : { 200: json(t('Success', '成功'), wireOutput(op)) }),
        401: {
          ...json(t('Supply a valid personal token', '请提供有效的个人令牌'), denied),
          headers: { 'WWW-Authenticate': header },
        },
        403: json(t('Check permissions and storage host', '请检查权限和存储域名'), forbidden),
        409: op.confirm
          ? json(
              t(
                'Conflict, confirmation_required or confirmation_changed. Show the preview, wait for approval and resend with confirmationId.',
                '请求冲突或需要确认。展示预览并征得同意后，携带 confirmationId 重新提交。',
              ),
              z.union([approval, conflict]),
            )
          : json(t('Conflict', '请求冲突'), conflict),
        429: json(t('Rate limited. Wait before retrying.', '请求过于频繁，请稍后重试。'), limited),
        default: json(t('Request error', '请求错误'), common),
      },
    })
  }
  const doc = new OpenApiGeneratorV31(reg.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: t('Quark Drive', '夸克网盘'),
      version: '1',
      description: t(
        'Quark errors include the upstream code and a safe explanation. Membership notices include the upgrade link in the text when available. Skip empty notices.',
        '夸克返回的错误包含错误码和脱敏后的说明。如有升级链接，会员提示正文已包含该链接。请跳过空提示。',
      ),
    },
    servers: [{ url: '/' }],
    security: [{ personal: [] }],
  })
  for (const p of Object.values(doc.paths ?? {})) {
    for (const method of ['get', 'post', 'put', 'delete'] as const) {
      const op = p?.[method]
      if (!op?.operationId) continue
      const example = samples[op.operationId]
      for (const param of op.parameters ?? [])
        if ('name' in param && param.name in example) param.example = example[param.name]
    }
  }
  // zod-to-openapi serializes Unicode expressions with a trailing /u.
  // JSON Schema patterns use Unicode mode implicitly.
  return JSON.parse(
    JSON.stringify(doc, (key, value) =>
      key === 'pattern' && typeof value === 'string' && value.endsWith('/u')
        ? value.slice(0, -2)
        : value,
    ),
  ) as typeof doc
}
