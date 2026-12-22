import { test, expect } from 'vitest'
import { messages } from '../../src/i18n'
import { safeReturn } from '../../src/lib/return'
import { guides, bearerSettings } from '../../src/lib/guides'
import { clients } from '../../src/lib/clients'
test('Chinese and English have matching nonempty sentences and placeholders', () => {
  for (const area of Object.keys(messages.en) as (keyof typeof messages.en)[]) {
    const en: Record<string, string> = messages.en[area],
      zh: Record<string, string> = messages.zh[area]
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const [name, value] of Object.entries(en)) {
      expect(zh[name].trim()).toBeTruthy()
      expect((zh[name].match(/\{\w+\}/g) ?? []).sort()).toEqual(
        (value.match(/\{\w+\}/g) ?? []).sort(),
      )
    }
  }
})
test('return paths are limited to local dashboard screens', () => {
  for (const raw of [
    'https://example.org',
    '//example.org',
    '/\\example.org',
    '/../oauth',
    '/login',
    '/api/auth/sign-out',
    '/%2f%2fexample.org',
    '/apps/..//example.org',
  ])
    expect(safeReturn(raw)).toBe('/')
  expect(safeReturn('/consent?state=a%2Bb')).toBe('/consent?state=a%2Bb')
})
test('each guide has the pinned address and only public config travels in installers', () => {
  const url = 'https://drive.example.org/mcp',
    all = guides(url)
  expect(Object.keys(all).sort()).toEqual(Object.keys(clients).sort())
  for (const guide of Object.values(all)) {
    expect(JSON.stringify(guide.steps)).toContain(url)
    expect(guide.recovery[0]).toBeTruthy()
  }
  expect(
    JSON.parse(atob(new URL(all.cursor.install ?? '').searchParams.get('config') ?? '')),
  ).toEqual({ url })
  expect(JSON.parse(decodeURIComponent(all.vscode.install?.split('?')[1] ?? ''))).toEqual({
    url,
    name: 'quark-drive',
    type: 'http',
  })
  expect(JSON.parse(bearerSettings(url)).mcpServers['quark-drive'].headers.Authorization).toBe(
    'Bearer $QUARK_DRIVE_TOKEN',
  )
})

import { savingState, transferError } from '../../src/lib/saving'
test('saving is full while an interrupted download becomes resumable at ten minutes', () => {
  const record = {
    direction: 'download',
    status: 'publishing',
    size: 800,
    transferred: 23,
    updatedAt: 5000,
  }
  expect(savingState(record, 604999)).toEqual({ saving: true, interrupted: false, bytes: 800 })
  expect(savingState(record, 605000)).toEqual({ saving: true, interrupted: true, bytes: 800 })
  expect(savingState({ ...record, status: 'downloading' }, 605000)).toEqual({
    saving: false,
    interrupted: false,
    bytes: 23,
  })
  expect(transferError('transfer_finishing')).toBe('transfer_finishing')
  expect(transferError('transfer_cancelled')).toBe('transfer_cancelled')
})

import { fileSize } from '../../src/lib/size'
test('storage and transfer sizes use binary steps and up to three significant digits', () => {
  expect(fileSize(0, 'en')).toEqual({ value: '0', unit: 'B' })
  expect(fileSize(1048576, 'zh-CN')).toEqual({ value: '1', unit: 'MB' })
  expect(fileSize(3496570000, 'en')).toEqual({ value: '3.3', unit: 'GB' })
  expect(fileSize(53687091200, 'en')).toEqual({ value: '50', unit: 'GB' })
  expect(fileSize(137438953472, 'zh-CN')).toEqual({ value: '128', unit: 'GB' })
  expect(fileSize(29.75 * 1024, 'en')).toEqual({ value: '29.8', unit: 'KB' })
})
