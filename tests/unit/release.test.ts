import { expect, test } from 'vitest'
import { openapi } from '../../src/server/http/openapi'
import { conditionalContent } from '../../src/server/http/rest'
import { operations } from '../../src/server/registry'

test.each(['en', 'zh'])('request and response contracts in %s', (locale) => {
  const doc = openapi(locale)
  for (const op of operations) {
    const method = op.rest.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete'
    const item = doc.paths?.[`/api/v1${op.rest.path}`]?.[method]
    expect(item?.description).toContain(locale === 'zh' ? '示例' : 'Example')
    for (const code of [401, 403, 429]) expect(item?.responses?.[code]).toBeDefined()
    if (op.confirm) expect(JSON.stringify(item?.responses?.[409])).toContain('ConfirmationRequired')
    if (op.effect !== 'read')
      expect(item?.parameters).toContainEqual(
        expect.objectContaining({ name: 'Idempotency-Key', in: 'header' }),
      )
    if (op.rest.stream === 'input')
      expect(item?.parameters).toContainEqual(
        expect.objectContaining({ name: 'attempt', in: 'query', required: true }),
      )
    if (op.rest.stream === 'output') {
      for (const name of ['Range', 'If-Range', 'If-None-Match'])
        expect(item?.parameters).toContainEqual(expect.objectContaining({ name, in: 'header' }))
      for (const code of [200, 206, 304, 416])
        expect(item?.responses?.[code]).toHaveProperty('headers')
    }
  }
})
test('matching validators cancel the upstream body and suppress range headers', () => {
  let cancelled = false
  const response = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true
      },
    }),
    { status: 206, headers: { ETag: '"abc"', 'Content-Range': 'bytes 1-2/10' } },
  )
  const get = (value: string) =>
    new Request('https://example.org', { headers: { 'If-None-Match': value } })
  expect(conditionalContent(get('"other"'), response)).toBe(response)
  const result = conditionalContent(get('"other", W/"abc"'), response)
  expect(result.status).toBe(304)
  expect(result.body).toBeNull()
  expect(result.headers.get('etag')).toBe('"abc"')
  expect(result.headers.has('content-range')).toBe(false)
  expect(cancelled).toBe(true)
})
