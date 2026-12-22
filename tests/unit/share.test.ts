import { expect, test } from 'vitest'
import { parseShare } from '../../src/server/domain/share/handles'
import { guestRead, shareApi } from '../../src/server/quark/share'
import { request } from '../../src/server/quark/client'
import type { QuarkGateway, RequestSpec } from '../../src/server/quark/gateway'
import { fakeQuark, dummy } from '../fixtures/fake-quark'
import { pageBlock } from '../../src/server/domain/assistant'

test('only exact HTTPS Quark links or bare alphanumeric identifiers', () => {
  expect(parseShare('ABC123')).toEqual({ id: 'ABC123' })
  expect(parseShare('https://pan.quark.cn/s/ABC123?pwd=old', 'new')).toEqual({
    id: 'ABC123',
    passcode: 'new',
  })
  for (const url of [
    'http://pan.quark.cn/s/x',
    'https://evil.quark.cn/s/x',
    'https://pan.quark.cn:444/s/x',
    'https://pan.quark.cn@evil.test/s/x',
    'https://pan.quark.cn.evil.test/s/x',
    'https://pan.quark.cn/s/../s/x',
    'https://pan.quark.cn/s/x%2f',
    'https://pan.quark.cn/s/x?pwd=x&pwd=y',
    'a/b',
    '',
    'https://pan.quark.cn/s/x\\y',
  ])
    expect(() => parseShare(url)).toThrow()
})

test('remapped calls use only the fixed endpoints and both envelope styles', async () => {
  const fake = fakeQuark(
    ...[
      { status: 200, code: 0, data: {} },
      { status: 403, code: 41003, message: 'blocked' },
      { code: 2000000, metadata: { req_id: 'one' }, data: {} },
      { code: 400, metadata: { req_id: 'two' }, msg: 'missing' },
    ].map((r) => Response.json(r)),
  )
  const auth = {
    current: async () => ({ accessToken: 'fake-user', userId: 'a', expiresAt: null }),
    rotate: async () => {},
    update: async () => {},
  }
  const keys = { resolve: async () => dummy, recordAuth: async () => {}, reject: async () => {} }
  const api = shareApi(
    { request: (spec: RequestSpec) => request(spec, auth, keys, fake.send) } as QuarkGateway,
    'a',
  )
  expect((await api.detail('id')).body.status).toBe(0)
  expect((await api.page('id', 'test', '0', 2, 50)).body).toMatchObject({
    status: -1,
    errno: 41003,
    error_info: 'blocked',
  })
  expect((await api.search('id', 'test', 'q', 1, 3)).body).toMatchObject({
    status: 0,
    req_id: 'one',
  })
  expect((await api.search('id', 'test', 'q', 1, 3)).body).toMatchObject({
    status: -1,
    errno: 400,
    error_info: 'missing',
  })
  expect(fake.calls.slice(0, 3).map(({ url }) => url.hostname + url.pathname)).toEqual([
    'drive-pc.quark.cn/1/clouddrive/share/sharepage/v2/detail',
    'drive-pc.quark.cn/1/clouddrive/share/sharepage/detail',
    'api-album.quark.cn/api/share/file/search',
  ])
  for (const { url, headers } of fake.calls) {
    expect(headers.has('x-pan-token')).toBe(false)
    expect(url.searchParams.get(url.hostname.startsWith('drive') ? 'pr' : 'biz_scene')).toBe(
      url.hostname.startsWith('drive') ? 'ucpro' : 'share-search',
    )
  }
})

test('AI field pagination preserves verbatim Markdown at Unicode and field boundaries', () => {
  for (const text of ['🎁'.repeat(8000), `${'a'.repeat(7999)}🎁\r\n **a** `, 'a'.repeat(8000)]) {
    const answer = { text, reasoning_text: 'more' }
    let offset = 0,
      body = '',
      reason = ''
    for (;;) {
      const { page, nextCursor } = pageBlock(answer, offset)
      body += page.text ?? ''
      reason += page.reasoning_text ?? ''
      if (!nextCursor) break
      expect(Number(nextCursor)).toBeGreaterThan(offset)
      offset = Number(nextCursor)
    }
    expect({ body, reason }).toEqual({ body: text, reason: 'more' })
  }
})

test('guest identity is limited to remapped reads', async () => {
  const fake = fakeQuark(Response.json({ status: 200, code: 0, data: {} }))
  await guestRead({ method: 'POST', path: '/open/v1/share/detail' }, 'device', fake.send)
  expect(fake.calls[0].url.searchParams.get('access_token')).toBe('guest_placeholder')
  expect(() =>
    guestRead({ method: 'POST', path: '/open/v1/share/saveas' }, 'device', fake.send),
  ).toThrow()
  expect(fake.calls).toHaveLength(1)
})
