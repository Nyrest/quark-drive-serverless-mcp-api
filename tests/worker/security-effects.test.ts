import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeAll, expect, test, vi } from 'vitest'
import { digest } from '../../src/server/domain/organize/plan'
import { examples } from '../../src/server/http/examples'
import { operations } from '../../src/server/registry'
import { AppError } from '../../src/shared/errors'
import { scopes } from '../../src/shared/scopes'
import { fixture } from './organize-fixture'

// Classify actual requests by the service operation. Some POSTs are queries.
const reads = new Set([
  '/open/v1/user/info',
  '/open/v1/user/get_vip_info',
  '/open/v1/file/list',
  '/open/v1/file/info',
  '/agent/v1/file/search',
  '/open/v1/file/get_download_url',
  '/open/v1/file/list_uploaded_parts',
  '/open/v1/share/detail',
  '/open/v1/share/search',
  '/open/v1/share/update_list',
  '/open/v1/share/inc_update_files',
  '/open/v1/share/save_as_dir',
  '/open/v1/share/saved/stoken',
  '/open/v1/task/query',
  '/open/v1/assistant/file_organize/pull_result',
  '/open/v1/file/batch/result',
  '/open/v1/assistant/ask/pull_result',
])
const writes = new Set([
  '/open/v1/dir',
  '/open/v1/dir/batch',
  '/open/v1/file/move',
  '/open/v1/file/rename/batch',
  '/agent/v1/share/create',
  '/open/v1/share/saveas',
  '/open/v1/assistant/ask',
  '/open/v1/assistant/file_organize',
  '/open/v1/assistant/file_organize/confirm',
  '/open/v1/file/update/hash',
  '/open/v1/file/get_upload_urls',
  '/open/v1/file/upload_finish',
  'revoke',
  'prepare-upload',
  'storage-put',
])
const sample = examples(false)
const ok = (data: unknown) => ({ status: 0, data })
const observed = new Map<string, boolean>()
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare('INSERT INTO installation(id,user_id,origin,created_at) VALUES(1,?,?,1)')
    .bind('fixture', 'https://example.org')
    .run()
})
function scenario() {
  const f = fixture()
  f.ctx.principal = { ...f.ctx.principal, scopes: new Set(scopes) }
  const special: string[] = []
  const mark = (path: string) => special.push(path)
  async function run(id: string, write: boolean, input: unknown = sample[id], steps = 0) {
    const start = f.sent.length
    const index = special.length
    const { data } = await f.call(id, input)
    for (let i = 0; i < steps; i++) await f.step()
    const requests = [...f.sent.slice(start).map((s) => s.path), ...special.slice(index)]
    for (const path of requests) expect(reads.has(path) || writes.has(path), id).toBe(true)
    const changed = requests.some((p) => writes.has(p))
    expect(changed, id).toBe(write)
    if (changed) expect(operations.find((o) => o.id === id)?.effect, id).not.toBe('read')
    observed.set(id, changed || !!observed.get(id))
    return data
  }
  async function approved(id: string, input: Record<string, unknown>) {
    const first = f.sent.length
    const confirmationId = await f.call(id, input).then(
      () => {
        throw Error('Missing preview')
      },
      (error) => {
        if (!(error instanceof AppError) || error.code !== 'confirmation_required') throw error
        return error.options.preview?.confirmationId
      },
    )
    expect(f.sent.slice(first).every((s) => reads.has(s.path))).toBe(true)
    expect(Boolean(confirmationId)).toBe(true)
    return { ...input, confirmationId }
  }
  f.ctx.quark.stream = async () => new Response('abc', { headers: { 'content-length': '3' } })
  f.ctx.quark.downloadHeaders = async () => ({ generation: 1, headers: {} })
  return { ...f, run, approved, mark }
}
const file = {
  fid: 'one',
  file_name: '旅行 “June”.txt',
  size: 3,
  download_url: 'https://storage.quark.cn/fixture',
}
const success = ok({ finish: true, success_count: 1 })
test('account reads and explicit decommission', async () => {
  const { ctx, run, responses, mark, approved } = scenario()
  ctx.quark.status = async () => ({
    phase: 'connected',
    generation: 1,
    expiresAt: null,
    lastSuccessAt: null,
    nextRefreshAt: null,
  })
  const account = {
    decommissionIdentity: async () => ({ value: { key: 'account', generation: 1 } }),
    guide: async () => ({ value: 'https://pan.quark.cn/fixture' }),
    disconnect: async () => {
      mark('revoke')
      return { value: { revoked: true, removed: true } }
    },
  }
  ctx.env = { ...env, ACCOUNT: { getByName: () => account } as unknown as typeof env.ACCOUNT }
  responses.push(
    ok({}),
    ok({ nickname: 'fixture' }),
    ok({ skill_vip_url: 'https://pan.quark.cn/vip' }),
    ok({}),
  )
  for (const op of ['status', 'info', 'benefits', 'upgrade_link', 'connect', 'unbind_guide'])
    await run(`account.${op}`, false)
  await run('account.decommission', true, await approved('account.decommission', { generation: 1 }))
})
test('file discovery, folder creation and move', async () => {
  const { responses, run } = scenario()
  responses.push(
    ok({ ...file, fid: sample['files.read_text'].fid }),
    ok({ file_list: [], last_page: true }),
    ok({ file_list: [], has_more: false }),
    ok({ fid: 'one', filename: 'one', full_path: [] }),
    ok({ fid: 'new' }),
    ok({ fid: 'new', filename: 'folder', full_path: [] }),
    ok({ fid: 'folder', filename: 'folder', full_path: [] }),
    success,
  )
  for (const op of ['read_text', 'list', 'search', 'metadata']) await run(`files.${op}`, false)
  await run('files.create_folders', true)
  await run('files.move', true)
})
test('rename, correction, terminal resume and revert', async () => {
  const { responses, run, approved } = scenario()
  responses.push({ status: -1, errno: 14001 }, success, success)
  const batchId = 'aabbccddeeff1122'
  for (const action of ['submit', 'correct']) {
    const p = await run('rename.preview', false, {
      batchId,
      items: [{ fid: 'one', old_name: 'old', new_name: action }],
    })
    const confirmationId = (p.confirmation as { confirmationId: string }).confirmationId
    await run(`rename.${action}`, true, { batchId, planId: p.planId, confirmationId }, 1)
  }
  await run('rename.status', false, { batchId })
  await run('rename.resume', false, { batchId })
  await run('rename.revert', true, await approved('rename.revert', { batchId }), 1)
})
test('organization, interrupted work, resume and undo', async () => {
  const { responses, run, approved } = scenario()
  const { taskId } = await run('organize.init', false)
  const proposal = {
    version: 4,
    new_folders: [{ plan_id: 's_a', parent_fid: 'parent', path: 'a' }],
    operations: [
      { op: 'move', to: 's_a', items: [{ fid: 'one', parent_fid: 'home', origin_name: 'name' }] },
    ],
  }
  const candidateId = 'archive'
  const input = { taskId, candidateId, digest: await digest(proposal) }
  await run('organize.propose', false, { taskId, candidates: [{ candidateId, proposal }] })
  await run('organize.check', false, { taskId })
  await run('organize.preview', false, { taskId, candidateId })
  await run('organize.approve', false, input)
  // Quark rejected the first batch. Only this known refusal can be retried.
  responses.push({ errno: 43202 }, Error('fixture interruption'), success)
  await run('organize.apply', true, input, 2)
  await run('organize.status', false, { taskId })
  await run('organize.resume', true, { taskId }, 2)
  await run('organize.undo', true, await approved('organize.undo', { taskId }), 2)
})
test('album request and explicit copy', async () => {
  const { responses, run } = scenario()
  responses.push(
    ok({ task_id: 't' }),
    ok({ finish: 1, finish_reason: 'CONFIRM', title: 'Choose' }),
    ok({ target_dir_list: [] }),
  )
  const { jobId } = await run('album.start', true, undefined, 2)
  await run('album.status', false, { jobId })
  await run('album.confirm', true, { jobId, mode: 'copy' }, 1)
})
test('link creation, share navigation, saving and incremental saving', async () => {
  const { responses, run } = scenario()
  const url = 'demo'
  const row = { fid: 'one', file_name: 'June', share_fid_token: 'fixture' }
  const root = ok({
    token_info: { title: '旅行 “June”', stoken: 'fixture' },
    detail_info: { share: { file_num: 1 }, list: [row] },
  })
  const dir = ok({ pdir_fid: 'dest', pdir_name: 'Saved' })
  const task = ok({ task_id: 'task' })
  responses.push(
    ok({ share_url: 'https://pan.quark.cn/s/demo', passcode: 'test' }),
    root,
    root,
    ok({ file_list: [row] }),
    ok({ share_list: [] }),
    root,
    ok({ share_inc_update: { list: [row], total: 1 } }),
    dir,
    ok({}),
  )
  await run('share.create', true)
  const detail = await run('share.detail', false, { url })
  expect(JSON.stringify(detail).includes('旅行')).toBe(true)
  await run('share.search', false, { url, keyword: 'June' })
  await run('share.updates', false)
  await run('share.update_files', false, { url })
  responses.splice(0, responses.length, dir, root, task, ok({ status: 2 }), root, dir, ok({}), task)
  await run('share.saved_dir', false, { url })
  const { jobId } = await run('share.save', true, { url, fids: ['one'] }, 2)
  await run('share.result', false, { jobId })
  await run('share.save_update', true, { url }, 1)
})
test('assistant question, result and job resumption', async () => {
  const { responses, run, attach, sent } = scenario()
  responses.push(
    ok({ task_id: 't', finish: 0 }),
    new AppError('reconnect'),
    ok({ task_id: 't', finish: 1, finish_reason: 'STOP', text_block: { text: 'answer' } }),
  )
  const { jobId } = await run('assistant.ask', true, undefined, 1)
  const alarm = await attach()
  expect((await alarm()).status).toBe('paused')
  await run('jobs.resume', false, { id: jobId })
  expect((await alarm()).status).toBe('completed')
  expect(sent.map((s) => s.path)).toEqual([
    '/open/v1/assistant/ask',
    '/open/v1/assistant/ask/pull_result',
    '/open/v1/assistant/ask/pull_result',
  ])
  await run('assistant.result', false, { jobId })
})
test('download reads, progress, local cleanup and publication', async () => {
  const { responses, run } = scenario()
  responses.push(ok(file), ok(file), ok(file), ok(file), ok(file))
  await run('guide.get', false, {})
  await run('transfer.pair_script', false)
  const { jobId: id, command } = await run('transfer.create_download', false, { fid: 'one' })
  expect(command).toContain('https://example.org/skill/quark-drive.zip')
  await run('transfer.list', false, {})
  await run('transfer.get', false, { id })
  await run('transfer.resume', false, { id })
  await run('transfer.download_grant', false, { id })
  for (const [op, input] of [
    ['transfer.download_content', { id }],
    ['transfer.content', { fid: 'one' }],
  ] as const) {
    const res = (await run(op, false, input)) as unknown as Response
    expect(res.headers.get('content-disposition')).toBe('attachment')
    expect(new TextDecoder().decode(await res.arrayBuffer())).toBe('abc')
  }
  await run('transfer.progress', false, { id, transferred: 2 })
  await run('transfer.publish', false, { id, size: 3 })
  const second = await run('transfer.create_download', false, { fid: 'one' })
  await run('transfer.cancel', false, { id: second.jobId })
  await run('transfer.delete_record', false, { id: second.jobId })
})
test('directory creation, upload negotiation, private storage PUT and completion', async () => {
  const { ctx, responses, run, mark } = scenario()
  const size = 10485761
  const part = {
    part_number: 1,
    upload_url: 'https://storage.quark.cn/fixture',
    signature_info: { signature: 'fixture' },
  }
  const digests = { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) }
  ctx.quark.prepareUpload = async () => ({
    generation: 1,
    seed1: '0'.repeat(32),
    reservation: 'fixture',
    expiresAt: Date.now() + 60000,
  })
  ctx.quark.uploadPre = async () => {
    mark('prepare-upload')
    return {
      accepted: false,
      authError: false,
      httpStatus: 200,
      body: ok({ task_id: 'fixture', part_size: size, upload_urls: [part] }),
    }
  }
  ctx.quark.status = async () => ({
    phase: 'connected',
    generation: 1,
    expiresAt: null,
    lastSuccessAt: null,
    nextRefreshAt: null,
  })
  const begin = async (bytes: number) => {
    const { jobId: id } = await run('transfer.create_upload', false, {
      size: bytes,
      name: 'fixture.txt',
    })
    const { seed1, challengeId } = await run('transfer.start', false, { id })
    const code = btoa('x'.repeat(Math.min(bytes, 8)))
    const { record } = await run('transfer.pre', true, {
      id,
      challengeId,
      seed1,
      seed2: seed1,
      code1: code,
      code2: code,
      ...(bytes < size ? { ...digests, formH: [0, 1, 2, 3, 4] } : {}),
    })
    return { id, attempt: (record as { attempt: string }).attempt }
  }
  responses.push(
    ok({ fid: 'folder' }),
    ok({}),
    ok({ upload_urls: [part] }),
    ok({ finish: true, fid: 'done' }),
  )
  await run('transfer.create_upload', true, { size: 0, name: 'folder', directory: true })
  const task = await begin(size)
  await run('transfer.hash', true, { ...task, ...digests })
  await run('transfer.parts', true, { ...task, parts: [{ n: 1, size }] })
  await run('transfer.ack', false, { ...task, parts: [{ n: 1, etag: 'done' }] })
  await run('transfer.acknowledged', false, task)
  await run('transfer.finish', true, task)
  const small = await begin(3)
  ctx.request = new Request('https://example.org', {
    method: 'PUT',
    headers: { 'content-length': '3' },
    body: 'abc',
  })
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    expect(init?.method).toBe('PUT')
    mark('storage-put')
    return new Response(null, { headers: { etag: 'done' } })
  })
  try {
    await run('transfer.upload_part_proxy', true, { ...small, n: 1 })
  } finally {
    spy.mockRestore()
  }
})
test('all registry operations have an observed effect', () => {
  expect(operations.map((o) => o.id).filter((id) => !observed.has(id))).toEqual([])
})
