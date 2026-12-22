import { test, expect } from 'vitest'
import { detect, preferences } from '../../src/i18n/preferences'
test('detects supported language in quality order and honors cookies', () => {
  expect(detect('zh-Hant,zh-CN;q=0,en-US;q=.6')).toBe('en')
  expect(detect('fr,en-US;q=.1,zh-Hans;q=.8')).toBe('zh')
  expect(detect('zh-TW')).toBe('en')
  expect(
    preferences(new Headers({ cookie: 'locale=zh; theme=dark', 'accept-language': 'en' })),
  ).toEqual({ language: 'zh', locale: 'zh', theme: 'dark' })
})
