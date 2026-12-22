import { test, expect, vi } from 'vitest'
import { content, interval } from '../../src/server/domain/transfer/download'
import { preview } from '../../src/server/domain/files/read-text'
import { strategy } from '../../src/server/domain/transfer/upload'
import { operations } from '../../src/server/domain/transfer'
import { restrictedFetch } from '../../src/server/quark/hosts'
import { putPart, expiry } from '../../src/server/quark/transfer'
import type { OpContext } from '../../src/server/registry/operation'
import type { StreamOptions } from '../../src/server/quark/gateway'

function reader(
  size: number,
  stream: (url: string, options?: StreamOptions) => Promise<Response>,
  nearExpiry = false,
) {
  const controller = new AbortController()
  const request = vi.fn(async () => ({
    httpStatus: 200,
    body: {
      status: 0,
      data: {
        fid: 'file',
        size,
        file_name: 'file',
        download_url: nearExpiry
          ? 'https://cdn.quark.cn/file?Expires=120'
          : 'https://cdn.quark.cn/file',
      },
    },
  }))
  const ctx = {
    signal: controller.signal,
    now: () => 1000,
    quark: { accountKey: async () => 'one', request, stream },
  } as unknown as OpContext
  return { ctx, request, controller }
}
test('threshold boundaries and private actions', () => {
  expect([0, 10485760, 10485761, 104857600, 104857601].map(strategy)).toEqual([
    'form',
    'form',
    'prepositive',
    'prepositive',
    'postattribute',
  ])
  expect(operations.filter((op) => 'tool' in op.mcp).map((op) => op.id)).toEqual([
    'transfer.list',
    'transfer.get',
    'transfer.pair_script',
    'transfer.create_upload',
    'transfer.create_download',
    'transfer.resume',
    'transfer.cancel',
    'transfer.delete_record',
  ])
})
test('single, suffix, open and invalid ranges', () => {
  expect(interval('bytes=8-', 9)).toEqual({ start: 8, end: 8 })
  expect(interval('bytes=-3', 9)).toEqual({ start: 6, end: 8 })
  expect(interval('bytes=0-1000', 9)).toEqual({ start: 0, end: 8 })
  expect(interval('bytes=-30', 9)).toEqual({ start: 0, end: 8 })
  for (const range of [
    'bytes=9-',
    'bytes=-0',
    'bytes=-',
    'bytes=2-1',
    'bytes=1-2,4-5',
    'items=0-',
    'bytes=1e1-',
    'bytes=9007199254740992-',
  ])
    expect(interval(range, 9)).toBeNull()
})
test('near expiry renews, valid partial headers pass, sensitive ones are stripped', async () => {
  const stream = vi.fn(
    async () =>
      new Response('ab', {
        status: 206,
        headers: {
          'content-range': 'bytes 4-5/6',
          'content-length': '2',
          'set-cookie': 'private-marker',
          etag: '"old"',
        },
      }),
  )
  const { ctx, request } = reader(6, stream, true)
  const result = await content(ctx, 'file', 'bytes=4-', '"old"')
  expect(request).toHaveBeenCalledTimes(2)
  expect(stream).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      accountKey: 'one',
      range: 'bytes=4-',
      ifRange: '"old"',
      signal: ctx.signal,
    }),
  )
  expect(result.status).toBe(206)
  expect(result.headers.has('set-cookie')).toBe(false)
  expect(await result.text()).toBe('ab')
  expect(expiry(new URL('https://cdn.quark.cn/f?auth_key=17-ab'))).toBe(17000)
})
test('a full response stays 200 and mismatched 206 is cancelled', async () => {
  const cancel = vi.fn()
  const stream = vi
    .fn()
    .mockResolvedValueOnce(new Response('whole'))
    .mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel }), {
        status: 206,
        headers: { 'content-range': 'bytes 1-4/5' },
      }),
    )
  const { ctx } = reader(5, stream)
  const result = await content(ctx, 'file', 'bytes=2-')
  expect(result.status).toBe(200)
  expect(await result.text()).toBe('whole')
  await expect(content(ctx, 'file', 'bytes=2-')).rejects.toMatchObject({ code: 'upstream' })
  expect(cancel).toHaveBeenCalledOnce()
})
test('416 and metadata omit bytes', async () => {
  const stream = vi.fn(
    async () => new Response(null, { status: 416, headers: { 'content-range': 'bytes */5' } }),
  )
  const { ctx } = reader(5, stream)
  for (const range of ['bytes=2-', 'bytes=7-']) {
    const response = await content(ctx, 'file', range)
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */5')
  }
  const metadata = await content(ctx, 'file', undefined, undefined, true)
  expect(metadata.body).toBeNull()
  expect(metadata.headers.get('content-length')).toBe('5')
  expect(stream).toHaveBeenCalledOnce()
})
test('client cancellation reaches the source and no speculative file buffering occurs', async () => {
  const cancel = vi.fn(),
    pull = vi.fn((c: ReadableStreamDefaultController<Uint8Array>) => c.enqueue(new Uint8Array(128)))
  const { ctx } = reader(10485760, async () => new Response(new ReadableStream({ pull, cancel })))
  const response = await content(ctx, 'file')
  const source = response.body?.getReader()
  await source?.read()
  expect(pull.mock.calls.length).toBeLessThanOrEqual(2)
  await source?.cancel()
  expect(cancel).toHaveBeenCalledOnce()
})
test('3 GiB synthetic download remains a single bounded pass-through stream', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  const size = 3 * 1024 ** 3
  let sent = 0,
    received = 0,
    maxAhead = 0
  const source = new ReadableStream({
    pull(c) {
      if (sent === size) return c.close()
      sent += chunk.length
      maxAhead = Math.max(maxAhead, sent - received)
      c.enqueue(chunk)
    },
  })
  const { ctx } = reader(
    size,
    async () => new Response(source, { headers: { 'content-length': String(size) } }),
  )
  const response = await content(ctx, 'file')
  expect(response.body).toBe(source)
  const sink = response.body?.getReader()
  if (!sink) throw Error()
  for (;;) {
    const item = await sink.read()
    if (item.done) break
    received += item.value.byteLength
  }
  expect(received).toBe(size)
  expect(maxAhead).toBeLessThanOrEqual(2 * chunk.length)
})
test('UTF-8 truncation omits incomplete final character and cancels unread bytes', async () => {
  const cancel = vi.fn()
  const source = new ReadableStream({
    pull(c) {
      c.enqueue(new TextEncoder().encode('a欢迎'))
    },
    cancel,
  })
  expect(await preview(new Response(source), 3)).toEqual({
    text: 'a',
    bytes: 3,
    truncated: true,
    encoding: 'utf-8',
  })
  expect(cancel).toHaveBeenCalledOnce()
  expect((await preview(new Response(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])), 4)).encoding).toBe(
    'gb18030',
  )
})
test('reject oversize proxy before reading the client stream', async () => {
  const { ctx } = reader(1, async () => new Response())
  await expect(
    putPart(ctx, {
      n: 1,
      size: 95000001,
      url: 'https://cdn.quark.cn',
      headers: {},
      expiresAt: null,
    }),
  ).rejects.toMatchObject({ code: 'too_large' })
})
test.each([true, false])(
  'redirect drops credentials and forwards only conditional ranges (validator %s)',
  async (conditional) => {
    const seen: Headers[] = []
    const send = async (_url: URL, init: RequestInit) => {
      seen.push(new Headers(init.headers))
      return new Response(null, {
        status: 302,
        headers: { location: seen.length === 1 ? 'https://b.quark.cn/' : 'https://example.org/' },
      })
    }
    await expect(
      restrictedFetch(
        new URL('https://a.quark.cn/'),
        {
          headers: {
            cookie: 'fixture',
            authorization: 'fixture',
            range: 'bytes=0-',
            ...(conditional ? { 'If-Range': '"old"' } : {}),
          },
        },
        undefined,
        send,
      ),
    ).rejects.toMatchObject({ code: 'storage_host_unapproved', message: 'example.org' })
    expect(seen).toHaveLength(2)
    expect(Object.fromEntries(seen[1])).toEqual(
      conditional ? { 'if-range': '"old"', range: 'bytes=0-' } : {},
    )
  },
)
