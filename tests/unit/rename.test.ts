import { test, expect } from 'vitest'
import { begin, update } from '../../src/server/domain/rename/state'
import { plan, preview, validate } from '../../src/server/domain/rename/plan'
const items = [{ fid: 'a|1', old_name: 'a', new_name: 'b', parent_fid: 'p' }]
test('validation preserves literal names and rejects duplicate fingerprints and long UTF-16 names', async () => {
  expect(preview.safeParse({ items: [{ ...items[0], new_name: '😀'.repeat(128) }] }).success).toBe(
    false,
  )
  expect(validate({ items: [...items, { ...items[0], fid: 'b|1' }] })).toMatchObject({
    result_status: 'NEEDS_REWORK',
    errors: [{ item_index: 1, first_index: 0, reason: 'DUPLICATE_FILE_FINGERPRINT' }],
  })
  const p = await plan({
    items: [...items, { ...items[0], fid: '2' }, { fid: '3', old_name: 'a', new_name: 'a' }],
  })
  expect(p.counts).toMatchObject({
    executable: 2,
    skipped: 1,
    collisionCount: 1,
    collisions: [[1, 2]],
  })
})
test.each([
  [14001, 'needs_correction', 'failed', 'outcome_unknown'],
  [20001, 'paused', 'failed', 'paused'],
  [53000, 'paused', 'paused', 'paused'],
  [429, 'paused', 'paused', 'paused'],
  [42900, 'paused', 'paused', 'paused'],
  [11000, 'paused', 'paused', 'paused'],
  [32000, 'failed', 'failed', 'outcome_unknown'],
] as const)('submit, acceptance and poll classification for %i', (errno, submit, revert, poll) => {
  for (const kind of ['RENAME', 'REVERT'] as const) {
    const op = begin(kind, 2, 0)
    update(op, { status: -1, errno }, 1)
    expect(op.status).toBe(kind === 'RENAME' ? submit : revert)
    const accepted = begin(kind, 2, 0)
    update(accepted, { status: -1, errno, data: { task_id: 'task', finish: true } }, 1)
    expect(accepted).toMatchObject({
      status: 'running',
      taskId: 'task',
      deadline: 900001,
      pollAfter: 2001,
    })
    update(accepted, { status: -1, errno }, 2001)
    expect(accepted).toMatchObject({ status: poll, taskId: 'task' })
  }
})
test('finished revert omits result link and retains failures', () => {
  const op = begin('REVERT', 2, 0)
  expect(
    update(
      op,
      {
        status: 0,
        data: {
          finish: 1,
          success_count: 1,
          fail_count: 1,
          failed_results: [null, { fid: 'b', errno: 17, extra: 'hidden' }],
          result_page_url: 'https://pan.quark.cn/result',
        },
      },
      1,
    ),
  ).toEqual([{ fid: 'b', errno: 17 }])
  expect(op).toMatchObject({ status: 'success', failCount: 1, successCount: 1, unknownCount: 0 })
  expect(op.resultPageUrl).toBeUndefined()
})

test.each([20001, 53000])('retry eligibility does not make %i pending work', (errno) => {
  const op = begin('RENAME', 5, 0)
  update(op, { status: -1, errno }, 1)
  expect(op).toMatchObject({ status: 'paused', unknownCount: 5, failCount: 0 })
})
test.each([0, 2])('a completed revert retains a reported total of %i', (total) => {
  const op = begin('REVERT', 5, 0)
  update(
    op,
    {
      status: 0,
      data: { finish: 1, total, success_count: total / 2, fail_count: total / 2, unknown_count: 0 },
    },
    1,
  )
  expect(op).toMatchObject({
    status: 'success',
    total,
    successCount: total / 2,
    failCount: total / 2,
    unknownCount: 0,
  })
})
test.each(['RENAME', 'REVERT'] as const)(
  '%s missing query data is unknown, retaining the task',
  (kind) => {
    const op = begin(kind, 5, 0)
    update(op, { status: 0, data: { task_id: 'accepted' } }, 1)
    update(op, { status: 0 }, 2)
    expect(op).toMatchObject({ status: 'outcome_unknown', taskId: 'accepted', unknownCount: 5 })
  },
)
test('11000 pauses a revert for reconnect without declaring file failures', () => {
  const op = begin('REVERT', 5, 0)
  update(op, { status: -1, errno: 11000 }, 1)
  expect(op).toMatchObject({ status: 'paused', reason: 'RECONNECT', failCount: 0 })
})
