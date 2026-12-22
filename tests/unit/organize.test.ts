import { expect, test } from 'vitest'
import { validate, scope, digest, preview, plan } from '../../src/server/domain/organize/plan'
import {
  groups,
  nextIntent,
  entry,
  replay,
  keys,
  type Entry,
} from '../../src/server/domain/organize/journal'
import type { QuarkGateway, RequestSpec } from '../../src/server/quark/gateway'
const folder = { plan_id: 's_a', parent_fid: 'root|x', path: 'a' }
const item = { fid: 'f|a', parent_fid: 'home', origin_name: 'old' }
const move = { op: 'move', to: 's_a', items: [item] }
const raw = { version: 4, new_folders: [folder], operations: [move] }
test('canonical SHA-256 includes extra keys, UTF-16 key order and nested ordered arrays', async () => {
  for (const [value, expected] of [
    [{ b: 2, a: 1 }, '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777'],
    [
      { '\ue000': 'e\u0301', '\u{10000}': 'é' },
      '37731cc9de4b37f1bac50797c516cc2c4d9a8549bc09d6fd0bcf085951c075b1',
    ],
    [
      { version: 4, new_folders: [], operations: [], extra: true },
      '803884ef72ceb21f54d84edc6ff13c5f6ca1e68fb56391048afd6d34db76a10b',
    ],
    [
      { version: 4, new_folders: [], operations: [] },
      'b1e7de3d73731cb15e0245cf3a4492b738cd48aba84efd29908ce22d978200ce',
    ],
    [
      { a: [[2, 1], { z: [], a: null }] },
      '63da57c1dbec80d6c477ddc22b9e69452393456f5253a1ef5d75db8bf4fd37af',
    ],
  ])
    expect(await digest(value)).toBe(expected)
})
test('version 4 shape and field-level failures', () => {
  const invalid = (patch: object, field: string) => {
    const result = validate({ ...raw, ...patch })
    expect(
      result.errors.map((e) => e.field),
      JSON.stringify(patch),
    ).toContain(field)
    expect(result.value).toBeUndefined()
  }
  for (const key of [
    'version',
    'new_folders',
    'operations',
    'unplanned',
    'source_scope',
    'target_root',
    'target_path',
  ])
    invalid({ [key]: null }, key)
  for (const key of ['parent_fid', 'plan_id', 'path'])
    invalid({ new_folders: [{ ...folder, [key]: '' }] }, `new_folders.0.${key}`)
  for (const path of ['../a', 'a/./b', 'a/'.repeat(101)])
    invalid({ new_folders: [{ ...folder, path }] }, 'new_folders.0.path')
  invalid({ new_folders: [folder, folder] }, 'new_folders.1.plan_id')
  invalid(
    { new_folders: [folder, { ...folder, plan_id: 'b', parent_fid: 'other|x' }] },
    'new_folders.1.path',
  )
  invalid({ new_folders: [{ ...folder, parent_fid: 's_a' }] }, 'new_folders.0.parent_fid')
  invalid({ target_root: 's_a', target_path: '/x' }, 'target_root')
  invalid({ target_root: 'x' }, 'target_path')
  invalid({ target_path: '/x' }, 'target_root')
  for (const key of ['fid', 'path'])
    invalid({ source_scope: [{ fid: 'x', path: '/x', [key]: '' }] }, `source_scope.0.${key}`)
  for (const key of ['fid', 'name', 'reason'])
    invalid(
      { unplanned: [{ fid: 'x', name: 'x', reason: 'other', [key]: '' }] },
      `unplanned.0.${key}`,
    )
  for (const [field, value] of Object.entries({ op: 'rename', to: 's_missing', items: [] }))
    invalid({ operations: [{ ...move, [field]: value }] }, `operations.0.${field}`)
  for (const key of ['fid', 'origin_name', 'parent_fid'])
    invalid(
      { operations: [{ ...move, items: [{ ...item, [key]: '' }] }] },
      `operations.0.items.0.${key}`,
    )
  for (const key of ['fid', 'parent_fid'])
    invalid(
      { operations: [{ ...move, items: [{ ...item, [key]: 's_a' }] }] },
      `operations.0.items.0.${key}`,
    )
  for (const key of ['origin_name', 'new_name'])
    for (const value of [...'\\:<>|*?,/%', '🙂'.repeat(128), 1])
      invalid(
        { operations: [{ ...move, items: [{ ...item, [key]: value }] }] },
        `operations.0.items.0.${key}`,
      )
  invalid(
    { operations: [{ ...move, items: [item, { ...item, fid: 'other|a' }] }] },
    'operations.0.items.1.fid',
  )
  invalid(
    { operations: [{ ...move, to: 'other|x', items: [{ ...item, new_name: 'a' }] }] },
    'operations.0.items.0.new_name',
  )
  invalid(
    { new_folders: [folder, { ...folder, plan_id: 'b', path: 'a/old' }] },
    'operations.0.items.0.origin_name',
  )
  invalid(
    { operations: [move, { ...move, items: [{ ...item, fid: 'b', new_name: '  ' }] }] },
    'operations.1.items.0.origin_name',
  )
  expect(validate(raw).errors).toEqual([])
  expect(validate({ version: 4, new_folders: [], operations: [] }).errors).toEqual([])
})
test('scope caches fingerprints, exact paths, verifies ancestors and fails closed', async () => {
  const calls: RequestSpec[] = []
  const root = { filename: 'top', file_type: '0' }
  let row: unknown = { parent_fid: 'top', filename: 'a', full_path: [{ missing: 'top' }] }
  const q = {
    request: async (spec: RequestSpec) => {
      calls.push(spec)
      return { body: { status: 0, data: spec.query?.fid === 'top' ? root : row } }
    },
  } as unknown as QuarkGateway
  const p = plan.parse({
    ...raw,
    target_root: 'top',
    target_path: '/top',
    source_scope: [{ fid: 'other|x', path: '/top/a' }],
  })
  expect(await scope(p, q, 'key')).toEqual([])
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({
    accountKey: 'key',
    query: { fid: 'root|x', fetch_full_path: 1 },
  })
  for (const [patch, code] of [
    [{ file_type: '1' }, 'NOT_DIRECTORY'],
    [{ parent_fid: '0' }, 'TARGET_OUT_OF_SCOPE'],
    [{ parent_fid: 'alias|x' }, 'PARENT_CYCLE'],
    [{ parent_fid: '' }, 'RESPONSE_INVALID'],
    [{ full_path: [] }, 'TARGET_OUT_OF_SCOPE'],
    [{ full_path: [{}] }, 'RESPONSE_INVALID'],
    [{ full_path: null }, 'RESPONSE_INVALID'],
    [{ filename: '' }, 'RESPONSE_INVALID'],
    [{ filename: 'b' }, 'SCOPE_PATH_MISMATCH'],
  ] as const) {
    row = { parent_fid: 'top', filename: 'a', full_path: [{ file_name: 'top' }], ...patch }
    expect(await scope(p, q, 'key')).toMatchObject([{ code,source:'local',hint:expect.any(String) }])
  }
})
test('folder prefix and item batches, preview pages and exact replay', () => {
  const folders = Array.from({ length: 101 }, (_, i) => ({
    ...folder,
    plan_id: `s_${i}`,
    path: `top/${i}`,
  }))
  expect(groups(folders).map((g) => g.length)).toEqual([99, 2])
  const items = folders.map(({ plan_id }, i) => ({
    ...item,
    fid: plan_id,
    origin_name: String(i),
    new_name: i === 0 ? ' ' : `a${i}`,
  }))
  const p = plan.parse({
    ...raw,
    new_folders: [],
    operations: [{ ...move, to: '0', items }],
    unplanned: items.map((it) => ({ name: it.fid, reason: 'other' })),
  })
  expect(preview(p, 'd')).toMatchObject({
    rename_count: 100,
    affected_object_count: 101,
    nextCursor: '100',
    unplanned_total: 101,
  })
  const page = preview(p, 'd', '100')
  expect(page.unplanned_sample).toHaveLength(20)
  expect(page.target_summary).toEqual([{ target: '0', landing_count: 101 }])
  const wal: Entry[] = [
    entry({
      kind: 'plan',
      wal_version: 1,
      organize_task_id: 'task',
      proposal_file: 'proposal.json',
      plan_digest: 'd',
    }),
  ]
  const first = nextIntent(wal, 'forward', p)
  if (!first) throw Error()
  expect(first.request.move_list).toEqual(items.slice(0, 100))
  wal.push(
    entry(first),
    entry({ ...keys(first), kind: 'accepted', task_id: 't' }),
    entry({ ...keys(first), kind: 'result', response: { errno: 43202 } }),
  )
  expect(replay(wal, first).task_id).toBeUndefined()
  wal.push(entry({ ...keys(first), kind: 'accepted', task_id: 'replacement' }))
  expect(replay(wal, first).task_id).toBe('replacement')
  expect(nextIntent(wal, 'forward', p)?.request.move_list).toEqual(items.slice(100))
})
