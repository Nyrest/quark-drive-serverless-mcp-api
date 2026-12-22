import { z } from 'zod'
import { AppError } from '../../shared/errors'
import { requireData, safeNotice, safeMessage } from './envelope'
import type { QuarkGateway } from './gateway'

const raw = z.union([z.number(), z.string().max(128)]).nullish()
export const infoSchema = z.object({
  userInfo: z.object({ nickname: z.string().max(1024) }).nullable(),
  vipInfo: z.object({ vipType: raw, expiresIn: raw, used: raw, capacity: raw }).nullable(),
})
async function read(
  gateway: Pick<QuarkGateway, 'accountKey' | 'request'>,
  path: string,
  accountKey?: string,
  upgrade = false,
) {
  const membership = path.endsWith('/get_vip_info')
  try {
    const r = await gateway.request<Record<string, unknown>>({ method: 'GET', path, accountKey })
    if (r.body.status === 0 && r.body.data == null) return null
    return requireData(r)
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'upstream') throw error
    const message = error.options.upstream?.message
    throw new AppError(
      'upstream',
      message && message !== 'Quark rejected the request.'
        ? message
        : upgrade
          ? 'Could not request an upgrade link.'
          : membership
            ? 'Could not read membership and capacity.'
            : 'Could not read the Quark profile.',
      {
        ...error.options,
        recovery: upgrade
          ? 'Check your connection and request a fresh upgrade link.'
          : membership
            ? 'Refresh the account details to check storage and membership.'
            : 'Check the connection and request the profile again.',
      },
    )
  }
}
export function checkLogin(user: Record<string, unknown> | undefined) {
  const nickname = typeof user?.nickname === 'string' ? user.nickname.trim() : ''
  if (typeof user?.user_id !== 'string' || !user.user_id.trim() || !nickname) return
  const name = safeMessage({ agent_msg: nickname }) === nickname ? nickname : '[redacted]'
  throw new AppError(
    'conflict',
    `Quark Drive is already connected to ${name}. 已连接夸克网盘账号「${name}」。`,
    {
      recovery:
        'To switch accounts, unbind in Quark Drive first. 如需切换账号，请先在夸克网盘中解除授权。',
    },
  )
}
export function vipUrl(value: unknown) {
  return safeNotice({ metadata: { skill_vip_url: value } })?.url
}
export function loginResult(userId: string, status: string, skill_vip_url?: string) {
  return {
    userId,
    status,
    skill_vip_url,
    msg:
      status === 'install_confirmed'
        ? 'All files are authorized. Change access in Quark Drive under Me → Login authorization → Other AI assistants. 已授权全部文件。可在夸克网盘 App → 我的 → 登录授权管理 → 其他 AI 助手授权中修改范围。'
        : 'Connected. Continue the unfinished task. 授权登录成功，继续未完成的任务。',
  }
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
  const link = vipUrl((await read(gateway, '/open/v1/user/info', undefined, true))?.skill_vip_url)
  if (link) return { skill_vip_url: link }
  throw new AppError('upstream', 'Quark did not provide a usable upgrade link.', {
    recovery: 'Request a fresh upgrade link or open membership in Quark Drive.',
    upstream: { code: -2302, message: 'No usable upgrade link.' },
  })
}
