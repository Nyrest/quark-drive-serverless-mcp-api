import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { expect, test, beforeAll } from 'vitest'
import { fixture } from './organize-fixture'
import { AppError } from '../../src/shared/errors'
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
test.each(['copy', 'move'])('album preserves prompt and accepts explicit %s once', async (mode) => {
  const { call, step, sent, responses } = fixture()
  const { jobId } = (await call('album.start', { query: 'photos by year' })).data
  responses.push(
    { status: 0, data: { task_id: 't' } },
    { status: 0, data: { skill_progress_events: [{ content: 'working', msg_time: 2 }] } },
    {
      status: 0,
      member_hint: 'suppressed',
      data: { finish: 1, finish_reason: 'CONFIRM', title: '  confirm? ' },
    },
    {
      status: 0,
      errno: 0,
      member_hint: '  notice  ',
      data: {
        task_id: 'ignored',
        target_dir_list: [{ fid: 'folder', filename: 'year' }],
        meta_data: { total_file_count: 6 },
      },
    },
    { status: 0, data: { full_path: [{ file_name: 'albums' }] } },
  )
  expect((await step()).delayMs).toBe(2000)
  await step()
  expect((await step()).status).toBe('paused')
  expect(sent[0].body).toEqual({ query: 'photos by year', support_confirm: '1' })
  expect(sent[1].body).toEqual({ task_id: 't', get_process_msg: true })
  expect(sent[2].body?.process_msg_last_time).toBe(3)
  const prompt = await call('album.status', { jobId })
  expect(prompt.data).toMatchObject({
    title: '  confirm? ',
    code: -1609,
    choices: { copy: expect.any(String), move: expect.any(String) },
  })
  expect(prompt.notice).toBeUndefined()
  await expect(call('album.confirm', { jobId })).rejects.toMatchObject({ code: 'invalid_input' })
  await call('album.confirm', { jobId, mode })
  await expect(call('album.confirm', { jobId, mode })).rejects.toMatchObject({ code: 'conflict' })
  expect((await step()).status).toBe('completed')
  expect(sent[3]).toMatchObject({
    accountKey: 'account',
    transportRetry: false,
    body: { task_id: 't', organize_way: mode },
  })
  const result = await call('album.status', { jobId })
  expect(result.data).toMatchObject({
    task_id: 't',
    finish: 1,
    total_file_count: 6,
    organize_path: '夸克网盘/albums',
    target_dir_list: [{ fid: 'folder' }],
  })
  expect(result.notice?.text).toBe('  notice  ')
})
test('public album job can resume a safe pause, then permanently stops on an unknown outcome', async () => {
  const { ctx, call, attach, sent, responses } = fixture()
  const { jobId } = (await call('album.start', { query: 'travel' })).data
  const alarm = await attach()
  ctx.quark.accountKey = async () => {
    throw new AppError('not_connected')
  }
  expect(await alarm()).toMatchObject({
    status: 'paused',
    resumable: true,
    pauseReason: 'reconnect',
  })
  ctx.quark.accountKey = async () => 'account'
  expect((await call('jobs.resume', { id: jobId })).data.status).toBe('running')
  responses.push(Error('lost'))
  expect(await alarm()).toMatchObject({
    status: 'unknown',
    resumable: false,
    recovery: expect.stringMatching(/drive/i),
  })
  await expect(call('jobs.resume', { id: jobId })).rejects.toMatchObject({
    code: 'job_not_resumable',
  })
  expect(sent).toHaveLength(1)
})
test('lost quota-bearing request never replays', async () => {
  const { call, step, sent, responses } = fixture()
  const { jobId } = (await call('album.start', { query: 'videos' })).data
  responses.push(Error('dropped'))
  expect(await step()).toMatchObject({ status: 'unknown', summary: 'unknown', resumable: false })
  expect(await step(true)).toMatchObject({ status: 'unknown', resumable: false })
  expect(sent).toHaveLength(1)
  expect((await call('album.status', { jobId })).data.status).toBe('unknown')
})
test('an interrupted confirmation receipt cannot leave a running album or permit another choice', async () => {
  const { call, attach, sent, responses } = fixture()
  const { jobId } = (await call('album.start', { query: 'travel' })).data
  const alarm = await attach()
  responses.push(
    { status: 0, data: { task_id: 't' } },
    { status: 0, data: { finish: 1, finish_reason: 'CONFIRM' } },
    { status: 0, errno: 0, data: {} },
  )
  await alarm()
  expect(await alarm()).toMatchObject({
    status: 'paused',
    pauseReason: 'needs_choice',
    resumable: false,
  })
  await expect(call('jobs.resume', { id: jobId })).rejects.toMatchObject({
    code: 'job_not_resumable',
  })
  await call('album.confirm', { jobId, mode: 'move' })
  // Allow the marker before dispatch but fail the first record of the reply.
  const revision = await env.DB.prepare('SELECT revision FROM album_jobs WHERE id=?')
    .bind(jobId)
    .first<number>('revision')
  if (!revision) throw Error('no choice saved')
  await env.DB.prepare(
    `CREATE TRIGGER stop_album_reply BEFORE UPDATE ON album_jobs WHEN NEW.revision>${revision + 1} BEGIN SELECT RAISE(ABORT,'interruption'); END`,
  ).run()
  expect(await alarm()).toMatchObject({ status: 'unknown', resumable: false })
  await env.DB.prepare('DROP TRIGGER stop_album_reply').run()
  expect((await call('album.status', { jobId })).data).toMatchObject({
    status: 'unknown',
    resumable: false,
  })
  for (const mode of ['copy', 'move'])
    await expect(call('album.confirm', { jobId, mode })).rejects.toMatchObject({ code: 'conflict' })
  expect(sent).toHaveLength(3)
})
async function awaitingChoice() {
  const f = fixture()
  const { jobId } = (await f.call('album.start', { query: 'group albums' })).data
  f.responses.push(
    { status: 0, data: { task_id: 't' } },
    { status: 0, data: { finish: 1, finish_reason: 'CONFIRM', title: 'choose' } },
  )
  await f.step()
  const paused = await f.step()
  return { ...f, jobId, paused }
}
test.each(['copy', 'move'])(
  'retrying %s repairs an interrupted schedule only for the original choice',
  async (mode) => {
    const { ctx, call, jobId, step, sent, responses } = await awaitingChoice()
    const resume = ctx.jobs.resume
    ctx.jobs.resume = async () => {
      throw Error('schedule unavailable')
    }
    ctx.idempotencyKey = crypto.randomUUID()
    const key = ctx.idempotencyKey
    await expect(call('album.confirm', { jobId, mode })).rejects.toThrow('schedule unavailable')
    expect((await call('album.status', { jobId })).data).toMatchObject({
      mode,
      status: 'paused',
      pauseReason: 'temporary',
      resumable: false,
    })
    ctx.jobs.resume = resume
    ctx.idempotencyKey = undefined
    await expect(
      call('album.confirm', { jobId, mode: mode === 'copy' ? 'move' : 'copy' }),
    ).rejects.toMatchObject({ code: 'conflict' })
    ctx.idempotencyKey = key
    await call('album.confirm', { jobId, mode })
    expect(sent).toHaveLength(2)
    responses.push({ status: 0, errno: 0, data: {} })
    expect((await step()).status).toBe('completed')
    await step(true)
    expect(sent.slice(2).map((s) => s.body)).toEqual([{ task_id: 't', organize_way: mode }])
  },
)
test('a lost confirmation response blocks both choices and remains unknown in the public job', async () => {
  const { call, jobId, paused, step, sent, responses } = await awaitingChoice()
  expect(paused).toMatchObject({ status: 'paused', pauseReason: 'needs_choice', resumable: false })
  await call('album.confirm', { jobId, mode: 'copy' })
  responses.push(Error('lost'))
  expect(await step()).toMatchObject({ status: 'unknown', resumable: false })
  for (const mode of ['copy', 'move'])
    await expect(call('album.confirm', { jobId, mode })).rejects.toMatchObject({ code: 'conflict' })
  expect((await step(true)).status).toBe('unknown')
  expect(sent).toHaveLength(3)
})
test('before an album request reconnect pauses and allows safe resumption', async () => {
  const { ctx, step, call, sent, responses } = fixture()
  const { jobId } = (await call('album.start', { query: 'videos' })).data
  ctx.quark.accountKey = async () => {
    throw new AppError('not_connected')
  }
  expect(await step()).toMatchObject({
    status: 'paused',
    pauseReason: 'reconnect',
    resumable: true,
  })
  expect(sent).toHaveLength(0)
  ctx.quark.accountKey = async () => 'account'
  await ctx.jobs.resume(String(jobId))
  responses.push({ status: 0, data: { task_id: 't' } })
  expect((await step()).status).toBe('running')
  expect(sent).toHaveLength(1)
})
test('album polling can resume without a second charge', async () => {
  const { ctx, step, call, sent, responses } = fixture()
  const { jobId } = (await call('album.start', { query: 'videos' })).data
  responses.push({ status: 0, data: { task_id: 't' } }, Error('lost query'), {
    status: 0,
    data: { finish: 1, finish_reason: 'STOP' },
  })
  await step()
  expect(await step()).toMatchObject({
    status: 'paused',
    pauseReason: 'temporary',
    resumable: true,
  })
  await ctx.jobs.resume(String(jobId), 'public')
  expect((await step()).status).toBe('completed')
  expect(sent[1].body).toEqual({ task_id: 't', get_process_msg: true })
  expect(sent[2]).toEqual(sent[1])
})

test('album input errors explain what to provide', async () => {
  const { call } = fixture()
  for (const [op, field] of [
    ['album.start', 'photos'],
    ['album.confirm', 'jobId'],
  ])
    await expect(
      call(op, { ...(op === 'album.confirm' && { mode: 'copy' }) }),
    ).rejects.toMatchObject({
      options: { issues: [{ message: expect.stringContaining(field) }] },
    })
})
