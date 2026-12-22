import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import { type Authorization, request, signedHeaders } from '../../src/server/quark/client'
import { normalize } from '../../src/server/quark/envelope'
import { restrictedFetch } from '../../src/server/quark/hosts'
import { dummy, fakeQuark } from '../fixtures/fake-quark'

const keys = {
  async resolve() {
    return dummy
  },
  async recordAuth() {},
  async reject() {
    throw Error('Unexpected rejection')
  },
}
const credentials = {
  userId: 'demo',
  accessToken: 'old',
  clientToken: 'client',
  deviceId: 'test',
  expiresAt: null,
}
const auth: Authorization = {
  current: async () => credentials,
  async update() {},
  async rotate() {},
}
const path = '/open/v1/file/list'
test('independent Node signature vector', async () => {
  const headers = await signedHeaders('post', path, dummy, 1700000000000)
  const expected = createHash('sha256')
    .update(`POST&/open/v1/file/list&1700000000000&${'x'.repeat(32)}`)
    .digest('hex')
  expect(headers.get('x-pan-token')).toEqual(expected)
})
test.each([
  ['detail', 'drive-pc.quark.cn/1/clouddrive/share/sharepage/v2/detail'],
  ['page_detail', 'drive-pc.quark.cn/1/clouddrive/share/sharepage/detail'],
  ['search', 'api-album.quark.cn/api/share/file/search'],
])('remap %s strips only signature fields', async (action, target) => {
  const fake = fakeQuark(
    Response.json({ status: 0 }),
    Response.json({ code: 0, status: 200, data: { ok: true } }),
  )
  await request({ path, method: 'GET' }, auth, keys, fake.send)
  const result = await request(
    {
      method: action === 'page_detail' ? 'GET' : 'POST',
      path: `/open/v1/share/${action}`,
      query: { page: 2 },
    },
    auth,
    keys,
    fake.send,
  )
  const [original, remap] = fake.calls
  expect(remap.url.origin + remap.url.pathname).toBe(`https://${target}`)
  expect(remap.url.searchParams.get('page')).toBe('2')
  expect(remap.url.searchParams.get('access_token')).toBe('old')
  if (action === 'search') expect(remap.url.searchParams.get('biz_scene')).toBe('share-search')
  else
    expect(Object.fromEntries(remap.url.searchParams)).toMatchObject({ pr: 'ucpro', fr: 'third' })
  expect([...original.headers.keys()].filter((k) => !remap.headers.has(k))).toEqual([
    'x-pan-client-id',
    'x-pan-tm',
    'x-pan-token',
  ])
  expect(Object.fromEntries(remap.headers)).toEqual({
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: 'Bearer old',
    'x-agent-id': 'quark-drive',
    'x-client-token': 'client',
    'x-pan-client-token': 'client',
  })
  expect(result.body.status).toBe(0)
})
test('share envelopes retain metadata, numeric code, hint and request ID', () => {
  const raw = {
    code: 41006,
    msg: 'missing',
    metadata: { req_id: 'id' },
    member_hint: 'hint',
    data: {},
  }
  expect(normalize(raw, false)).toEqual(raw)
  expect(normalize(raw, true)).toMatchObject({
    status: -1,
    errno: 41006,
    error_info: 'missing',
    req_id: 'id',
    member_hint: 'hint',
    metadata: raw.metadata,
  })
  expect(normalize({ ...raw, code: 2000000 }, true).status).toBe(0)
})
test.each([11001, 11017, 12003, 12004])(
  'exactly one replay for %s preserves signed options',
  async (errno) => {
    const error = { status: -1, errno }
    const fake = fakeQuark(Response.json(error), Response.json(error))
    let rotations = 0
    const state = {
      ...auth,
      current: async () => ({ ...credentials, accessToken: rotations ? 'updated' : 'old' }),
      async rotate() {
        rotations++
      },
    }
    await request({ method: 'POST', path, body: { task: 'demo' } }, state, keys, fake.send)
    expect(rotations).toBe(errno === 11001 ? 1 : 0)
    const [first, second] = fake.calls
    expect(fake.calls).toHaveLength(2)
    expect(first.url.href).toBe(second.url.href)
    expect(first.body).toBe(second.body)
    expect(first.headers.get('x-pan-token')).toBe(second.headers.get('x-pan-token'))
    expect(second.headers.get('authorization')).toBe(rotations ? 'Bearer updated' : 'Bearer old')
  },
)
test.each(['/open/v1/file/rename/batch', '/open/v1/dir/batch', '/open/v1/file/move'])(
  'accepted task suppresses replay %s',
  async (path) => {
    const fake = fakeQuark(
      Response.json(
        { errno: 11001, data: { task_id: 'ok' } },
        { headers: { 'x-new-access-token': 'new' } },
      ),
    )
    let updated = false
    const result = await request(
      { path, method: 'POST', body: { batch_id: 'id', action_type: 3 } },
      {
        ...auth,
        async update() {
          updated = true
        },
      },
      keys,
      fake.send,
    )
    expect(result.accepted && updated).toBe(true)
    expect(fake.calls).toHaveLength(1)
  },
)
test.each<{
  headers: Record<string, string>
  expected: Record<string, string>
}>([
  {
    headers: { range: 'bytes=0-', 'if-range': '"v1"' },
    expected: { range: 'bytes=0-', 'if-range': '"v1"' },
  },
  { headers: { range: 'bytes=0-' }, expected: {} },
  { headers: { 'if-range': '"v1"' }, expected: {} },
])(
  'storage redirects drop credentials and forward only paired range headers %#',
  async ({ headers, expected }) => {
    let i = 0
    await restrictedFetch(
      new URL('https://a.quark.cn/'),
      { headers: { Cookie: 'secret', Authorization: 'demo', ...headers } },
      undefined,
      async (_, init) => {
        if (!i++) return Response.redirect('https://b.quark.cn/')
        expect(Object.fromEntries(new Headers(init.headers))).toEqual(expected)
        return new Response()
      },
    )
    expect(i).toBe(2)
  },
)

test('user info uses Bearer and persisted device only', async () => {
  const fake = fakeQuark(Response.json({ status: 0 }))
  await request({ method: 'GET', path: '/open/v1/user/info' }, auth, keys, fake.send)
  expect([...fake.calls[0].url.searchParams.keys()]).toEqual(['device_id', 'req_id'])
  expect(fake.calls[0].headers.get('authorization')).toBe('Bearer old')
})
test('fatal auth and string codes do not replay', async () => {
  for (const errno of [11000, '11001', 42900]) {
    const fake = fakeQuark(Response.json({ errno, status: -1 }))
    const result = await request({ method: 'GET', path }, auth, keys, fake.send)
    expect(result.authError).toBe(errno === 11000)
    expect(fake.calls).toHaveLength(1)
  }
})

test('detected host header applies only to upload start', async () => {
  const fake = fakeQuark(Response.json({ status: 0 }), Response.json({ status: 0 }))
  for (const route of ['/open/v1/file/upload_pre', path]) {
    await request(
      { path: route, method: 'POST', body: { agent_id: 'codex' } },
      auth,
      keys,
      fake.send,
    )
  }
  expect(fake.calls.map((call) => call.headers.get('X-Agent-ID'))).toEqual(['codex', 'quark-drive'])
})
