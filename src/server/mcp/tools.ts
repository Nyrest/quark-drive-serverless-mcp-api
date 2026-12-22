import {
  createMcpHandler,
  McpServer,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server'
import { z } from 'zod'
import { AppError, asAppError } from '../../shared/errors'
import { operations, execute, type OpContext, type OperationDef } from '../registry'
import { invalidInput } from '../registry/execute'
import { wireInput, wireOutput } from '../registry/operation'
import { allows } from '../registry/principal'
import { bundled } from '../quark/bundled.server'
import { skillsExtension } from './skills'
// These documented objects describe a share. Their fields are listed in its output schema.
const publicKeys = new Set(['token_info'])
export const secretKey = (key: string) =>
  /token|cookie|authorization|sign_?key|signed_?url/i.test(key) && !publicKeys.has(key)
function blocked(path: string) {
  console.error('Blocked output', path)
  return new AppError('internal')
}
export function guard(value: unknown, path = '') {
  if (Array.isArray(value) && value.length > 100) throw new AppError('too_large')
  if (
    typeof value === 'string' &&
    (/(?:qdm_|bearer |https?:\/\/\S+\?[^\s]*(?:signature|token|auth_key|expires)=)/i.test(value) ||
      // The client ID is public, and Quark puts it in its AI task IDs.
      value.includes(bundled.signKey))
  )
    throw blocked(path)
  if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      if (secretKey(k)) throw blocked(`${path}.${k}`)
      guard(v, `${path}.${k}`)
    }
}
const instructions =
  "Quark Drive files, sharing and transfers. If the quark-drive skill is not installed, call quark_guide first. It returns the skill and the commands that install its local script. Uploads and downloads run in that script, which reads and hashes files on the user's machine."
function safeText(value: unknown, published = false) {
  if (!published) guard(value)
  const text = JSON.stringify(value, (key, item) =>
    key === 'notice' && item?.text === '' ? undefined : item,
  )
  if (new TextEncoder().encode(text).length > 65536) throw new AppError('too_large')
  return text
}
// Preserve discovery and pass validation failures to our handler. Otherwise the SDK
// prints raw Zod messages (including submitted keys) in tool text.
function toolInput<T extends z.ZodObject>(
  schema: T,
): StandardSchemaWithJSON<unknown, z.ZodSafeParseResult<z.output<T>>> {
  return {
    '~standard': {
      version: 1,
      vendor: 'quark-drive',
      jsonSchema: schema['~standard'].jsonSchema,
      validate: (value) => ({ value: schema.safeParse(value) }),
    },
  }
}
export function registerTools(server: McpServer, ctx: OpContext) {
  const groups = new Map<string, Map<string, OperationDef>>()
  for (const op of operations) {
    if (!('tool' in op.mcp) || !allows(ctx.principal, op)) continue
    const { tool, action } = op.mcp
    if (!groups.has(tool)) groups.set(tool, new Map())
    groups.get(tool)?.set(action, op)
  }
  for (const [name, group] of groups) {
    const ops = [...group.values()]
    const choices = [...group].map(([action, op]) =>
      wireInput(op).safeExtend({ action: z.literal(action) }),
    )
    const inputSchema = z.object({
      request: z.discriminatedUnion('action', [choices[0], ...choices.slice(1)]),
    })
    const outputs = ops.map(wireOutput)
    const outputSchema = outputs.length === 1 ? outputs[0] : z.union(outputs)
    const description = ops
      .map(
        (o) =>
          o.description +
          (o.confirm === 'token'
            ? ' Show the summary and wait for explicit approval.'
            : o.confirm
              ? ' If confirmation is required or changed, show the latest summary and wait for explicit approval.'
              : ''),
      )
      .join(' ')
    server.registerTool(
      name,
      {
        description,
        inputSchema: toolInput(inputSchema),
        outputSchema,
        annotations: {
          readOnlyHint: ops.every((o) => o.effect === 'read'),
          destructiveHint: ops.some((o) => o.effect === 'destructive'),
          idempotentHint: ops.every((o) => o.idempotent),
          openWorldHint: true,
        },
      },
      async (parsed) => {
        try {
          if (!parsed.success) throw invalidInput(parsed.error.issues, true)
          const { request } = parsed.data
          const { action, ...fields } = request
          const op = group.get(String(action))
          if (!op) throw new AppError('forbidden')
          const result = await execute(op, ctx, fields)
          return {
            content: [{ type: 'text' as const, text: safeText(result, op.publicOutput) }],
            structuredContent: { ...result },
          }
        } catch (error) {
          let text: string
          try {
            text = safeText(asAppError(error).body(ctx.requestId))
          } catch {
            text = JSON.stringify(new AppError('internal').body(ctx.requestId))
          }
          return { isError: true, content: [{ type: 'text' as const, text }] }
        }
      },
    )
  }
}
export function mcp(request: Request, ctx: OpContext) {
  return createMcpHandler(() => {
    const server = new McpServer(
      { name: 'quark-drive', version: '0.1.0' },
      { instructions, extensions: [skillsExtension()] },
    )
    registerTools(server, ctx)
    return server
  }).fetch(request)
}
