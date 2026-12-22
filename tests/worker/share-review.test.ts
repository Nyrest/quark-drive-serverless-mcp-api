import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { beforeAll, test, expect } from 'vitest'
import { fixture, ok } from './share-fixture'
import { AppError } from '../../src/shared/errors'
import type { RequestSpec, QuarkGateway } from '../../src/server/quark/gateway'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const url = 'demo'
const row = { fid: 'a', file_name: 'Changed.pdf', size: 5 }
function detail(fid = 'a') {
  return ok({
    token_info: { stoken: 'fixture-value', title: 'Demo' },
    detail_info: { list: [{ ...row, fid }], total: 1, share: { file_num: 1 } },
  })
}
const dir = ok({ pdir_fid: 'dest', pdir_name: 'Saved' })
const path = ok({ filename: 'Saved', full_path: [{ file_name: 'Parent' }] })
const task = ok({ task_id: 'accepted' })
const finished = ok({ status: 2, save_as: { to_pdir_fid: 'dest', to_pdir_name: 'Saved' } })
const selected = { url, fids: ['a'] }
const changed = ok({ share_inc_update: { list: [row], total: 1 } })
const update = 'share.save_update'
test.each(['account', 'item'])('H1 preview rejects a different %s', async (change) => {
  const f = fixture(detail(), detail(change === 'account' ? 'a' : 'b'), detail('b'))
  const preview = await f.run('share.save', { url }).catch((e) => e.options.preview)
  if (change === 'account') f.switchAccount()
  await expect(
    f.run('share.save', { url, confirmationId: preview.confirmationId }),
  ).rejects.toMatchObject({
    code: 'confirmation_changed',
    options: { preview: { confirmationId: expect.any(String) } },
  })
  expect(f.calls.some((c) => c.path.endsWith('saveas'))).toBe(false)
})
test('H3 two simultaneous approvals of the same revision have exactly one winner', async () => {
  const url = 'race'
  const f = fixture(detail(), dir, path, task, finished)
  await f.run(update, { url })
  await f.step()
  await f.step()
  let sends = 0
  const replies: Record<string, unknown> = {
    detail: detail(),
    save_as_dir: dir,
    inc_update_files: changed,
    info: path,
    saveas: task,
  }
  f.ctx.quark.request = (async (spec: RequestSpec) => {
    const route = spec.path.split('/').at(-1) ?? ''
    if (route === 'saveas') sends++
    return { body: replies[route], accepted: false, authError: false, httpStatus: 200 }
  }) as QuarkGateway['request']
  const approve = () => f.run(update, { url }).catch((e) => e.options.preview)
  const previews = await Promise.all([approve(), approve()])
  const results = await Promise.allSettled(
    previews.map((p) => f.run(update, { url, confirmationId: p.confirmationId })),
  )
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const first = results.find((r) => r.status === 'fulfilled')
  expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({
    code: 'conflict',
    options: { existing: { kind: 'job', id: first?.value.data.jobId } },
  })
  await f.step()
  expect(sends).toBe(1)
})
test.each([41040, 41043])('H4 code %i stays an error outside update checks', async (errno) => {
  const error = { status: -1, errno, member_hint: 'warning', data: { task_id: 'accepted' } }
  const f = fixture(detail(), error)
  await f.run('share.save', selected)
  expect((await f.step()).status).toBe('failed')
  expect(await f.result()).toMatchObject({
    data: { code: errno, taskId: 'accepted' },
    notice: { text: 'warning' },
  })
  const g = fixture(detail(), task, error, error, error)
  await g.run('share.save', selected)
  await g.step()
  for (let i = 0; i < 3; i++) await g.step()
  expect((await g.result()).data).toMatchObject({
    status: 'unknown',
    code: errno,
    taskId: 'accepted',
  })
  for (const call of [
    () => fixture(error).run('share.saved_dir', { url }),
    () => fixture(detail(), error).run(update, { url }),
    () => fixture(ok({}), error).run('share.update_files', { url }),
  ]) {
    await expect(call()).rejects.toMatchObject({ options: { upstream: { code: errno } } })
  }
})
test.each([32003, 32004])('M5 detail error %i carries message and notice', async (errno) => {
  const link = 'https://pan.quark.cn/vip?source=share'
  const f = fixture({
    status: -1,
    errno,
    agent_msg: 'Rejected',
    member_hint: 'warning',
    metadata: { skill_vip_url: link },
  })
  await expect(f.run('share.save', selected)).rejects.toMatchObject({
    options: {
      upstream: { code: errno, message: 'Rejected' },
      notice: { text: `warning\n\n[去升级](${link})`, url: link },
    },
  })
})
test('M6 full destination and exact incremental message survive a leaf-only response', async () => {
  const url = 'fullPath'
  const f = fixture(detail(), dir, path, task, finished)
  await f.run(update, { url })
  await f.step()
  await f.step()
  expect((await f.result()).data).toMatchObject({
    mode: 'inc',
    savePath: '夸克网盘/Parent/Saved',
    message: '已将新增文件存入「夸克网盘/Parent/Saved」',
  })
})
test('M6 returned destination is looked up without supplying an omitted one', async () => {
  const f = fixture(detail(), task, finished, path)
  await f.run('share.save', selected)
  await f.step()
  expect(f.calls[1].body).not.toHaveProperty('to_pdir_fid')
  await f.step()
  expect((await f.result()).data).toMatchObject({
    destinationOmitted: true,
    destinationLookedUp: true,
    savePath: '夸克网盘/Parent/Saved',
  })
})
test('M7 explicit folder must have an id', async () => {
  await expect(fixture(ok({})).run('share.saved_dir', { url })).rejects.toMatchObject({
    code: 'upstream',
    message: expect.stringContaining('saved folder ID'),
  })
  await expect(fixture().run('share.saved_dir', {})).rejects.toMatchObject({
    options: { issues: [{ message: expect.stringContaining('saved folder') }] },
  })
  await expect(fixture(Error('lost')).run('share.saved_dir', { url })).rejects.toMatchObject({
    message: expect.stringContaining('lookup interrupted'),
  })
})
test('M8 allow empty lists and tokenless first root only', async () => {
  const f = fixture(
    ok({ detail_info: { list: [] } }),
    ok({ token_info: { stoken: 'sample' } }),
    detail(),
    ok({}),
    detail(),
    ok({ share_inc_update: {} }),
    ok({}),
  )
  for (const [id, input] of [
    ['share.detail', { url }],
    ['share.detail', { url }],
    ['share.search', { url, keyword: 'k' }],
    ['share.update_files', { url }],
  ] as const)
    expect((await f.run(id, input)).data.items).toEqual([])
  await expect(f.run('share.detail', { url, page: 2 })).rejects.toMatchObject({ code: 'upstream' })
})
test('M13 reconnect before submission and Quark pause only resume safe work', async () => {
  const f = fixture(
    detail(),
    new AppError('not_connected'),
    task,
    ok({ status: 4 }),
    ok({ status: 2 }),
  )
  await f.run('share.save', selected)
  await f.step()
  expect((await f.result()).data).toMatchObject({
    status: 'paused',
    resumable: true,
    pauseReason: 'reconnect',
  })
  await f.step()
  await f.step()
  expect((await f.result()).data).toMatchObject({
    status: 'paused',
    resumable: true,
    pauseReason: 'quark',
  })
  await f.step()
  expect((await f.result()).data).toMatchObject({ status: 'completed', resumable: false })
  expect(f.calls.slice(-2).every((c) => c.body?.task_id === 'accepted')).toBe(true)
})
test('M13 lost mutation response remains unknown', async () => {
  const f = fixture(detail(), Error('lost'))
  await f.run('share.save', selected)
  expect((await f.step()).status).toBe('unknown')
  expect((await f.result()).data).toMatchObject({ status: 'unknown', resumable: false })
  await f.step(true)
  expect(f.calls.length).toBe(2)
})
test('M6 more than 100 reviewed rows remain available without a second save', async () => {
  const url = 'many'
  const pages = Array.from({ length: 21 }, (_, index) =>
    ok({
      share_inc_update: {
        list: Array.from({ length: index === 20 ? 1 : 5 }, (_, n) => ({
          fid: String(5 * index + n),
          file_name: `item-${5 * index + n}`,
        })),
        total: 101,
      },
    }),
  )
  const sequence = [detail(), ...pages, dir, path]
  const f = fixture(detail(), dir, path, task, finished, ...sequence, ...sequence)
  await f.run(update, { url })
  await f.step()
  await f.step()
  const preview = await f.run(update, { url }).catch((e) => e.options.preview)
  expect(preview.summary).toContain('+81')
  expect(preview.summary).toContain('夸克网盘/Parent/Saved')
  const result = await f.run(update, { url, confirmationId: preview.confirmationId })
  expect(result.data.changedRows).toHaveLength(100)
  const before = f.calls.length
  const rest = await f.run('share.update_files', { url, cursor: result.nextCursor })
  expect(rest.data.items).toMatchObject([{ fid: '100' }])
  expect(f.calls).toHaveLength(before)
})
