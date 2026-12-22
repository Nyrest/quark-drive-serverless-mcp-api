import { expect, test } from 'vitest'
import { authorizePage, exchangeCredentials, expiry, unbindUrl } from '../../src/server/quark/auth'
import { request } from '../../src/server/quark/client'
import { dummy } from '../fixtures/fake-quark'

const now = 1800000000000
test('only unambiguous absolute and relative times are scheduled', () => {
  for (const n of [null, undefined, -1, NaN, 0, 1, '', now - 1, Number.MAX_SAFE_INTEGER, '1e10'])
    expect(expiry(n, now)).toBeNull()
  expect(expiry((now + 3600000) / 1000, now)).toBe(now + 3600000)
  expect(expiry(String(now + 3600000), now)).toBe(now + 3600000)
  expect(expiry(3600, now, true)).toBe(now + 3600000)
  expect(expiry(3600000, now, true)).toBeNull()
  expect(expiry(86400000, now, true)).toBe(now + 86400000)
})
test('the complete authorization page preserves fragment and device, rejects insecure and misleading hosts', async () => {
  const page = (url: string) =>
    authorizePage(
      { page_code: 'hidden-code', authorize_page_url: url, device_id: 'page-id' },
      'uuid',
      'client',
    )
  for (const url of [
    'http://pan.quark.cn',
    'https://pan.quark.cn.invalid',
    'https://user@pan.quark.cn',
    'https://pan.quark.cn:8080',
  ])
    await expect(page(url)).rejects.toThrow()
  const result = new URL(
    (await page('https://pan.quark.cn/?device_id=present&other=test&page_code=hidden-code#/login'))
      .url,
  )
  expect(result.hash).toBe('#/login')
  expect(Object.fromEntries(result.searchParams)).toMatchObject({
    device_id: 'present',
    other: 'test',
    page_code: 'hidden-code',
    client_device_id: 'uuid',
    scope: 'clouddrive.base clouddrive.netdisk',
    redirect_uri: '',
  })
  expect(new URL(unbindUrl('a/b')).searchParams.get('revoke_device_id')).toBe('a/b')
})
test('second confirmation requires a previous matching user and never borrows the old refresh value', () => {
  const old = { accessToken: 'fixture', refreshToken: 'unused', userId: 'abc', expiresAt: null }
  const data = { status: 'second_confirmed', user_id: 'abc' }
  expect(exchangeCredentials(data, old, now).refreshToken).toBeUndefined()
  expect(() => exchangeCredentials({ ...data, user_id: 'other' }, old, now)).toThrow()
})
test.each([
  ['POST', undefined, 1],
  ['GET', undefined, 2],
  ['POST', true, 2],
  ['GET', false, 1],
] as const)('socket loss on %s with retry setting %s', async (method, transportRetry, total) => {
  let calls = 0
  const send = async () => {
    calls++
    throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
  }
  await expect(
    request(
      { method, path: '/open/v1/file/move', transportRetry },
      {
        current: async () => ({ accessToken: 'dummy', userId: 'owner', expiresAt: null }),
        update: async () => {},
        rotate: async () => {},
      },
      { resolve: async () => dummy, recordAuth: async () => {}, reject: async () => {} },
      send,
    ),
  ).rejects.toThrow()
  expect(calls).toBe(total)
})

import { accountInfo, upgradeLink } from '../../src/server/quark/account'
import type { RequestSpec } from '../../src/server/quark/gateway'

test('account reads use one identity, project safe fields and refresh the membership link', async () => {
  const specs: RequestSpec[] = []
  const data: unknown[] = [
    { vip_type: 'SVIP', expires_in: 'unknown', used: 1, capacity: '999' },
    { user_id: 'private', nickname: 'Owner', skill_vip_url: 'stale' },
    { skill_vip_url: 'https://pan.quark.cn/vip?from=drive' },
    { skill_vip_url: 'https://pan.quark.cn/vip?signature=restricted' },
  ]
  const gateway = {
    accountKey: async () => 'partition',
    async request<T>(spec: RequestSpec) {
      specs.push(spec)
      return {
        accepted: false,
        authError: false,
        httpStatus: 200,
        body: { status: 0, data: data.shift() as T },
      }
    },
  }
  expect(await accountInfo(gateway)).toEqual({
    vipInfo: { vipType: 'SVIP', expiresIn: 'unknown', used: 1, capacity: '999' },
    userInfo: { nickname: 'Owner' },
  })
  expect(specs.map((s) => s.path)).toEqual(['/open/v1/user/get_vip_info', '/open/v1/user/info'])
  expect(specs.every((s) => s.accountKey === 'partition')).toBe(true)
  expect((await upgradeLink(gateway)).skill_vip_url.endsWith('?from=drive')).toBe(true)
  await expect(upgradeLink(gateway)).rejects.toMatchObject({
    options: { upstream: { code: -2302 } },
  })
})

test.each(['membership', 'profile', 'upgrade'] as const)(
  'specific fallback for a failed %s read',
  async (kind) => {
    const gateway = {
      accountKey: async () => 'fixture',
      async request<T>(spec: RequestSpec) {
        const skip = kind === 'profile' && spec.path.endsWith('get_vip_info')
        return {
          accepted: false,
          authError: false,
          httpStatus: 200,
          body: { status: skip ? 0 : -1, data: {} as T, errno: 42, error_info: 'token=private' },
        }
      },
    }
    await expect(
      kind === 'upgrade' ? upgradeLink(gateway) : accountInfo(gateway),
    ).rejects.toMatchObject({
      message: expect.stringContaining(kind),
      options: { upstream: { code: 42 }, recovery: expect.any(String) },
    })
  },
)
