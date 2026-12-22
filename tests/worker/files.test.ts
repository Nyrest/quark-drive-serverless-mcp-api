import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { test, expect, beforeAll } from 'vitest'
import { fixture } from './files-fixture'
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
test('cursor preserves the full query object, omits secrets and deduplicates exact FIDs across pages', async () => {
  const cursor = { version: '1', token: 'opaque', extra: 3 }
  const f = fixture(
    {
      status: 0,
      data: { last_page: false, file_list: [{ fid: 'x|a' }], next_query_cursor: cursor },
    },
    {
      status: 0,
      data: { last_page: true, file_list: [{ fid: 'x|a' }, { fid: 'y|a' }, { filename: 'no id' }] },
    },
  )
  const first = await f.call('files.list', {})
  expect(first.nextCursor).toBeTruthy()
  expect(JSON.stringify(first)).not.toContain('opaque')
  await expect(
    f.call('files.list', { cursor: first.nextCursor, parentFid: 'other' }),
  ).rejects.toMatchObject({ code: 'invalid_input' })
  const last = await f.call('files.list', { cursor: first.nextCursor })
  expect(last.data.files).toEqual([{ fid: 'y|a' }, { filename: 'no id' }])
  expect(f.sent[1].body).toEqual({
    parent_fid: '0',
    size: 100,
    sort: 'updated_at:desc',
    query_cursor: cursor,
  })
})
test('search crosses empty and duplicate-only pages before filtering, keeps distinct full FIDs', async () => {
  const rows = [
    [{ fid: 'x|a', size: 5 }],
    [],
    [{ fid: 'y|a', size: 20 }],
    [{ fid: 'z', size: 20 }, { fid: 'missing' }],
  ]
  const f = fixture(
    ...rows.map((file_list, i) => ({
      status: 0,
      data: { file_list, has_more: i < 3, search_id: 's' },
    })),
  )
  const result = await f.call('files.search', { keyword: 'the beach', minBytes: '10' })
  expect(result.data).toMatchObject({
    retrieved: 4,
    matched: 2,
    missingSize: 1,
    files: [{ fid: 'y|a' }, { fid: 'z' }],
    hasMore: false,
  })
  expect(f.sent[0]).toMatchObject({
    queryMode: 'file',
    transportRetry: true,
    body: { page: 1, keyword: 'the beach', search_type: 'mix', use_search_id: true },
  })
  expect(f.sent[0].body).not.toHaveProperty('parent_fid')
  expect(f.sent[3].body).toMatchObject({ page: 4, search_id: 's' })
})
test('long tq_gap returns continuation without fetching the next page', async () => {
  const f = fixture(
    {
      status: 0,
      data: { last_page: false, next_query_cursor: { version: 'a', token: 'b' } },
      metadata: { tq_gap: 60000 },
    },
    { status: 0, data: { last_page: true } },
  )
  let now = Date.now()
  f.ctx.now = () => now
  const r = await f.call('files.list', { all: true })
  expect(r.data.retryAfterMs).toBe(60000)
  expect(f.sent).toHaveLength(1)
  now += 60000
  expect((await f.call('files.list', { all: true, cursor: r.nextCursor })).data.hasMore).toBe(false)
})
test('omitted folder destination is discovered and individual errors kept', async () => {
  const f = fixture(
    { status: 0, data: { fid: 'created' } },
    { status: -1, errno: 40123 },
    { status: 0, data: { parent_fid: 'p', filename: 'b', full_path: [{ file_name: 'a' }] } },
  )
  expect((await f.call('files.create_folders', { paths: ['a/b', 'bad'] })).data).toMatchObject({
    placement: 'quark',
    results: [{ fid: 'created', absolutePath: '/a/b', parentFid: 'p' }, { errno: 40123 }],
  })
  expect(f.sent[0].body).toEqual({ dir_path: 'a/b' })
})
test('moves resolve paths for synchronous and accepted results', async () => {
  const f = fixture(
    { status: 0, data: { filename: 'folder', full_path: [{ file_name: 'parent' }] } },
    { status: 0, data: {} },
    { status: -1, errno: 42 },
    { status: 0, data: { task_id: 'move' } },
    { status: 0, data: { status: 1 } },
    { status: 0, data: { status: 2 } },
    { status: 0, data: { filename: 'folder' } },
    { status: 0, data: { finish: true } },
  )
  const input = { fids: ['a'], targetFid: 't' }
  await expect(
    f.call('files.move', { ...input, fids: Array(101).fill('a') }),
  ).rejects.toMatchObject({ code: 'invalid_input' })
  expect((await f.call('files.move', input)).data).toMatchObject({
    ...input,
    status: 'completed',
    move_path: '/parent/folder',
  })
  expect((await f.call('files.move', input)).data).toMatchObject({
    status: 'accepted',
    taskId: 'move',
  })
  expect(await f.step()).toMatchObject({ status: 'running', delayMs: 1000 })
  expect(await f.step()).toMatchObject({ status: 'completed' })
  expect((await f.call('files.move', input)).data.status).toBe('completed')
})
test('a retried cursor returns its own rows and keeps new FIDs with earlier fingerprints', async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ fid: String(i) }))
  const second = Array.from({ length: 100 }, (_, i) => ({ fid: `s|${i}` }))
  const f = fixture(
    ...[first, second, second, [{ fid: 't|1' }, { fid: 'other' }]].map((rows, i) => ({
      status: 0,
      data: { has_more: i !== 3, file_list: rows, search_id: 'same' },
    })),
  )
  const base = { all: true, keyword: 'docs' }
  const r = await f.call('files.search', base)
  const next = { ...base, cursor: r.nextCursor }
  const page = await f.call('files.search', next)
  expect(page.data.files).toHaveLength(100)
  expect((await f.call('files.search', next)).data).toEqual(page.data)
  expect(
    (await f.call('files.search', { ...base, cursor: page.nextCursor })).data.files,
  ).toMatchObject([{ fid: 't|1' }, { fid: 'other' }])
})
test('metadata includes self and strict ancestor names for multiple FIDs', async () => {
  const f = fixture({
    status: 0,
    data: { filename: 'n', file_type: '1', full_path: [{ file_name: 'a' }, { missing: 'b' }] },
  })
  const result = await f.call('files.metadata', { fid: '0', fids: '["whole|id"]' })
  expect(result.data.files).toMatchObject([
    { absolutePath: '/' },
    { fid: 'whole|id', absolutePath: '/a/b/n' },
  ])
  expect(f.sent[0].query).toEqual({ fid: 'whole|id', fetch_full_path: 1 })
})

test('single page filters are documented and combined filtering keeps distinct full FIDs across continuations', async () => {
  const { operations } = await import('../../src/server/domain/files')
  const op = operations.find((o) => o.id === 'files.search')
  expect(op?.description).toMatch(/per page|each page/i)
  const f = fixture(
    {
      status: 0,
      data: { file_list: [{ fid: 'a|X', size: 4 }], has_more: true, search_id: 'search' },
      metadata: { tq_gap: 8000 },
    },
    { status: 0, data: { file_list: [{ fid: 'b|X', size: 20 }], has_more: false } },
  )
  const query = { keyword: 'x', minBytes: 5, all: true }
  let now = Date.now()
  f.ctx.now = () => now
  const first = await f.call('files.search', query)
  expect(first.nextCursor).toBeTruthy()
  now += 9000
  const last = await f.call('files.search', { ...query, cursor: first.nextCursor })
  expect(last.data).toMatchObject({ files: [{ fid: 'b|X' }], retrieved: 2, matched: 1 })
})
test.each(['files.list', 'files.search'])(
  '%s retains full paths beside normalized ancestor fields',
  async (id) => {
    const full_path = Array.from({ length: 65 }, (_, i) => ({
      fid: String(i),
      file_name: `d${i}`,
      other: 'omit',
    }))
    const f = fixture({
      status: 0,
      data: {
        last_page: true,
        has_more: false,
        file_list: [{ fid: 'a', full_path }, { fid: 'b' }],
      },
    })
    const r = await f.call(id, id === 'files.search' ? { keyword: 'x' } : {})
    expect(r.data.files).toMatchObject([
      {
        fid: 'a',
        full_path,
        ancestors: full_path.slice(0, 64).map((a) => ({ fid: a.fid, name: a.file_name })),
      },
      { fid: 'b' },
    ])
  },
)
test('search emits only the last applicable membership notice and retains a safe URL', async () => {
  const url = 'https://pan.quark.cn/vip#/offer?source=search'
  const f = fixture(
    { status: 0, member_hint: 'earlier', data: { file_list: [], has_more: true, search_id: 's' } },
    {
      status: 0,
      member_hint: 'last',
      metadata: { skill_vip_url: url },
      data: { file_list: [], has_more: true },
    },
    { status: 0, data: { file_list: [], has_more: false } },
  )
  const query = { keyword: 'x', all: false }
  const a = await f.call('files.search', query)
  const b = await f.call('files.search', { ...query, cursor: a.nextCursor })
  const c = await f.call('files.search', { ...query, cursor: b.nextCursor })
  expect(a.notice).toBeUndefined()
  expect(b.notice).toBeUndefined()
  expect(c.notice).toMatchObject({ text: `last\n\n[去升级](${url})`, url })
})
test('quiet suppresses notices on final answers and errors, and list never returns one', async () => {
  const hint = {
    member_hint: 'limit',
    metadata: { skill_vip_url: 'https://pan.quark.cn/vip#/offer?source=search' },
  }
  const f = fixture(
    { ...hint, status: 0, data: { file_list: [], has_more: false } },
    { ...hint, status: -1, errno: 32003 },
    { ...hint, status: 0, data: { last_page: true } },
  )
  expect((await f.call('files.search', { keyword: 'x', quiet: true })).notice).toBeUndefined()
  const failure = await f.call('files.search', { keyword: 'x', quiet: 'true' }).catch((e) => e)
  expect(failure.options.upstream.code).toBe(32003)
  expect(failure.options.notice).toBeUndefined()
  expect((await f.call('files.list', {})).notice).toBeUndefined()
})
test('search error retains the hint and code but drops unsafe upgrade links', async () => {
  const f = fixture({
    status: -1,
    errno: 32004,
    member_hint: 'limit',
    metadata: { skill_vip_url: 'https://pan.quark.cn/vip?access_token=redacted' },
  })
  const failure = await f.call('files.search', { keyword: 'x' }).catch((e) => e)
  expect(failure.options).toMatchObject({ upstream: { code: 32004 }, notice: { text: 'limit' } })
  expect(failure.options.notice.url).toBeUndefined()
})
test('a paused move resumes the known task without sending the move again', async () => {
  const f = fixture(
    { status: -1, errno: 42 },
    { status: 0, data: { task_id: 'move' } },
    { status: -1, errno: 11000 },
    { status: 0, data: { status: 2 } },
  )
  await f.call('files.move', { fids: ['file'], targetFid: 'target' })
  expect(await f.step()).toMatchObject({
    status: 'paused',
    pauseReason: 'reconnect',
    resumable: true,
  })
  expect(await f.step()).toMatchObject({ status: 'completed' })
  expect(f.sent.map((s) => s.method)).toEqual(['GET', 'POST', 'GET', 'GET'])
})

test('search links work with empty sp, including the browse hint above five rows', async () => {
  const f = fixture({
    status: 0,
    data: {
      file_list: Array.from({ length: 6 }, (_, i) => ({ fid: String(i) })),
      has_more: false,
      total: 20,
    },
  })
  const { data } = await f.call('files.search', { keyword: 'x' })
  expect(data).toMatchObject({
    total: 20,
    checkAllLink: expect.stringMatching(/sp=$/),
    browse_hint: expect.stringContaining('Quark'),
  })
  expect(data.check_all_link).toBe(data.checkAllLink)
  expect(data.files).toHaveLength(6)
  expect((data.files as { check_link: string }[])[0].check_link).toContain('sp=&preview_fid=0')
})
test('folder failures expose safe Quark diagnostics and recovery', async () => {
  const f = fixture(
    { status: -1, errno: 42, agent_msg: 'Name already exists' },
    { status: -1, errno: 43, error_info: 'token=hidden' },
  )
  const { data } = await f.call('files.create_folders', { paths: ['a', 'b'] })
  expect(data.results).toMatchObject([
    { errno: 42, message: 'Name already exists', recovery: expect.stringContaining('parent') },
    { errno: 43, message: 'Could not create the folder.' },
  ])
})
test.each([
  ['files.list', {}, 'list the folder'],
  ['files.search', { keyword: 'x' }, 'search'],
  ['files.move', { fids: ['file'], targetFid: '0' }, 'move the files'],
] as const)('%s has a specific fallback', async (id, input, part) => {
  const f = fixture({ status: -1, errno: 42000 })
  await expect(f.call(id, input)).rejects.toMatchObject({
    message: expect.stringContaining(part),
    options: { upstream: { code: 42000 }, recovery: expect.any(String) },
  })
})
