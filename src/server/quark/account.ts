import { z } from 'zod'
import { AppError } from '../../shared/errors'
import { requireData } from './envelope'
import type { QuarkGateway } from './gateway'
import { allowedUrl } from './hosts'

const raw = z.union([z.number(), z.string().max(128)]).nullish()
export const infoSchema = z.object({
  userInfo: z.object({ nickname: z.string().max(1024) }).nullable(),
  vipInfo: z.object({ vipType: raw, expiresIn: raw, used: raw, capacity: raw }).nullable(),
})
async function read(
  gateway: Pick<QuarkGateway, 'accountKey' | 'request'>,
  path: string,
  accountKey?: string,
) {
  const r = await gateway.request<Record<string, unknown>>({ method: 'GET', path, accountKey })
  if (r.body.status === 0 && r.body.data == null) return null
  return requireData(r)
}
export async function accountInfo(gateway: Pick<QuarkGateway, 'accountKey' | 'request'>) {
  const key = await gateway.accountKey()
  const vip = await read(gateway, '/open/v1/user/get_vip_info', key)
  const user = await read(gateway, '/open/v1/user/info', key)
  return infoSchema.parse({
    userInfo: user ? { nickname: user.nickname || 'N/A' } : null,
    vipInfo: vip
      ? { vipType: vip.vip_type, expiresIn: vip.expires_in, used: vip.used, capacity: vip.capacity }
      : null,
  })
}
export async function upgradeLink(gateway: Pick<QuarkGateway, 'accountKey' | 'request'>) {
  const link = (await read(gateway, '/open/v1/user/info'))?.skill_vip_url
  try {
    if (typeof link !== 'string' || !link.trim()) throw new AppError('upstream')
    const url = new URL(link)
    await allowedUrl(url)
    if ([...url.searchParams.keys()].some((k) => /token|sign|cookie|auth_key/i.test(k)))
      throw new AppError('upstream')
    return { skill_vip_url: link }
  } catch {
    throw new AppError('upstream', undefined, {
      upstream: { code: -2302, message: 'No usable upgrade link.' },
    })
  }
}
