import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { beforeAll, test, expect, vi } from 'vitest'
import { AppError } from '../../src/shared/errors'
import { context } from '../../src/server/registry/context'
import { execute } from '../../src/server/registry/execute'
import { operations } from '../../src/server/domain/transfer'
import { dashboard } from '../../src/server/domain/transfer/dashboard'
import {
  createUpload,
  challenge,
  pre,
  hash,
  finish,
  resume,
} from '../../src/server/domain/transfer/upload'
import { authorize, acknowledge, page, proxy } from '../../src/server/domain/transfer/parts'
import { get, local, progress } from '../../src/server/domain/transfer/records'
import {
  createDownload,
  downloadContent,
  downloadGrant,
} from '../../src/server/domain/transfer/download'
import { preview } from '../../src/server/domain/files/read-text'
import type { RequestSpec, QuarkReply } from '../../src/server/quark/gateway'
import { allowedUrl } from '../../src/server/quark/hosts'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const request = new Request('https://example.org/')
const digests = { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) }
const h = [0, 1, 2, 3, 4294967295]
const P = 10485761
const response = (data: unknown, errno = 0): QuarkReply => ({
  accepted: false,
  authError: false,
  httpStatus: 200,
  body: { data, status: errno ? -1 : 0, errno },
})
const part = (n: number, expired = false) => ({
  part_number: n,
  upload_url: `https://storage.quark.cn/sample${expired ? '?Expires=1' : ''}`,
  signature_info: { signature: 'fixture-only' },
})
const done = { finish: true, fid: 'file' }
function fake(size: number) {
  const ctx = context(
    env,
    { kind: 'pat', id: 'one', scopes: new Set(['transfer']) },
    request,
    crypto.randomUUID(),
  )
  let now = Date.now()
  ctx.now = () => now
  const calls: RequestSpec[] = []
  const replies: QuarkReply[] = []
  const generation = 4
  const start = vi.fn(async () => ({
    generation,
    seed1: '0'.repeat(32),
    reservation: 'fixture',
    expiresAt: now + 300000,
  }))
  const prepare = vi.fn(async (_reservation: string, _body: Record<string, unknown>) =>
    response({ task_id: 'private-task', part_size: P, upload_urls: [part(1)] }),
  )
  ctx.quark = {
    ...ctx.quark,
    async accountKey() {
      return 'account'
    },
    prepareUpload: start,
    uploadPre: prepare,
    async status() {
      return {
        phase: 'connected',
        generation,
        expiresAt: null,
        lastSuccessAt: null,
        nextRefreshAt: null,
      }
    },
    async request<T>(spec: RequestSpec) {
      if (spec.accountKey !== 'account') throw new AppError('account_changed')
      if (spec.path === '/open/v1/file/info') {
        expect(spec.query).toMatchObject({ fetch_full_path: 1 })
        return response({
          full_path: [{ file_name: 'Inbox' }],
        }) as QuarkReply<T>
      }
      calls.push(spec)
      const reply = replies.shift()
      if (!reply) throw new Error('Unexpected upstream operation')
      return reply as QuarkReply<T>
    },
  }
  async function create(agentId?: 'codex') {
    const { jobId: id } = await createUpload(ctx, {
      name: 'one.txt',
      size,
      agentId,
    })
    const { challengeId, seed1 } = await challenge(ctx, id)
    const code = btoa('x'.repeat(Math.min(size, 8)))
    const input = {
      id,
      challengeId,
      seed1,
      seed2: seed1,
      code1: code,
      code2: code,
      ...(size <= 10485760 ? { ...digests, formH: h } : {}),
    }
    return input
  }
  async function begin() {
    const proof = await create()
    const { record } = await pre(ctx, proof)
    return { id: record.id, attempt: String(record.attempt) }
  }
  return {
    ctx,
    calls,
    replies,
    prepare,
    create,
    begin,
    tick: () => {
      now += 1000
    },
  }
}
test.each([0, 10485760, P, 104857601])(
  'instant pre at %i bytes, proof consumed once',
  async (size) => {
    const { ctx, create, prepare } = fake(size)
    const proof = await create()
    prepare.mockResolvedValueOnce(response(done))
    const result = await pre(ctx, proof)
    expect(result.record).toMatchObject({
      status: 'success',
      instant: true,
      destination: 'chosen by Quark',
      fullPath: '夸克网盘/Inbox',
    })
    const body = prepare.mock.calls[0][1]
    expect(body).not.toHaveProperty('pdir_fid')
    expect(body.agent_id).toBe('quark-drive')
    if (size <= 10485760)
      expect(body).toMatchObject({
        ...digests,
        part_info_list: [{ part_size: size, parallel_sha1_ctx: { part_offset: 0, h } }],
      })
    else expect(body).toMatchObject({ sha1: '', hash_update: true })
    await expect(pre(ctx, proof)).rejects.toMatchObject({ code: 'upload_challenge_expired' })
  },
)
test('only uploads may use the Aliyun buckets that belong to Quark', async () => {
  const bucket = new URL('https://ccp-sz3-sz-1500000000.oss-cn-shenzhen.aliyuncs.com/part')
  await expect(allowedUrl(bucket, env.DB, true)).resolves.toBeUndefined()
  await expect(allowedUrl(bucket, env.DB)).rejects.toMatchObject({
    code: 'storage_host_unapproved',
  })
  for (const host of [
    'other.oss-cn-shenzhen.aliyuncs.com',
    'ccp-sz3-sz-1500000000.oss-cn-shenzhen.aliyuncs.com.example.org',
    'ccp-sz3-sz-1500000000.example.aliyuncs.com',
    'a.ccp-sz3-sz-1500000000.oss-cn-shenzhen.aliyuncs.com',
  ])
    await expect(allowedUrl(new URL(`https://${host}`), env.DB, true)).rejects.toMatchObject({
      code: 'storage_host_unapproved',
    })
})
test('an upload Quark cannot place asks for a folder instead of choosing one', async () => {
  const { ctx, create, prepare } = fake(3)
  const proof = await create()
  const refused = response(null, 14001)
  refused.body.error_info = '参数错误: [upload dir blank]'
  refused.body.member_hint = ''
  prepare.mockResolvedValueOnce(refused)
  await expect(pre(ctx, proof)).rejects.toMatchObject({
    code: 'destination_required',
    options: {
      upstream: { code: 14001, message: refused.body.error_info },
      notice: { text: '' },
    },
  })
  expect(prepare).toHaveBeenCalledOnce()
  expect(await get(ctx, proof.id)).toMatchObject({
    status: 'failed',
    errorCode: 'destination_required',
  })
})
test('challenge and records reject a different job, generation or principal', async () => {
  const { ctx, create, prepare } = fake(3)
  const a = await create(),
    b = await create()
  await expect(pre(ctx, { ...a, id: b.id })).rejects.toMatchObject({
    code: 'upload_challenge_expired',
  })
  await expect(
    get({ ...ctx, principal: { ...ctx.principal, id: 'two' } }, a.id),
  ).rejects.toMatchObject({ code: 'not_found' })
  const status = await ctx.quark.status()
  ctx.quark.status = async () => ({ ...status, generation: 5 })
  await expect(pre(ctx, a)).rejects.toMatchObject({ code: 'upload_challenge_expired' })
  expect(prepare).not.toHaveBeenCalled()
})
test.each([P, 104857601])('instant hash at %i bytes', async (size) => {
  const { ctx, begin, replies, calls } = fake(size)
  const task = await begin()
  if (size > P) {
    replies.push(response({ upload_urls: [part(1)] }))
    await authorize(ctx, { ...task, parts: [{ n: 1, size: P }] })
  }
  replies.push(response(done))
  expect(await hash(ctx, { ...task, ...digests })).toMatchObject({
    status: 'success',
    instant: true,
  })
  expect(calls.at(-1)?.body).toMatchObject(digests)
})
test('form upload persists its quoted ETag, double finish and deletion stay local', async () => {
  const { ctx, begin, replies, calls } = fake(0)
  const task = await begin()
  await acknowledge(ctx, { ...task, parts: [{ n: 1, etag: '"ok"' }] })
  replies.push(response(done))
  const first = await finish(ctx, task)
  expect(first).toMatchObject({
    status: 'success',
    current: 0,
    total: 0,
    percent: 100,
  })
  expect(await finish(ctx, task)).toEqual(first)
  expect(calls[0].body).toMatchObject({ part_info_list: [{ part_number: 1, etag: '"ok"' }] })
  await local(ctx, task.id, true)
  expect(calls).toHaveLength(1)
})
test('missing ack, authoritative ETags across pages, grant renewal and 43009', async () => {
  const { ctx, begin, replies, calls } = fake(P + 5)
  const task = await begin()
  replies.push(response({}))
  await hash(ctx, { ...task, ...digests })
  for (const bad of [
    { n: 3, size: 5 },
    { n: 1, size: 1 },
    { n: 2, size: 5, h, offset: 1 },
  ]) {
    await expect(authorize(ctx, { ...task, parts: [bad] })).rejects.toMatchObject({
      code: 'invalid_input',
    })
  }
  replies.push(
    response({ upload_urls: [part(1, true), part(2)] }),
    response({ upload_urls: [part(2), part(1)] }),
  )
  const { grants } = await authorize(ctx, {
    ...task,
    parts: [
      { n: 1, size: P },
      { n: 2, size: 5, offset: P, h },
    ],
  })
  expect(grants.map((g) => g.n)).toEqual([1, 2])
  expect(calls.at(-1)?.body).toMatchObject({
    part_info_list: [{ part_number: 1 }, { parallel_sha1_ctx: { part_offset: P, h } }],
  })
  await acknowledge(ctx, { ...task, parts: [{ n: 1, etag: 'local' }] })
  await expect(finish(ctx, task)).rejects.toMatchObject({ code: 'conflict' })
  replies.push(
    response({
      finish_status: 0,
      uploaded_parts: [{ part_number: 1, etag: 'remote' }],
      next_part_number_marker: 1,
    }),
    response({ finish_status: 0, uploaded_parts: [{ part_number: 2, etag: 'recovered' }] }),
  )
  await resume(ctx, task.id)
  expect((await page(ctx, task)).data.parts).toEqual([
    { n: 1, etag: 'remote' },
    { n: 2, etag: 'recovered' },
  ])
  replies.push(response(null, 43009), response({}), response(done))
  expect((await finish(ctx, task)).status).toBe('success')
  expect(calls.slice(-3).map((x) => x.path.split('/').pop())).toEqual([
    'upload_finish',
    'hash',
    'upload_finish',
  ])
})
test('explains the download size limit', async () => {
  const { ctx, replies } = fake(1)
  replies.push(response(null, 23018))
  await expect(createDownload(ctx, 'big')).rejects.toMatchObject({
    options: { upstream: { code: 23018 }, recovery: expect.stringContaining('Quark app') },
  })
})
test('finish quotes the bare ETags Quark lists on resume', async () => {
  const { ctx, begin, replies, calls } = fake(2 * P)
  const task = await begin()
  replies.push(response({}))
  await hash(ctx, { ...task, ...digests })
  const tags = ['45D508A5C2CBB4A74367D95A8336849B', '4C1E82D98E7FCFE7602EF803194DE248']
  replies.push(
    response({
      finish_status: 0,
      uploaded_parts: tags.map((etag, i) => ({ part_number: i + 1, etag: i ? `"${etag}"` : etag })),
    }),
    response(done),
  )
  await resume(ctx, task.id)
  await finish(ctx, task)
  expect(calls.find((c) => c.path.endsWith('upload_finish'))?.body).toMatchObject({
    part_info_list: tags.map((etag, i) => ({ part_number: i + 1, etag: `"${etag}"` })),
  })
})
test('43006 discards attempt and stale grants, account switch stops reconciliation', async () => {
  const { ctx, begin, replies, calls } = fake(P)
  const task = await begin()
  ctx.quark.accountKey = async () => 'changed'
  await expect(resume(ctx, task.id)).rejects.toMatchObject({ code: 'account_changed' })
  expect(calls).toHaveLength(0)
  ctx.quark.accountKey = async () => 'account'
  replies.push(response(null, 43006))
  expect((await resume(ctx, task.id)).attempt).toBeUndefined()
  await expect(acknowledge(ctx, { ...task, parts: [{ n: 1, etag: 'old' }] })).rejects.toMatchObject(
    { code: 'conflict' },
  )
  expect(await challenge(ctx, task.id)).toHaveProperty('challengeId')
})
test('proxy enforces content length and streams the granted part only', async () => {
  const { ctx, begin } = fake(3)
  const task = await begin()
  ctx.request = new Request(request.url, {
    method: 'PUT',
    headers: { 'content-length': '2' },
    body: 'xx',
  })
  await expect(proxy(ctx, { ...task, n: 1 })).rejects.toMatchObject({ code: 'invalid_input' })
  ctx.request = new Request(request.url, {
    method: 'PUT',
    headers: { 'content-length': '3' },
    body: 'abc',
  })
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    expect(init?.body).toBe(ctx.request?.body)
    expect(new Headers(init?.headers).get('content-length')).toBe('3')
    return new Response(null, { headers: { etag: 'confirmed' } })
  })
  try {
    expect((await proxy(ctx, { ...task, n: 1 })).etag).toBe('confirmed')
  } finally {
    spy.mockRestore()
  }
})
test('folder failures block descendants and explicit destinations support skip', async () => {
  const { ctx, replies, calls } = fake(2)
  replies.push(response(null, 32003))
  await expect(
    createUpload(ctx, { name: 'folder', size: 0, directory: true }),
  ).rejects.toMatchObject({ code: 'upstream' })
  const ui = await dashboard(request, async () => ({ userId: 'owner', sessionId: 'session' }))
  const [folder] = (await ui.list({})).data.items
  expect(folder.status).toBe('failed')
  await expect(
    createUpload(ctx, { name: 'child', size: 1, parentId: folder.id }),
  ).rejects.toMatchObject({ code: 'conflict' })
  expect(calls).toHaveLength(1)
  replies.push(response({ last_page: true, file_list: [{ filename: 'child' }] }))
  const skipped = await createUpload(ctx, {
    name: 'child',
    size: 1,
    parentFid: '0',
    policy: 'skip',
  })
  expect(skipped.record.status).toBe('skipped')
  await expect(
    dashboard(request, async () => {
      throw new AppError('unauthorized')
    }),
  ).rejects.toMatchObject({ code: 'unauthorized' })
})
test('progress coalesces, direct grants require PAT scope and stay out of public results', async () => {
  const { ctx, replies, tick } = fake(8)
  const data = {
    fid: 'file',
    file_name: 'demo',
    size: 8,
    download_url: 'https://cdn.quark.cn/file',
  }
  replies.push(response(data), response(data))
  const { jobId: id } = await createDownload(ctx, 'file')
  await progress(ctx, { id, transferred: 2 })
  expect((await progress(ctx, { id, transferred: 4 })).transferred).toBe(2)
  tick()
  expect((await progress(ctx, { id, transferred: 4 })).transferred).toBe(4)
  await expect(downloadGrant(ctx, id)).rejects.toMatchObject({ code: 'forbidden' })
  ctx.principal.scopes = new Set(['transfer', 'transfer.direct'])
  ctx.quark.downloadHeaders = async () => ({ generation: 4, headers: { Cookie: 'private-marker' } })
  expect((await downloadGrant(ctx, id)).headers.Cookie).toBe('private-marker')
  for (const op of operations.filter((op) => 'tool' in op.mcp && op.effect === 'read')) {
    const result = await execute(op, ctx, op.id === 'transfer.list' ? {} : { id })
    expect(JSON.stringify(result)).not.toMatch(/private-marker|cdn\.quark|private-task/)
  }
})
test('storage host blocked until explicitly approved', async () => {
  const url = new URL('https://storage.example.org/data')
  await expect(allowedUrl(url, env.DB)).rejects.toMatchObject({ code: 'storage_host_unapproved' })
  await env.DB.prepare('INSERT INTO approved_hosts(host,approved_at) VALUES(?,?)')
    .bind(url.host, Date.now())
    .run()
  await allowedUrl(url, env.DB)
})
test('GB18030 text preview in workerd', async () => {
  expect((await preview(new Response(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])), 4)).text).toBe(
    '中文',
  )
})

test('REST grants never leak to MCP, log calls, or plaintext transfer rows', async () => {
  const { ctx, create } = fake(3)
  const { id, ...proof } = await create()
  const { rest } = await import('../../src/server/http/rest')
  const { mcp } = await import('../../src/server/mcp/tools')
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  )
  try {
    const result = await rest(
      new Request(`https://example.org/api/v1/uploads/${id}/pre`, {
        method: 'POST',
        body: JSON.stringify(proof),
      }),
      ctx,
    )
    expect((await result.json<{ data: { grant: { n: number } } }>()).data.grant.n).toBe(1)
    const call = await mcp(
      new Request('https://example.org/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'quark_transfers', arguments: { request: { action: 'get', id } } },
        }),
      }),
      ctx,
    )
    const raw = await call.text()
    expect(raw).toContain(id)
    const rows = await env.DB.prepare('SELECT * FROM transfers JOIN transfer_parts ON job=id').all()
    const leaked = /fixture-only|private-task|storage\.quark|authorization|upload_url/i.test(
      JSON.stringify([raw, rows.results, ...spies.map((spy) => spy.mock.calls)]),
    )
    expect(leaked).toBe(false)
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})
test('100 part grants and acks are keyed by number, postattribute hash comes last', async () => {
  const { ctx, begin, replies, calls } = fake(P * 100)
  const task = await begin()
  const parts = Array.from({ length: 100 }, (_, i) => ({
    n: i + 1,
    size: P,
    ...(i ? { offset: i * P, h } : {}),
  }))
  replies.push(response({ upload_urls: parts.map((p) => part(p.n)).reverse() }))
  const batch = await authorize(ctx, { ...task, parts })
  expect(batch.grants[99].n).toBe(100)
  await acknowledge(ctx, { ...task, parts: parts.map((p) => ({ n: p.n, etag: String(p.n) })) })
  replies.push(response({}), response(done))
  await hash(ctx, { ...task, ...digests })
  expect((await finish(ctx, task)).status).toBe('success')
  expect(calls.at(-1)?.body?.part_info_list).toHaveLength(100)
})
test('directory tree uses the actual parent and paginated collision checks', async () => {
  const { ctx, calls, replies } = fake(3)
  replies.push(response({ fid: 'folder' }))
  const dir = await createUpload(ctx, { name: 'folder', directory: true, size: 0 })
  expect(calls[0].body).toEqual({ dir_path: 'folder' })
  replies.push(
    response({
      file_list: [{ filename: 'a.txt' }],
      last_page: false,
      next_query_cursor: { version: '1', token: 'next' },
    }),
    response({ file_list: [{ filename: 'a (1).txt' }], last_page: true }),
  )
  const child = await createUpload(ctx, {
    name: 'a.txt',
    size: 3,
    parentId: dir.jobId,
    policy: 'keep_both',
  })
  expect(child.record).toMatchObject({
    name: 'a (2).txt',
    parentFid: 'folder',
    parentId: dir.jobId,
  })
  expect(calls.at(-1)?.body).toMatchObject({
    parent_fid: 'folder',
    query_cursor: { version: '1', token: 'next' },
  })
})
test('finish cannot dispatch twice while the first commit is in flight', async () => {
  const { ctx, begin } = fake(2)
  const task = await begin()
  await acknowledge(ctx, { ...task, parts: [{ n: 1, etag: 'e' }] })
  let release = () => {}
  const block = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = () => {}
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  ctx.quark.request = async <T>() => {
    entered()
    await block
    return response(done) as QuarkReply<T>
  }
  const first = finish(ctx, task)
  await started
  try {
    await expect(finish(ctx, task)).rejects.toMatchObject({ code: 'conflict' })
  } finally {
    release()
  }
  expect((await first).status).toBe('success')
  expect((await finish(ctx, task)).status).toBe('success')
})

function operation(name: string) {
  const op = operations.find((o) => o.id === `transfer.${name}`)
  if (!op) throw Error(name)
  return op
}
test.each([true, false])(
  'publication orders cancellation and subsecond completion, cancel first %s',
  async (cancelFirst) => {
    const { ctx, replies } = fake(3)
    replies.push(
      response({
        fid: 'demo',
        size: 3,
        file_name: 'demo',
        download_url: 'https://cdn.quark.cn/file',
      }),
    )
    const { jobId: id } = await createDownload(ctx, 'demo')
    const publish = () =>
      execute(
        operation('publish'),
        { ...ctx, idempotencyKey: crypto.randomUUID() },
        { id, size: 3 },
      )
    const complete = () => progress(ctx, { id, status: 'completed', transferred: 3 })
    expect(operation('publish')).toMatchObject({
      scope: 'transfer',
      rest: { method: 'POST', path: '/downloads/{id}/publish' },
      mcp: { restOnly: expect.any(String) },
    })
    await expect(complete()).rejects.toMatchObject({ code: 'conflict' })
    await expect(execute(operation('publish'), ctx, { id, size: 2 })).rejects.toMatchObject({
      code: 'invalid_input',
    })
    await progress(ctx, { id, transferred: 2 })
    if (cancelFirst) {
      await local(ctx, id, false)
      await expect(publish()).rejects.toMatchObject({ code: 'transfer_cancelled', status: 409 })
      await expect(complete()).rejects.toMatchObject({ code: 'transfer_cancelled' })
      expect((await get(ctx, id)).status).toBe('cancelled')
      return
    }
    const first = await publish()
    expect(first.data).toMatchObject({ status: 'publishing', transferred: 3 })
    expect(await publish()).toEqual(first)
    await expect(local(ctx, id, false)).rejects.toMatchObject({
      status: 409,
      code: 'transfer_finishing',
    })
    expect((await resume(ctx, id)).status).toBe('publishing')
    expect((await progress(ctx, { id, transferred: 0, status: 'failed' })).status).toBe(
      'publishing',
    )
    expect((await complete()).status).toBe('completed')
    expect((await complete()).status).toBe('completed')
  },
)
test('a publishing record can be removed', async () => {
  const { ctx, replies } = fake(3)
  replies.push(
    response({
      fid: 'demo',
      size: 3,
      file_name: 'demo',
      download_url: 'https://cdn.quark.cn/file',
    }),
  )
  const { jobId: id } = await createDownload(ctx, 'demo')
  await execute(operation('publish'), ctx, { id, size: 3 })
  await local(ctx, id, true)
  await expect(get(ctx, id)).rejects.toMatchObject({ code: 'not_found' })
})
test('a failed receipt rolls back local creation and cleanup, exact retries share one ID', async () => {
  const { ctx } = fake(3)
  const input = { name: 'sample', size: 3 }
  ctx.idempotencyKey = crypto.randomUUID()
  const create = () => execute(operation('create_upload'), ctx, input)
  const fail = () =>
    env.DB.prepare(
      "CREATE TRIGGER stop_last BEFORE UPDATE ON idempotency BEGIN SELECT RAISE(ABORT,'injected failure'); END",
    ).run()
  const restore = () => env.DB.prepare('DROP TRIGGER stop_last').run()
  await fail()
  await expect(create()).rejects.toThrow()
  await restore()
  expect(
    await env.DB.prepare("SELECT count(*) n FROM transfers WHERE name='sample'").first('n'),
  ).toBe(0)
  const [a, b] = await Promise.all([create(), create()])
  expect(a).toEqual(b)
  expect(await create()).toEqual(a)
  expect(
    await env.DB.prepare("SELECT count(*) n FROM transfers WHERE name='sample'").first('n'),
  ).toBe(1)
  const id = (a.data as { jobId: string }).jobId
  const remove = () => execute(operation('delete_record'), ctx, { id })
  await fail()
  await expect(remove()).rejects.toThrow()
  await restore()
  expect((await get(ctx, id)).id).toBe(id)
  expect(await remove()).toEqual(await remove())
})
test('an uncertain directory creation reports the owned transfer without repeating the mutation', async () => {
  const { ctx, calls } = fake(0)
  ctx.idempotencyKey = 'directory'
  const create = () =>
    execute(operation('create_upload'), ctx, { name: 'dir', directory: true, size: 0 })
  await expect(create()).rejects.toThrow()
  const id = await env.DB.prepare("SELECT id FROM transfers WHERE name='dir'").first('id')
  expect(id).toBeTypeOf('string')
  expect(await get(ctx, String(id))).toMatchObject({
    status: 'paused',
    errorCode: 'outcome_unknown',
    recovery: 'inspect_destination',
  })
  await expect(create()).rejects.toMatchObject({
    code: 'conflict',
    options: { existing: { kind: 'transfer', id } },
  })
  const { mcp } = await import('../../src/server/mcp/tools')
  const response = await mcp(
    new Request('https://example.org/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          name: 'quark_transfers_change',
          arguments: {
            request: { action: 'create_upload', name: 'dir', directory: true, size: 0 },
          },
        },
      }),
    }),
    ctx,
  )
  const message = await response.text()
  expect(message).toContain('existing')
  expect(message).toContain(String(id))
  expect(calls).toHaveLength(1)
  const other = { ...ctx, principal: { ...ctx.principal, id: 'other' } }
  await expect(execute(operation('cancel'), other, { id })).rejects.toMatchObject({
    code: 'not_found',
  })
})

test('simultaneous publish and cancel admit exactly one winner and classify the loser', async () => {
  const { ctx, replies } = fake(3)
  replies.push(
    response({
      fid: 'demo',
      size: 3,
      file_name: 'demo',
      download_url: 'https://cdn.quark.cn/file',
    }),
  )
  const { jobId: id } = await createDownload(ctx, 'demo')
  const outcomes = await Promise.allSettled([
    execute(operation('publish'), { ...ctx, idempotencyKey: 'race-save' }, { id, size: 3 }),
    execute(operation('cancel'), { ...ctx, idempotencyKey: 'race-cancel' }, { id }),
  ])
  const { status } = await get(ctx, id)
  const published = status === 'publishing'
  expect(['publishing', 'cancelled']).toContain(status)
  expect(outcomes[published ? 0 : 1]).toMatchObject({
    status: 'fulfilled',
    value: { data: { status } },
  })
  expect(outcomes[published ? 1 : 0]).toMatchObject({
    status: 'rejected',
    reason: { code: published ? 'transfer_finishing' : 'transfer_cancelled', status: 409 },
  })
})

const fileInfo = {
  // Quark answers with an ID that differs from the one requested.
  fid: 'returned-by-quark',
  file_name: 'sample',
  size: 6,
  download_url: 'https://cdn.quark.cn/file',
}
function partial(start: number, headers: Record<string, string> = {}) {
  return new Response('abc', {
    status: 206,
    headers: { 'Content-Range': `bytes ${start}-${start + 2}/6`, ...headers },
  })
}
async function proxyJob(updated_at?: number) {
  const { ctx, replies, calls } = fake(6)
  const info = { ...fileInfo, updated_at }
  replies.push(response(info))
  const { jobId: id } = await createDownload(ctx, info.fid)
  const stream = vi.fn<typeof ctx.quark.stream>()
  ctx.quark.stream = stream
  const { rest } = await import('../../src/server/http/rest')
  const read = (start: number, metadata = false, principal = ctx.principal, ifRange?: string) =>
    rest(
      new Request(
        `https://example.org/api/v1/downloads/${id}/content${metadata ? '?metadata=true' : ''}`,
        {
          headers: {
            Range: `bytes=${start}-${start + 2}`,
            ...(ifRange ? { 'If-Range': ifRange } : {}),
          },
        },
      ),
      { ...ctx, principal },
    )
  return { ctx, replies, calls, id, read, stream, info }
}
test('job content binds owner, live account and active transfer before lookup', async () => {
  const { ctx, id, read, calls, stream } = await proxyJob()
  await expect(read(0, false, { ...ctx.principal, id: 'other' })).rejects.toMatchObject({
    code: 'not_found',
  })
  ctx.quark.accountKey = async () => 'other'
  await expect(read(0, true)).rejects.toMatchObject({ code: 'account_changed' })
  ctx.quark.accountKey = async () => 'account'
  await local(ctx, id, false)
  await expect(read(0)).rejects.toMatchObject({ code: 'transfer_cancelled' })
  expect(calls).toHaveLength(1)
  expect(stream).not.toHaveBeenCalled()
})
test('a replacement uses the old account even after a lost creation reply', async () => {
  const { ctx, id, replies, calls, info, stream, read } = await proxyJob(1)
  const changed = { ...info, updated_at: 2 }
  replies.push(response(changed))
  await expect(read(0)).rejects.toMatchObject({ code: 'transfer_changed' })
  const op = operation('create_download')
  const key = crypto.randomUUID()
  const replace = (idempotencyKey = key) =>
    execute(op, { ...ctx, idempotencyKey }, { replaces: id })
  ctx.quark.accountKey = async () => 'other'
  await expect(replace()).rejects.toMatchObject({ code: 'account_changed' })
  expect(calls).toHaveLength(2)
  ctx.quark.accountKey = async () => 'account'
  replies.push(response(changed))
  const created = await replace()
  const next = (created.data as { jobId: string }).jobId
  expect(created.data).toMatchObject({ record: { fid: info.fid, replaces: id } })
  ctx.quark.accountKey = async () => 'other'
  expect(await replace()).toEqual(created)
  await expect(replace(crypto.randomUUID())).rejects.toMatchObject({ code: 'account_changed' })
  await expect(downloadContent(ctx, next)).rejects.toMatchObject({ code: 'account_changed' })
  await expect(progress(ctx, { id: next, transferred: 1 })).rejects.toMatchObject({
    code: 'account_changed',
  })
  expect(calls).toHaveLength(3)
  expect(stream).not.toHaveBeenCalled()
  ctx.quark.accountKey = async () => 'account'
  expect((await replace(crypto.randomUUID())).data).toEqual(created.data)
  replies.push(response(changed))
  stream.mockResolvedValueOnce(partial(0))
  expect(await (await downloadContent(ctx, next, 'bytes=0-2')).text()).toBe('abc')
})
test.each(['dir', 'pre', 'hash', 'finish'])(
  'lost %s outcome blocks reissue and permits only reconciliation',
  async (step) => {
    const { ctx, prepare, create, begin, replies } = fake(step === 'finish' ? 0 : P)
    const error = new AppError('outcome_unknown')
    let id: string
    const send = ctx.quark.request
    if (step === 'dir') {
      ctx.quark.request = async () => {
        throw error
      }
      await expect(createUpload(ctx, { name: 'lost-dir', size: 0, directory: true })).rejects.toBe(
        error,
      )
      id = String(
        await env.DB.prepare("SELECT id FROM transfers WHERE name='lost-dir'").first('id'),
      )
    } else if (step === 'pre') {
      const proof = await create()
      id = proof.id
      prepare.mockRejectedValueOnce(error)
      await expect(pre(ctx, proof)).rejects.toBe(error)
      await expect(challenge(ctx, id)).rejects.toMatchObject({ code: 'outcome_unknown' })
    } else {
      const task = await begin()
      id = task.id
      if (step === 'finish') await acknowledge(ctx, { ...task, parts: [{ n: 1, etag: 'tag' }] })
      ctx.quark.request = async () => {
        throw error
      }
      const submit = () =>
        step === 'finish' ? finish(ctx, task) : hash(ctx, { ...task, ...digests })
      await expect(submit()).rejects.toBe(error)
      ctx.quark.request = send
      await expect(submit()).rejects.toMatchObject({ code: 'outcome_unknown' })
    }
    const known = step === 'hash' || step === 'finish'
    expect(await get(ctx, id)).toMatchObject({
      status: 'paused',
      errorCode: 'outcome_unknown',
      recovery: known ? 'reconcile' : 'inspect_destination',
    })
    if (known) {
      replies.push(response({}, 43006), response({ finish_status: 2, fid: 'recovered' }))
      await expect(resume(ctx, id)).rejects.toMatchObject({ code: 'outcome_unknown' })
      expect(await get(ctx, id)).not.toHaveProperty('restart')
      const result = await resume(ctx, id)
      expect(result).toMatchObject({ status: 'success', fid: 'recovered' })
      expect(result).not.toHaveProperty('errorCode')
    } else await expect(resume(ctx, id)).rejects.toMatchObject({ code: 'outcome_unknown' })
  },
)
test.each(['etag', 'last-modified'])(
  'job pins first %s and rejects a different representation',
  async (key) => {
    const { stream, read, replies, info } = await proxyJob()
    const first = key === 'etag' ? '"one"' : 'Tue, 22 Dec 2026 12:00:00 GMT'
    replies.push(response(info), response(info), response(info))
    const changed = partial(3, {
      [key]: key === 'etag' ? '"two"' : 'Tue, 22 Dec 2026 13:00:00 GMT',
    })
    stream.mockResolvedValueOnce(partial(0, { [key]: first })).mockResolvedValueOnce(changed)
    expect(new TextDecoder().decode(await (await read(0)).arrayBuffer())).toBe('abc')
    const meta = await read(0, true)
    expect(meta.body).toBeNull()
    expect(meta.headers.get(key)).toBe(first)
    await expect(read(3)).rejects.toMatchObject({ status: 409, code: 'transfer_changed' })
    expect(changed.bodyUsed).toBe(true)
    expect(stream).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ accountKey: 'account', range: 'bytes=3-5', ifRange: first }),
    )
  },
)
test('parallel first ranges cannot pin two identities', async () => {
  const { stream, read, replies, info } = await proxyJob()
  replies.push(response(info), response(info))
  stream.mockImplementation(async (_, options) =>
    options?.range === 'bytes=0-2' ? partial(0, { etag: '"one"' }) : partial(3, { etag: '"two"' }),
  )
  const results = await Promise.allSettled([read(0), read(3)])
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
  expect(results).toContainEqual(
    expect.objectContaining({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'transfer_changed' }),
    }),
  )
  for (const result of results) if (result.status === 'fulfilled') await result.value.body?.cancel()
})
test.each([{ size: 9 }, { updated_at: 2 }, { file_name: 'different' }])(
  'job rejects changed lookup identity %o',
  async (change) => {
    const { stream, read, replies, info } = await proxyJob(1)
    replies.push(response(info), response({ ...info, ...change }))
    stream.mockResolvedValueOnce(partial(0))
    await (await read(0)).body?.cancel()
    await expect(read(3)).rejects.toMatchObject({ code: 'transfer_changed' })
    expect(stream).toHaveBeenCalledOnce()
  },
)
test('resume without any validators must restart at zero', async () => {
  const { ctx, stream, id, read, replies, info } = await proxyJob()
  replies.push(response(info), response(info), response(info))
  stream.mockResolvedValueOnce(partial(0)).mockResolvedValueOnce(partial(3))
  await (await read(0)).body?.cancel()
  await resume(ctx, id)
  await expect(read(3)).rejects.toMatchObject({ code: 'transfer_changed' })
})
test('encoded partial response never establishes a job validator', async () => {
  const { stream, read, replies, info } = await proxyJob()
  replies.push(response(info), response(info))
  stream
    .mockResolvedValueOnce(partial(0, { 'Content-Encoding': 'gzip', etag: '"bad"' }))
    .mockResolvedValueOnce(partial(0, { 'Content-Encoding': 'IDENTITY', etag: '"good"' }))
  await expect(read(0)).rejects.toMatchObject({ code: 'upstream' })
  expect(new TextDecoder().decode(await (await read(0)).arrayBuffer())).toBe('abc')
})
test('hash accepts absent data including on 43009 and finish remains strict', async () => {
  const { begin, ctx, replies } = fake(P)
  const task = await begin()
  replies.push(
    response(undefined),
    response({ upload_urls: [part(1)] }),
    response(null, 43009),
    response(null),
    response({ finish: true }),
  )
  expect((await hash(ctx, { ...task, ...digests })).reported).toBe(true)
  await authorize(ctx, { ...task, parts: [{ n: 1, size: P }] })
  await acknowledge(ctx, { ...task, parts: [{ n: 1, etag: 'a' }] })
  await expect(finish(ctx, task)).rejects.toMatchObject({ code: 'upstream' })
  expect(replies).toHaveLength(0)
})
test.each([0, 43006])(
  'known form discard survives reads and clears on replacement, code %i',
  async (code) => {
    const { ctx, create, prepare, replies } = fake(3)
    const proof = await create()
    const { id } = proof
    expect(await resume(ctx, id)).not.toHaveProperty('restart')
    await pre(ctx, proof)
    replies.push(response({ finish_status: 0, uploaded_parts: [] }, code))
    expect(await resume(ctx, id)).toMatchObject({ restart: 'discarded', status: 'pending' })
    expect(await get(ctx, id)).toMatchObject({ restart: 'discarded' })
    const fresh = await challenge(ctx, id)
    prepare.mockResolvedValueOnce(response(done))
    const result = await pre(ctx, { ...proof, challengeId: fresh.challengeId })
    expect(result.record).not.toHaveProperty('restart')
  },
)
test.each([
  [P, true],
  [104857601, false],
] as const)('hash reuse semantics by strategy at %i bytes', async (size, instant) => {
  const { ctx, begin, replies } = fake(size)
  const task = await begin()
  replies.push(response({ ...done, same_path_file_reused: false }))
  expect((await hash(ctx, { ...task, ...digests })).instant).toBe(instant)
})
test('resumed prepositive hash respects a negative reuse flag', async () => {
  const { ctx, begin, replies } = fake(P)
  const task = await begin()
  replies.push(response({ finish_status: 0 }), response({ ...done, same_path_file_reused: false }))
  await resume(ctx, task.id)
  expect((await hash(ctx, { ...task, ...digests })).instant).toBe(false)
})
test('upload notices surface only at completion, with safe upgrade URL', async () => {
  const { ctx, create, prepare } = fake(1)
  const proof = await create()
  const reply = response(done)
  Object.assign(reply.body, {
    member_hint: 'Upgrade storage',
    metadata: { skill_vip_url: 'https://pan.quark.cn/upgrade?from=drive' },
  })
  prepare.mockResolvedValueOnce(reply)
  const result = await execute(operation('pre'), ctx, proof)
  expect(result.notice).toMatchObject({
    text: 'Upgrade storage\n\n[去升级](https://pan.quark.cn/upgrade?from=drive)',
    url: 'https://pan.quark.cn/upgrade?from=drive',
  })
  expect((await execute(operation('list'), ctx, {})).notice).toBeUndefined()
  expect((await execute(operation('resume'), ctx, { id: proof.id })).notice).toBeUndefined()
})
test.each([32003, 32004])(
  'quota error %i retains its hint without a credential-bearing link',
  async (errno) => {
    const { ctx, create, prepare } = fake(1)
    const proof = await create()
    const reply = response(null, errno)
    Object.assign(reply.body, {
      member_hint: 'Review your limits',
      metadata: { skill_vip_url: 'https://pan.quark.cn/upgrade?token=fixture' },
    })
    prepare.mockResolvedValueOnce(reply)
    const err = await execute(operation('pre'), ctx, proof).catch((e: AppError) =>
      e.body('request'),
    )
    expect(err).toMatchObject({
      error: {
        upstream: { code: errno },
        notice: { text: 'Review your limits' },
        recovery: expect.stringContaining(errno === 32003 ? 'space' : 'single-file'),
      },
    })
    expect(JSON.stringify(err)).not.toContain('fixture')
  },
)
test.each(['txt', '.txt', 'a.TXT'])('derive MIME from an actual suffix for %s', async (name) => {
  const { ctx, prepare } = fake(0)
  const { jobId: id } = await createUpload(ctx, { name, size: 0 })
  const { challengeId, seed1 } = await challenge(ctx, id)
  prepare.mockResolvedValueOnce(response(done))
  await pre(ctx, {
    id,
    challengeId,
    seed1,
    seed2: seed1,
    code1: '',
    code2: '',
    formH: h,
    ...digests,
  })
  expect(prepare.mock.calls[0][1].format_type).toBe(
    name === 'a.TXT' ? 'text/plain' : 'application/octet-stream',
  )
})
test('transfer list accepts mixed case, canonical records stay lowercase', async () => {
  const { ctx, replies } = fake(3)
  ctx.principal = { ...ctx.principal, id: 'filter' }
  const { jobId: id } = await createUpload(ctx, { name: 'file', size: 3 })
  await progress(ctx, { id, transferred: 1, status: 'paused' })
  replies.push(response(fileInfo))
  const download = await createDownload(ctx, fileInfo.fid)
  await progress(ctx, { id: download.jobId, transferred: 2, status: 'paused' })
  for (const state of ['PAUSED', 'Paused']) {
    for (const direction of ['upload', 'download']) {
      expect((await execute(operation('list'), ctx, { state, direction })).data).toMatchObject({
        items: [{ status: 'paused', direction }],
      })
    }
  }
})

test('job preserves caller If-Range and never turns a 200 into partial bytes', async () => {
  const { stream, read, replies, info, ctx } = await proxyJob()
  replies.push(response(info), response(info))
  stream
    .mockResolvedValueOnce(partial(0, { etag: '"one"' }))
    .mockResolvedValueOnce(new Response('abcdef', { headers: { etag: '"one"' } }))
  await (await read(0)).body?.cancel()
  const whole = await read(3, false, ctx.principal, '"other"')
  expect(whole.status).toBe(200)
  expect(new TextDecoder().decode(await whole.arrayBuffer())).toBe('abcdef')
  expect(stream).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ ifRange: '"other"' }),
  )
})
test('resumed ranges can rely on stable update time without response validators', async () => {
  const { ctx, id, stream, read, replies, info } = await proxyJob(500)
  replies.push(response(info), response(info))
  stream.mockResolvedValueOnce(partial(0)).mockResolvedValueOnce(partial(3))
  await (await read(0)).body?.cancel()
  await resume(ctx, id)
  expect(new TextDecoder().decode(await (await read(3)).arrayBuffer())).toBe('abc')
})
test('43009 re-report returns the final notice and negative reuse indication exactly once', async () => {
  const { ctx, begin, replies, calls } = fake(P)
  const task = await begin()
  const report = response({ ...done, same_path_file_reused: false })
  report.body.member_hint = 'Final quota'
  const before = response({})
  before.body.member_hint = 'Intermediate quota'
  replies.push(before, response({ upload_urls: [part(1)] }), response(null, 43009), report)
  expect((await execute(operation('hash'), ctx, { ...task, ...digests })).notice).toBeUndefined()
  await authorize(ctx, { ...task, parts: [{ n: 1, size: P }] })
  await acknowledge(ctx, { ...task, parts: [{ n: 1, etag: 'a' }] })
  const first = await execute(operation('finish'), ctx, task)
  expect(first).toMatchObject({
    data: { status: 'success', instant: false },
    notice: { text: 'Final quota' },
  })
  expect(await execute(operation('finish'), ctx, task)).toEqual(first)
  expect(calls).toHaveLength(4)
})
test('terminal reconciliation preserves only the final notice', async () => {
  const { ctx, begin, replies } = fake(P)
  const { id } = await begin()
  const final = response({ finish_status: 2, fid: 'complete' })
  final.body.member_hint = 'Done'
  replies.push(final)
  const result = await execute(operation('resume'), ctx, { id })
  expect(result.notice?.text).toBe('Done')
  expect(result.data).not.toHaveProperty('notice')
  expect((await execute(operation('get'), ctx, { id })).notice).toBeUndefined()
})
test('upload failure preserves a safe server message and redacts echoed proof inputs', async () => {
  const { ctx, create, prepare } = fake(1)
  const proof = await create()
  const reply = response(null, 32003)
  Object.assign(reply.body, { agent_msg: 'Increase storage', member_hint: proof.seed1 })
  prepare.mockResolvedValueOnce(reply)
  const err = await execute(operation('pre'), ctx, proof).catch((e: AppError) => e.body('request'))
  expect(err).toMatchObject({ error: { upstream: { code: 32003, message: 'Increase storage' } } })
  expect(JSON.stringify(err)).not.toContain(proof.seed1)
})

test('upload host is validated and kept through proof preparation', async () => {
  const { ctx, create, prepare } = fake(1)
  await expect(
    execute(operation('create_upload'), ctx, {
      name: 'a',
      size: 1,
      agentId: 'fake',
    }),
  ).rejects.toMatchObject({ code: 'invalid_input' })
  const proof = await create('codex')
  prepare.mockResolvedValueOnce(response(done))
  await pre(ctx, proof)
  expect(prepare.mock.calls[0][1]).toMatchObject({ agent_id: 'codex' })
})

test('failed and paused transitions bypass throttling and remain resumable', async () => {
  const { ctx, create } = fake(2)
  ctx.principal.id = crypto.randomUUID()
  const { id } = await create()
  await create()
  await progress(ctx, { id, transferred: 1 })
  for (const status of ['paused', 'failed'] as const) {
    expect(await progress(ctx, { id, transferred: 1, status })).toMatchObject({
      status,
      current: 1,
      total: 2,
      percent: 50,
    })
    expect((await execute(operation('list'), ctx, { state: status, limit: 1 })).data).toMatchObject(
      { totalCount: 1 },
    )
    expect((await resume(ctx, id)).status).toBe('pending')
  }
  expect(
    (await execute(operation('list'), ctx, { direction: 'upload', limit: 1 })).data,
  ).toMatchObject({ totalCount: 2 })
  expect((await execute(operation('delete_record'), ctx, { id })).data).toEqual({
    deleted: true,
    recordId: id,
  })
})

test('download lookup falls back to fid and keeps a safe explanation', async () => {
  const { ctx, replies } = fake(0)
  const err = response(null, 12345)
  err.body.agent_msg = 'File has expired'
  replies.push(response({ size: 1, download_url: 'https://storage.quark.cn/file' }), err)
  expect((await createDownload(ctx, 'abc')).record.name).toBe('abc')
  await expect(createDownload(ctx, 'abc')).rejects.toMatchObject({
    options: { upstream: { code: 12345, message: 'File has expired' } },
  })
})
