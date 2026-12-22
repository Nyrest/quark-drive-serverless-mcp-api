import { expect, test } from 'vitest'
import { safeNotice } from '../../src/server/quark/envelope'
import { openapi } from '../../src/server/http/openapi'

function notice(url: string) {
  return safeNotice({ member_hint: 'upgrade', metadata: { skill_vip_url: url } })
}
test('membership notices keep benign Quark query parameters', () => {
  const url = 'https://vip.quark.cn/plan?source=search&keyword=design'
  expect(notice(url)).toEqual({ kind: 'member_hint', text: 'upgrade', url })
  expect(safeNotice({})).toBeUndefined()
  expect(safeNotice({ member_hint: 'code abc' }, ['abc'])?.text).toBe('[redacted]')
})
test('unsafe upgrade links are discarded without losing the message', () => {
  for (const url of [
    'http://quark.cn/',
    'https://quark.cn.example.org/',
    'https://otherquark.cn/',
    ['https://name', 'quark.cn/'].join('@'),
    'https://quark.cn:3000/',
    'not a link',
    'https://quark.cn/?%74oken=x',
    'https://quark.cn/?sig=x',
    'https://vip.quark.cn/?access_key=x',
    'https://quark.cn/?X-Amz-Signature=x',
    'https://quark.cn/?source=ok&passcode=x',
    'https://quark.cn/?source=access_token%3Dx',
  ])
    expect(notice(url)).toEqual({ kind: 'member_hint', text: 'upgrade' })
})
test('OpenAPI publishes the error notice, retry timing and replacement preview', () => {
  const schemas = openapi().components?.schemas
  expect(schemas?.RequestError).toMatchObject({
    properties: {
      error: {
        properties: {
          retryAfterMs: { type: 'number' },
          notice: {
            properties: {
              kind: { type: 'string' },
              text: { type: 'string' },
              url: { type: 'string' },
            },
          },
        },
      },
    },
  })
  expect(schemas?.ConfirmationRequired).toMatchObject({
    properties: {
      error: {
        properties: {
          code: { enum: ['confirmation_required', 'confirmation_changed'] },
          preview: { type: 'object' },
        },
      },
    },
  })
})
