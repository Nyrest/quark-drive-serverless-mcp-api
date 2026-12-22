import { AppError } from '../../src/shared/errors'
import { env } from 'cloudflare:workers'
import { z } from 'zod'
import { operations } from '../../src/server/registry'
import { wireOutput } from '../../src/server/registry/operation'
import { guard, secretKey } from '../../src/server/mcp/tools'
import { bundled } from '../../src/server/quark/bundled.server'
import { applyD1Migrations } from 'cloudflare:test'
import { beforeAll, expect, test } from 'vitest'
import { fixture, ok } from './share-fixture'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const url = 'https://pan.quark.cn/s/demo?pwd=embedded'
const row = { fid: 'one', file_name: 'first', share_fid_token: 'private-item' }
const root = ok({
  token_info: { title: 'Album', stoken: 'private-key' },
  detail_info: { share: { file_num: 2 }, list: [row] },
})
const task = ok({ task_id: 'task' }, 'early')

test('explicit access survives later pages, navigation and search without leaking credentials', async () => {
  const page = ok({ list: [row] })
  const f = fixture(root, page, root, page, root, ok({ file_list: [row] }))
  const a = await f.run('share.detail', { url, passcode: 'explicit', page: 2 })
  const b = await f.run('share.detail', { handle: a.data.handle, pdirFid: 'one' })
  const c = await f.run('share.search', { handle: b.data.handle, keyword: 'first' })
  expect(
    f.calls.filter((x) => x.path.endsWith('/detail')).every((x) => x.body?.passcode === 'explicit'),
  ).toBe(true)
  expect(f.calls[3].query?.pdir_fid).toBe('one')
  expect(JSON.stringify([a, b, c])).not.toMatch(
    /private-|explicit|embedded|stoken|passcode|fid_token/,
  )
  const handle = b.data.handle
  const rejected = async (h: unknown) =>
    expect(f.run('share.detail', { handle: h })).rejects.toMatchObject({
      code: 'not_found',
      options: { recovery: expect.stringContaining('Open the share again') },
    })
  await rejected('tampered')
  f.ctx.principal.id = 'different'
  await rejected(handle)
  f.ctx.principal.id = 'fixture'
  f.ctx.now = () => Number(b.data.expiresAt)
  await rejected(handle)
  f.ctx.now = Date.now
  f.switchAccount()
  await rejected(handle)
  expect(f.calls.length).toBe(6)
})

test('save rejects empty selection, approves all once and preserves destination omission', async () => {
  const full = ok({
    token_info: { title: 'Album', stoken: 'private-key' },
    detail_info: { list: [row, { fid: 'two' }], total: 2 },
  })
  const f = fixture(
    full,
    full,
    task,
    ok({ status: 2, save_as: { to_pdir_name: 'Actual', to_pdir_fid: 'x' } }, 'final'),
  )
  f.ctx.idempotencyKey = 'fixture'
  for (const fids of [[], [' '], ['']])
    await expect(f.run('share.save', { url, fids })).rejects.toMatchObject({
      code: 'invalid_input',
    })
  expect(f.calls).toHaveLength(0)
  const approval = await f.run('share.save', { url }).catch((e) => e.options.preview)
  expect(approval.summary).toMatch(/2.*Album/)
  const input = { url, confirmationId: approval.confirmationId }
  const job = await f.run('share.save', input)
  expect(job.data.destinationOmitted).toBe(true)
  expect(await f.run('share.save', input)).toEqual(job)
  await f.step()
  expect(f.calls[2].body?.save_all).toBe(true)
  expect(f.calls[2].body).not.toHaveProperty('to_pdir_fid')
  await f.step()
  expect(await f.result()).toMatchObject({
    data: { outcome: 'completed', savePath: 'Actual' },
    notice: { text: 'final' },
  })
})

test.each([true, false])(
  'selection preserves order and sends only complete matches %s',
  async (complete) => {
    const f = fixture(
      root,
      ok({ list: [{ fid: 'two', share_fid_token: complete ? 'second' : undefined }] }),
      task,
    )
    await f.run('share.save', { url, fids: ['two', 'one'] })
    await f.step()
    expect(f.calls[1].query?._page).toBe(2)
    const body = f.calls[2].body
    expect(body?.fid_list).toEqual(['two', 'one'])
    expect(body).not.toHaveProperty('save_all')
    expect(
      JSON.stringify(body?.fid_token_list) ===
        JSON.stringify(complete ? ['second', 'private-item'] : undefined),
    ).toBe(true)
  },
)
test.each([
  [3, 'failed'],
  [4, 'paused'],
  [2, 'completed'],
] as const)('save status %i retains partial outcome', async (status, outcome) => {
  const f = fixture(
    root,
    task,
    ok({ status, fail_code: 32004, success_count: 1, fail_list: [{ fid: 'a', stoken: 'hidden' }] }),
  )
  await f.run('share.save', { url, fids: ['one'] })
  await f.step()
  await f.step()
  const result = await f.result()
  expect(result).toMatchObject({ data: { outcome, success_count: 1, items: [{ fid: 'a' }] } })
  expect(result.notice).toBeUndefined()
  expect(result.data.code).toBe(status === 3 ? 32004 : undefined)
})
test.each(['deadline', 'failures', 'switch', 'replay'])(
  'no resubmission after %s',
  async (reason) => {
    const error = Error('dropped')
    const f = fixture(root, task, error, error, ok({ status: 1 }), error, error, error)
    await f.run('share.save', { url, fids: ['one'] })
    await f.step(reason === 'replay')
    if (reason === 'switch') {
      f.switchAccount()
      expect(await f.step()).toMatchObject({ status: 'paused', summary: 'account_changed' })
      expect(f.calls.length).toBe(2)
      return
    }
    if (reason === 'deadline') await f.step(false, { deadline: 1 })
    if (reason === 'failures') {
      for (let i = 0; i < 5; i++) expect((await f.step()).status).toBe('running')
      await f.step()
    }
    expect((await f.result()).data).toMatchObject({
      outcome: 'unknown',
      stage: reason === 'deadline' ? 'timeout' : reason === 'replay' ? 'submission' : 'polling',
      message: expect.any(String),
    })
    expect(f.calls.filter((r) => r.path.endsWith('/saveas'))).toHaveLength(
      reason === 'replay' ? 0 : 1,
    )
  },
)

test('repeat checks updates before approval and uses only saved directory', async () => {
  const dir = ok({ pdir_fid: 'dest', pdir_name: 'Saved' })
  const updated = ok({ share_inc_update: { list: [row], total: 1 } })
  const f = fixture(
    root,
    dir,
    ok({}),
    task,
    ok({ status: 2 }),
    root,
    updated,
    dir,
    ok({}),
    root,
    updated,
    dir,
    ok({}),
    task,
  )
  await f.run('share.save_update', { url })
  await f.step()
  await f.step()
  const preview = await f.run('share.save_update', { url }).catch((e) => e.options.preview)
  expect(preview.summary).toContain('again')
  expect(preview.summary).toContain('first')
  expect(preview.summary).toContain('Saved')
  const approved = await f.run('share.save_update', { url, confirmationId: preview.confirmationId })
  expect(approved.data).toMatchObject({
    changedRows: [{ fid: 'one' }],
    updateQuestion: expect.any(String),
  })
  await f.step()
  expect(f.calls.at(-1)?.body).toMatchObject({ mode: 'inc', save_all: true, to_pdir_fid: 'dest' })
})
test.each([41040, 41043])('normal update response %i with saved fallback', async (errno) => {
  const f = fixture({ status: -1, errno }, ok({ pwd_id: 'demo', stoken: 'hidden' }), {
    status: 0,
    errno,
  })
  expect((await f.run('share.update_files', { url })).data).toMatchObject({
    code: errno,
    outcome: errno === 41040 ? 'unchanged' : 'no_history',
  })
})

test('generated access and expiry options', async () => {
  const f = fixture(ok({ share_url: url, passcode: 'created' }))
  const result = await f.run('share.create', { fids: ['a'], access: 'passcode', expiry: '180d' })
  expect(result.data.passcode === 'created').toBe(true)
  expect(result.data.url).toBe('https://pan.quark.cn/s/demo')
  expect(f.calls[0].body).toMatchObject({ url_type: 2, expired_type: 7 })
})
test('selected updates use the saved folder when known and omit it on lookup failure', async () => {
  for (const found of [true, false]) {
    const update = ok({ share_inc_update: { list: [row], total: 1 } })
    const f = fixture(
      root,
      update,
      found ? ok({ pdir_fid: '0' }) : { status: -1, errno: 41043 },
      found ? ok({ pdir_fid: '0' }) : { status: -1, errno: 41043 },
      root,
      task,
    )
    const result = await f.run('share.update_files', { url })
    const job = await f.run('share.save', { handle: result.data.handle, fids: ['one'] })
    expect(job.data.destinationOmitted).toBe(!found)
    await f.step()
    expect(f.calls.at(-1)?.body?.fid_list).toEqual(['one'])
    expect(f.calls.at(-1)?.body?.to_pdir_fid).toBe(found ? '0' : undefined)
  }
})
test('terminal messages and partial results omit echoed secrets', async () => {
  const f = fixture(
    root,
    task,
    ok(
      { status: 3, fail_msg: 'private-key', failed_list: [{ fid: 'one', fail_msg: 'embedded' }] },
      'private-item',
    ),
  )
  await f.run('share.save', { url, fids: ['one'] })
  await f.step()
  await f.step()
  expect(JSON.stringify(await f.result())).not.toMatch(/embedded|private-/)
})
test('no history on saved access is an upstream rejection', async () => {
  const url = 'unsaved'
  const f = fixture(ok({}), { status: -1, errno: 41043 })
  await expect(f.run('share.save_update', { url })).rejects.toMatchObject({
    options: { upstream: { code: 41043 } },
  })
  expect(f.calls.length).toBe(2)
})
test('saved links return explicit passcodes and omit embedded credentials', async () => {
  const f = fixture(
    ok({
      share_list: [{ pwd_id: 'demo', share_url: url, passcode: 'given', title: 'Album' }],
      total: 2,
    }),
    root,
  )
  const result = await f.run('share.updates', { page: '1', size: '1' })
  expect(JSON.stringify(result)).not.toContain('embedded')
  expect(result.data).toMatchObject({
    current_page: 1,
    message: expect.any(String),
    items: [{ passcode: 'given' }],
  })
  expect(result.nextCursor).toBe('2')
  const [entry] = result.data.items as { handle: string }[]
  await f.run('share.detail', { handle: entry.handle })
  expect(f.calls[1].body?.passcode === 'given').toBe(true)
})

test('guest browse and search retain safe metadata and separate page counts', async () => {
  const f = fixture(root, root, ok({ file_list: [row], total: 3 }))
  f.ctx.quark.accountKey = async () => {
    throw new AppError('disconnected')
  }
  f.disconnect()
  const detail = await f.run('share.detail', { url, size: 250 })
  expect(detail.data).toMatchObject({
    token_info: { title: 'Album' },
    file_count: 1,
  })
  const search = await f.run('share.search', {
    handle: detail.data.handle,
    keyword: 'test',
    size: 250,
  })
  expect(search.data).toMatchObject({ file_count: 1, total: 3 })
  expect(JSON.stringify(search)).not.toContain('private-key')
  expect(f.calls[0].body?.size).toBe(250)
  await expect(f.run('share.create', { fids: ['one'] })).rejects.toMatchObject({
    code: 'disconnected',
  })
})
test('update metadata, labels and numeric conversions', async () => {
  const url = 'https://pan.quark.cn/s/demo?from=drive#folder'
  const f = fixture(
    ok({
      share_list: [{ pwd_id: 'demo', share_url: url, updated_at: '2024-02-01T00:00:00Z' }],
    }),
    root,
    ok({ share_inc_update: { list: [{ fid: 'f', file_name: 'a.pdf' }] } }),
    ok({ pdir_fid: '0' }),
  )
  expect((await f.run('share.updates', {})).data).toMatchObject({
    items: [{ url, updated_at: expect.stringContaining('02-01 08:00') }],
  })
  expect((await f.run('share.update_files', { url })).data).toMatchObject({
    share_url: url,
    current_page: 1,
    file_count: 1,
    items: [{ file_type_zh: '文档', size: 0, updated_at: 0 }],
  })
})
test('creation and updates use Quark message precedence', async () => {
  const error = {
    status: -1,
    errno: 32004,
    agent_msg: 'explain',
    error_info: 'reason',
  }
  const f = fixture(error, error)
  await expect(f.run('share.create', { fids: ['a'], access: 7, expiry: -2 })).rejects.toMatchObject(
    {
      options: { upstream: { code: 32004, message: 'explain' } },
    },
  )
  expect(f.calls[0].body).toMatchObject({ url_type: 7, expired_type: -2 })
  await expect(f.run('share.updates', {})).rejects.toMatchObject({
    options: { upstream: { message: 'reason' } },
  })
})
test('paused save retains its final notice and fallback', async () => {
  const f = fixture(root, task, ok({ status: 4 }, 'paused notice'))
  await f.run('share.save', { url, fids: ['one'] })
  await f.step()
  await f.step()
  expect(await f.result()).toMatchObject({
    data: { stage: 'paused', message: expect.stringContaining('paused') },
    notice: { text: 'paused notice' },
  })
})

test('update checks preserve final membership notices without echoing private URL parameters', async () => {
  const f = fixture(root, {
    status: 0,
    errno: 41040,
    member_hint: '',
    metadata: { skill_vip_url: 'https://pan.quark.cn/vip#benefits' },
  })
  const result = await f.run('share.update_files', {
    url: 'https://pan.quark.cn/s/demo?signature=private',
  })
  expect(result.notice?.text).toBe('[去升级](https://pan.quark.cn/vip#benefits)')
  expect(JSON.stringify(result)).not.toContain('private')
})
test('incremental save distinguishes submission rejection from task failure', async () => {
  for (const rejected of [true, false]) {
    const f = fixture(
      root,
      ok({ pdir_fid: '0' }),
      ...(rejected
        ? [{ status: -1, errno: 32004, member_hint: '' }]
        : [task, ok({ status: 3 }, 'final')]),
    )
    await f.run('share.save_update', { url: rejected ? 'rejected' : 'failed' })
    await f.step()
    if (!rejected) await f.step()
    expect(await f.result()).toMatchObject({
      data: { mode: 'inc', stage: rejected ? 'submission' : 'failed', message: expect.any(String) },
      notice: { text: rejected ? '' : 'final' },
    })
  }
})
test('MCP returns AI task IDs, which contain the public client ID', () => {
  expect(() => guard({ data: { taskId: `${bundled.clientId}_123` } })).not.toThrow()
  expect(() => guard({ data: { access_token: 'x' } })).toThrow()
})
test('MCP can return every documented output field', () => {
  const found: string[] = []
  function visit(id: string, node: unknown) {
    if (!node || typeof node !== 'object') return
    const { properties } = node as { properties?: Record<string, unknown> }
    if (properties && typeof properties === 'object')
      for (const key of Object.keys(properties)) if (secretKey(key)) found.push(`${id}.${key}`)
    for (const child of Object.values(node)) visit(id, child)
  }
  for (const op of operations)
    if ('tool' in op.mcp && !op.publicOutput)
      visit(op.id, z.toJSONSchema(wireOutput(op), { unrepresentable: 'any' }))
  expect(found).toEqual([])
})
