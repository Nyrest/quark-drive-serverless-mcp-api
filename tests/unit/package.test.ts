import { test, expect } from 'vitest'
import { archive, source } from '../fixtures/fake-quark/zip'
import { extractPackage, compressedLimit, expandedLimit } from '../../src/server/quark/package'
import { restrictedFetch } from '../../src/server/quark/hosts'
test('deflated package parsing accepts exactly one pair without evaluating code', () => {
  expect(extractPackage(archive(`throw Error();const k=${source}`)).clientId).toBe('test-client')
  for (const bytes of [
    archive().slice(0, -1),
    archive(''),
    archive(source + source),
    archive(`${source},signKey:"bad"`),
    archive(`${source},clientId:"x"`),
    archive(source, '../scripts/quark-drive.cjs'),
    archive(source.replace('test-client', '')),
    new Uint8Array(compressedLimit + 1),
    archive('x'.repeat(expandedLimit + 1)),
  ]) {
    expect(() => extractPackage(bytes)).toThrow()
  }
  const data = archive()
  data[58] ^= 1
  expect(() => extractPackage(data)).toThrow()
})
test.each([
  'https://quark.cn.example.org',
  'http://quark.cn',
  'https://foo@quark.cn/',
  'https://quark.cn:8080',
  'https://127.0.0.1',
  'https://[::1]',
  'https://notquark.cn',
])('rejects %s initially and on redirect', async (target) => {
  let calls = 0
  const send = async () => {
    calls++
    return Response.redirect(target)
  }
  await expect(restrictedFetch(new URL(target), {}, undefined, send)).rejects.toMatchObject({
    code: 'storage_host_unapproved',
  })
  expect(calls).toBe(0)
  await expect(
    restrictedFetch(new URL('https://quark.cn'), {}, undefined, send),
  ).rejects.toMatchObject({ code: 'storage_host_unapproved' })
  expect(calls).toBe(1)
})
