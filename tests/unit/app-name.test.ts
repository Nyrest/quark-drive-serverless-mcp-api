import { expect, test } from 'vitest'
import { appName } from '../../src/lib/app-name'

const clientId = 'client-1'
test('ordinary names are kept', () => {
  expect(appName({ name: 'Gemini', clientId })).toBe('Gemini')
  expect(appName({ name: '旅行 “相册”', clientId })).toBe('旅行 “相册”')
})
test('invisible characters and line breaks cannot rearrange or hide text', () => {
  expect(appName({ name: 'Gem\u202eini\u200b\r\nVerified', clientId })).toBe('Gem ini Verified')
})
test('empty and invisible names fall back to the client ID', () => {
  expect(appName({ name: null, clientId })).toBe(clientId)
  expect(appName({ name: '\u200b\u2060', clientId })).toBe(clientId)
})
test('long names are shortened without splitting a character', () => {
  const short = appName({ name: '😀'.repeat(10000), clientId })
  expect([...short]).toHaveLength(41)
  expect(short.endsWith('😀…')).toBe(true)
})
