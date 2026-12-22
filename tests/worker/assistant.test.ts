import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { beforeAll, expect, test } from 'vitest'
import { fixture, ok } from './share-fixture'

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
const input = { intent: 'summary', fids: ['x'], query: 'summarize' }
const start = ok({ task_id: 't', finish: 0 }, 'first')
const finished = {
  task_id: 't',
  finish: 1,
  finish_reason: 'STOP',
  text_block: { title: 'Title', text: '\r\n**Text**  ' },
}
test('immediate Markdown and quota notice', async () => {
  const f = fixture({
    ...ok(finished, 'warning'),
    metadata: { skill_vip_url: 'https://pan.quark.cn/vip' },
  })
  await f.run('assistant.ask', input)
  expect((await f.step()).status).toBe('completed')
  expect(await f.result()).toMatchObject({
    data: { outcome: 'completed', text_block: finished.text_block },
    notice: {
      text: `warning\n\n[去升级](https://pan.quark.cn/vip)`,
      url: 'https://pan.quark.cn/vip',
    },
  })
  expect(f.calls.length).toBe(1)
})
test('progress cursor uses last event and notices are replaced as a unit', async () => {
  const f = fixture(
    start,
    ok(
      { finish: 0, skill_progress_events: [{ msg_time: 50 }, { msg_time: 9, content: 'working' }] },
      'middle',
    ),
    { ...ok(finished), metadata: { skill_vip_url: 'https://quark.cn/vip' } },
  )
  await f.run('assistant.ask', { ...input, intent: 'qa' })
  await f.step()
  await f.step()
  await f.step()
  expect(f.calls[0].body).toEqual({
    query: input.query,
    intent: 'qa',
    fid_list: ['x'],
    wait_for_refresh: true,
  })
  expect(f.calls[1].body).toEqual({ task_id: 't', get_process_msg: true })
  expect(f.calls[2].body?.process_msg_last_time).toBe(10)
  expect((await f.result()).notice).toEqual({
    kind: 'member_hint',
    text: '[去升级](https://quark.cn/vip)',
    url: 'https://quark.cn/vip',
  })
})
test.each([
  [true, 'stop', true, -1610],
  [false, 'FILE_UNDERSTANDING_NOT_FINISHED', true, -1505],
  [false, 'OTHER', false, -1503],
  [true, 'STOP', false, -1503],
] as const)('completion validation %s %s', async (immediate, reason, block, code) => {
  const end = ok({
    ...finished,
    finish_reason: reason,
    text_block: block ? finished.text_block : undefined,
  })
  const f = fixture(...(immediate ? [end] : [start, end]))
  await f.run('assistant.ask', input)
  await f.step()
  if (!immediate) await f.step()
  if (code === -1505) expect((await f.result()).data.recovery).toContain('24 hours')
  expect((await f.result()).data).toMatchObject({
    code,
    finishReason: reason,
    outcome: 'failed',
  })
})
test('timeout retains task and clears notice', async () => {
  const f = fixture(start)
  await f.run('assistant.ask', input)
  await f.step()
  await f.step(false, { deadline: 1 })
  const result = await f.result()
  expect(result.data).toMatchObject({
    taskId: 't',
    outcome: 'timeout',
    code: -1507,
  })
  expect(result.data.recovery).toContain('5-minute')
  expect(result.notice).toBeUndefined()
  expect(f.calls.length).toBe(1)
})
test('no second ask after socket loss, replay or idempotent retry', async () => {
  const f = fixture(Error('dropped'))
  f.ctx.idempotencyKey = 'same'
  const first = await f.run('assistant.ask', input)
  await f.step()
  expect((await f.result()).data.outcome).toBe('unknown')
  await f.step(true)
  expect(await f.run('assistant.ask', input)).toEqual(first)
  expect(f.calls.length).toBe(1)
  expect(f.calls[0].transportRetry).toBe(false)
})
test('local limit and server quota cannot trigger splitting', async () => {
  const f = fixture({
    status: -1,
    errno: 32004,
    member_hint: 'quota',
    agent_msg: 'exhausted',
  })
  await expect(
    f.run('assistant.ask', { intent: 'summary', query: 'summarize' }),
  ).rejects.toMatchObject({
    options: { issues: [{ message: expect.stringContaining('Select files') }] },
  })
  await expect(
    f.run('assistant.ask', { ...input, fids: Array(101).fill('x') }),
  ).rejects.toMatchObject({
    message: expect.stringMatching(/101.*100/),
    options: { upstream: { code: -1506 } },
  })
  await f.run('assistant.ask', input)
  await f.step()
  expect(await f.result()).toMatchObject({
    data: { code: -1501, upstreamCode: 32004, message: 'exhausted' },
    notice: { text: 'quota' },
  })
  expect(f.calls.length).toBe(1)
})
test('M13 reconnect may resume an unsent question but loss after dispatch is terminal', async () => {
  const f = fixture(Error('lost'))
  await f.run('assistant.ask', input)
  f.switchAccount()
  await f.step()
  expect((await f.result()).data).toMatchObject({
    status: 'paused',
    resumable: true,
    pauseReason: 'reconnect',
  })
  expect(f.calls.length).toBe(0)
  f.restoreAccount()
  expect((await f.step()).status).toBe('unknown')
  expect(f.calls.length).toBe(1)
  const g = fixture(Error('lost'))
  await g.run('assistant.ask', input)
  expect((await g.step()).status).toBe('unknown')
  await g.step(true)
  expect((await g.result()).data).toMatchObject({ status: 'unknown', resumable: false })
  expect(g.calls.length).toBe(1)
})
