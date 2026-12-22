import { test, expect } from 'vitest'
import { advance } from '../../src/server/domain/files/pages'
import { strictPath, identity, project } from '../../src/server/domain/files/rows'
function state() {
  return { more: true, page: 1, pending: [], nextTime: 0, matched: 0, retrieved: 0, missingSize: 0 }
}
test.each([
  ['x', 'x'],
  ['x', 'y', 'x'],
  ['x', null],
])('rejects an invalid cursor chain starting with %s', (...chain) => {
  const progress = state(),
    seen = new Set<string>()
  const next = (token: string | null) =>
    advance(
      progress,
      { last_page: false, next_query_cursor: token ? { version: '1', token } : undefined },
      false,
      seen,
      true,
    )
  for (const token of chain.slice(0, -1)) next(token)
  expect(() => next(chain.at(-1) ?? null)).toThrow()
})
test('requires pagination fields and retains the initial search ID', () => {
  const s = state(),
    seen = new Set<string>()
  expect(() => advance(s, {}, false, seen, true)).toThrow()
  const rows = { file_list: [], has_more: true }
  expect(() => advance(s, rows, true, seen, true)).toThrow()
  advance(s, { ...rows, search_id: 'a' }, true, seen, true)
  expect(() => advance(s, { ...rows, has_more: false, search_id: 'b' }, true, seen, true)).toThrow()
})
test('strict absolute paths and exact case-sensitive suffix identity', () => {
  expect(strictPath('0', {})).toBe('/')
  expect(
    strictPath('1', { filename: 'f', full_path: [{ missing: 'a' }, { file_name: 'b' }] }),
  ).toBe('/a/b/f')
  expect(() => strictPath('1', { filename: 'f', full_path: [{ other: 'fake' }] })).toThrow()
  expect(identity('a|b|X')).toBe(identity('b|X'))
  expect(identity('a|')).not.toBe(identity('b|'))
  expect(identity('a|X')).not.toBe(identity('a|x'))
})

test('nested formats and unprojected paths preserve metadata without leaking credentials', () => {
  const format_type = { sources: ['media', { codec: 'test', token: 'secret' }] }
  expect(
    project({
      format_type,
      full_path: [{ other: 42, url: 'https://pan.quark.cn/?signature=secret' }],
    }),
  ).toEqual({
    format_type: { sources: ['media', { codec: 'test' }] },
    full_path: [{ other: 42, url: '[redacted]' }],
  })
})
