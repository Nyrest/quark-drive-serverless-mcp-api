import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { defineOperation } from '../../registry/operation'
import { content } from '../transfer/download'
import { fid } from '../transfer/records'

const cap = 256 * 1024
export async function preview(response: Response, limit: number) {
  const data = new Uint8Array(limit)
  const reader = response.body?.getReader()
  let bytes = 0
  const total =
    response.headers.get('content-range')?.split('/')[1] ?? response.headers.get('content-length')
  let truncated = Number(total) > limit
  if (reader) {
    try {
      while (bytes < limit || (!total && !truncated)) {
        const { done, value } = await reader.read()
        if (done) break
        const take = Math.min(limit - bytes, value.byteLength)
        data.set(value.subarray(0, take), bytes)
        bytes += take
        if (take < value.byteLength) {
          truncated = true
          break
        }
      }
    } finally {
      await reader.cancel()
    }
  }
  for (const encoding of ['utf-8', 'gb18030'] as const) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(data.subarray(0, bytes), {
        stream: truncated,
      })
      if (!text.includes('\0')) return { text, encoding, truncated, bytes }
    } catch {
      /* Try the next supported encoding. */
    }
  }
  throw new AppError('invalid_input', 'Unsupported text encoding.', {
    recovery: 'Download the file and open it locally.',
  })
}
export const readText = defineOperation({
  id: 'files.read_text',
  summary: 'Preview text',
  description:
    'Read up to 256 KiB of UTF-8 or GB18030 text. Use a smaller byte limit for model previews.',
  zh: {
    summary: '预览文本',
    description: '读取最多 256 KiB 的 UTF-8 或 GB18030 文本。模型预览时请使用较小的字节上限。',
  },
  scope: 'drive.read',
  effect: 'read',
  idempotent: true,
  skill: [],
  rest: { method: 'GET', path: '/files/{fid}/text' },
  mcp: { tool: 'quark_browse', action: 'read_text' },
  input: z.strictObject({ fid, limit: z.coerce.number().int().positive().max(cap).optional() }),
  output: z.object({
    text: z.string(),
    encoding: z.enum(['utf-8', 'gb18030']),
    truncated: z.boolean(),
    bytes: z.number().int(),
  }),
  async run(ctx, { fid, limit = 8192 }) {
    const response = await content(ctx, fid, `bytes=0-${limit - 1}`)
    if (response.status === 416 && response.headers.get('content-range') !== 'bytes */0')
      throw new AppError('upstream')
    return { data: await preview(response, limit) }
  },
})
