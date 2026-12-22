import { z } from 'zod'
import { invalidInput } from '../../src/server/registry/execute'
import { expect, test } from 'vitest'
import { safeMessage, safeNotice } from '../../src/server/quark/envelope'
import { openapi } from '../../src/server/http/openapi'

function notice(url: string) {
  return safeNotice({ member_hint: 'upgrade', metadata: { skill_vip_url: url } })
}
test('membership notices keep benign Quark query parameters', () => {
  const url = 'https://vip.quark.cn/plan?source=search&keyword=design'
  expect(notice(url)).toEqual({
    kind: 'member_hint',
    text: `upgrade\n\n[去升级](${url})`,
    url,
  })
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
    'https://quark.cn/#/vip?%74oken=x',
    'https://quark.cn/#sig=x',
    'https://quark.cn/#/vip?access_key%3Dx',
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
          issues: {
            type: 'array',
            maxItems: 20,
            items: {
              properties: {
                path: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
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

test('explicit empty hints survive and fragments can link to plans', () => {
  const url = 'https://vip.quark.cn/plan#annual'
  expect(safeNotice({ member_hint: '' })).toEqual({
    kind: 'member_hint',
    text: '',
  })
  expect(safeNotice({ metadata: { skill_vip_url: url } })).toEqual({
    kind: 'member_hint',
    text: `[去升级](${url})`,
    url,
  })
  expect(safeNotice({ metadata: { skill_vip_url: url } }, ['annual'])).toBeUndefined()
})
test('Quark failures use the first nonblank explanation and reject unsafe text', () => {
  expect(safeMessage({ agent_msg: '  ', error_info: 'No space' })).toBe('No space')
  for (const agent_msg of [
    '',
    'x'.repeat(513),
    'passcode=abc',
    'qdm_example',
    'https://example.org/?sig=x',
    'value a%2Fb',
  ]) {
    expect(safeMessage({ agent_msg }, ['a/b'])).toBe('Quark rejected the request.')
  }
})

test('validation caps indexed issues and omits custom messages containing input', () => {
  const field = z.string().refine(() => false, { error: (issue) => String(issue.input) })
  const result = z.array(z.object({ name: field })).safeParse(Array(25).fill({ name: 'sensitive' }))
  if (result.success) throw Error('Expected invalid fields')
  const { issues } = invalidInput(result.error.issues).options
  expect(issues).toHaveLength(20)
  expect(issues?.[19]?.path).toBe('19.name')
  expect(JSON.stringify(issues)).not.toContain('sensitive')
})
