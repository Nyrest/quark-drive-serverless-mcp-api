import { test, expect } from 'vitest'
import { action, update, type Album } from '../../src/server/domain/album/state'
function start(): Album {
  return { query: 'group', cursor: 0, data: { jobId: 'id', status: 'running' } }
}
const begin = { kind: 'start', query: 'group' } as const
const poll = { kind: 'poll', task_id: 't', cursor: 0 } as const
test('immediate CONFIRM is a failure while immediate STOP still polls for fifteen minutes', () => {
  const a = start()
  update(a, begin, { status: 0, data: { finish: 1, finish_reason: 'CONFIRM', title: 'wait' } }, 0)
  expect(a.data).toMatchObject({ status: 'failed', code: -1611, title: 'wait' })
  const b = start()
  update(b, begin, { status: 0, data: { task_id: 't', finish: 1, finish_reason: 'STOP' } }, 7)
  expect(action(b, 900006)).toEqual(poll)
  expect(action(b, 900007)).toBeUndefined()
  expect(b.data).toMatchObject({ status: 'timeout', code: -1604, task_id: 't' })
})
test('STOP, other reasons, quota notices and interrupted sends', () => {
  const a = start()
  update(
    a,
    poll,
    { status: 0, data: { finish: 1, finish_reason: 'STOP', meta_data: { total_file_count: 5 } } },
    1,
  )
  expect(a.data).toMatchObject({ status: 'completed', total_file_count: 5, total_dir_count: 0 })
  const b = start()
  update(
    b,
    poll,
    {
      status: 0,
      data: { finish: 1, finish_reason: 'LIMIT', title: 'no' },
      member_hint: '  原文  ',
      metadata: { skill_vip_url: 'https://pan.quark.cn/vip' },
    },
    1,
  )
  expect(b.data).toMatchObject({ code: -1612, title: 'no', finish_reason: 'LIMIT' })
  expect(b.notice).toEqual({
    kind: 'member_hint',
    text: '  原文  \n\n[去升级](https://pan.quark.cn/vip)',
    url: 'https://pan.quark.cn/vip',
  })
  const c = start()
  c.sending = true
  expect(action(c, 1)).toBeUndefined()
  expect(c.data.status).toBe('unknown')
  expect(action(c, 2)).toBeUndefined()
})
test('preserves upstream errno and requires explicit zero when confirming', () => {
  for (const [act, code] of [
    [begin, -1602],
    [poll, -1603],
    [{ kind: 'confirm', task_id: 't', mode: 'copy' }, -1608],
  ] as const) {
    const a = start()
    update(a, act, { status: -1, errno: 77 }, 0)
    expect(a.data).toMatchObject({ code, errno: 77 })
  }
  const a = start()
  update(a, { kind: 'confirm', task_id: 't', mode: 'move' }, { status: 0, data: {} }, 0)
  expect(a.data.code).toBe(-1608)
})
