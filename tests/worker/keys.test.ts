import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { test, expect, beforeAll } from 'vitest'
import { archive } from '../fixtures/fake-quark/zip'
import { AppKeys } from '../../src/server/quark/app-keys'
import { request } from '../../src/server/quark/client'
const auth = {
  current: async () => ({ userId: 'dummy', accessToken: 'fake', expiresAt: null }),
  async update() {},
  async rotate() {},
}
const spec = { path: '/open/v1/file/list', method: 'GET' } as const
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
test('check on enable, bundled default, D1 precedence, immediate toggle, failure and fallback', async () => {
  let version = '1.0.27',
    calls = 0,
    target = 'https://pdds.quark.cn/token'
  const keys = new AppKeys(env.DB, async (url) => {
    calls++
    if (url.pathname.endsWith('skill_config'))
      return Response.json({ data: { config: { qkPanVersion: version, qkPan: target } } })
    if (url.hostname === 'pdds.quark.cn')
      return Response.redirect('https://pdds-c1-cdn.quark.cn/package')
    return new Response(archive())
  })
  const status = async () => {
    const d = await keys.diagnostics()
    return [d.enabled, d.source, d.version]
  }
  expect(await status()).toEqual([true, 'bundled', '1.0.26'])
  await keys.toggle(false)
  await keys.check()
  expect(calls).toBe(0)
  await keys.toggle(true)
  expect(calls).toBe(3)
  expect(await status()).toEqual([true, 'updated', '1.0.27'])
  await keys.toggle(false)
  expect(await status()).toEqual([false, 'bundled', '1.0.26'])
  await keys.check()
  expect(calls).toBe(3)
  await keys.toggle(true)
  expect(calls).toBe(4)
  expect(await status()).toEqual([true, 'updated', '1.0.27'])
  version = '1.0.28'
  await keys.check()
  expect(await status()).toEqual([true, 'updated', '1.0.28'])
  version = '1.0.29'
  target = 'https://private.invalid/path?secret=redacted'
  await keys.check()
  expect((await keys.diagnostics()).lastError).toBe('update_failed')
  expect(await status()).toEqual([true, 'updated', '1.0.28'])
  await request(spec, auth, keys, async () => Response.json({ errno: 11002 }))
  expect((await keys.diagnostics()).authCode).toBe(11002)
  expect(await status()).toEqual([true, 'updated', '1.0.28'])
  const seen: string[] = []
  await request(
    spec,
    auth,
    keys,
    async () => {
      seen.push((await keys.resolve()).version)
      return Response.json(seen.length === 3 ? { status: 0 } : { status: -1, errno: 999 })
    },
    (code) => code === 999,
  )
  expect(seen).toEqual(['1.0.28', '1.0.27', '1.0.26'])
  expect(await status()).toEqual([true, 'bundled', '1.0.26'])
  expect((await keys.diagnostics()).lastError).toBe('signature_rejected')
  await keys.toggle(false)
  await expect(
    request(
      spec,
      auth,
      keys,
      async () => Response.json({ errno: 999 }),
      (code) => code === 999,
    ),
  ).rejects.toMatchObject({ code: 'signature_rejected' })
})
