import { AppError } from '../../shared/errors'
import type { Credentials } from './client'
import { allowedUrl } from './hosts'

export const uploadAgents = [
  'deepseek',
  'workbuddy',
  'kimiwork',
  'kimiclaw',
  'hermes',
  'wukong',
  'arkclaw',
  'qclaw',
  'quark',
  'zcode',
  'cursor',
  'trae',
  'dumate',
  'marvis',
  'qwenpaw',
  'ima',
  'cherrystudio',
  'antigravity',
  'wpslingxi',
  'octop',
  'teleagent',
  'kilocode',
  'catclaw',
  'grok',
  'picoclaw',
  'cozeclaw',
  'claudecode',
  'codex',
  'qwenwork',
  'qoderwork',
  'qoder',
  'minimax',
  'doubao',
  'easyclaw',
  'maxclaw',
  'openclaw',
  'qwencowork',
  'opencode',
  'pi',
] as const
export const identity = {
  agent_id: 'quark-drive',
  device_name: 'Quark Drive on Cloudflare Workers',
  work_dir: '',
}
export const pagePath = '/agent/v1/get_authorize_page_url'
export const rotatePath = '/agent/v1/oauth/access_token/rotate'
export const exchangePath = '/agent/v1/oauth/agent_auth_code'
export const pollPath = '/agent/v1/oauth/get_aac_by_pagecode'

export function pageRequest(
  clientDeviceId: string,
  clientId: string,
  userId?: string,
  unbind = false,
) {
  return {
    method: 'POST' as const,
    path: pagePath,
    body: {
      client_device_id: clientDeviceId,
      device_name: identity.device_name,
      agent_id: identity.agent_id,
      client_id: clientId,
      work_dir: identity.work_dir,
      ...(userId ? { current_user_id: userId } : {}),
      ...(!unbind ? { is_cloud_agent: 'true', is_unsure_agent: 'false' } : {}),
    },
  }
}
export function field(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined
}
export async function authorizePage(data: Record<string, unknown>, id: string, clientId: string) {
  const code = field(data.page_code)
  const url = new URL(field(data.authorize_page_url) ?? '')
  await allowedUrl(url)
  if (!code) throw new AppError('upstream')
  // Quark's link already carries its page code. The approval page needs it, so keep the link as sent.
  const q = url.searchParams
  q.set('client_id', clientId)
  q.set('scope', 'clouddrive.base clouddrive.netdisk')
  q.set('redirect_uri', '')
  if (!q.has('device_id') && field(data.device_id)) q.set('device_id', String(data.device_id))
  q.set('client_device_id', id)
  q.set('device_name', identity.device_name)
  q.set('agent_id', identity.agent_id)
  return { url: url.href, code }
}
export function unbindUrl(deviceId: string) {
  const flags =
    'S:custom|OPT:BACK_BTN_STYLE@0|OPT:SAREA@0|OPT:IMMERSIVE@0|qk_enable_gesture:false|OPT:S_BAR_MODE@0|OPT:W_PAGE_REFRESH@0'
  return `https://pan.quark.cn/open/v1/oauth/agent?revoke_device_id=${encodeURIComponent(deviceId)}&device_name=${encodeURIComponent(identity.device_name)}&uc_biz_str=${encodeURIComponent(flags)}&agent_id=${encodeURIComponent(identity.agent_id)}#/agent-oauth`
}
// A conservative scheduling window, not a claim about Quark's actual lifetimes.
// Ambiguous relative values (both seconds and milliseconds plausible) stay unknown.
export function expiry(value: unknown, now: number, relative = false) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null
  const candidates = [value, value * 1000]
    .map((n) => (relative ? now + n : n))
    .filter((n) => n - now >= 60000 && n - now <= 365 * 86400000)
  return candidates.length === 1 ? candidates[0] : null
}
export function exchangeCredentials(
  data: Record<string, unknown>,
  old: Credentials | undefined,
  now: number,
) {
  const userId = field(data.user_id)
  const accessToken =
    data.status === 'second_confirmed'
      ? userId === old?.userId
        ? old?.accessToken
        : undefined
      : field(data.access_token)
  if (!userId || !accessToken) throw new AppError('reconnect')
  return {
    userId,
    accessToken,
    refreshToken: field(data.refresh_token),
    deviceId: field(data.device_id) ?? old?.deviceId,
    expiresAt:
      expiry(data.access_token_expires_at, now) ??
      (data.status === 'second_confirmed' ? (old?.expiresAt ?? null) : null),
    refreshExpiresAt: expiry(data.refresh_token_expires_at, now),
  }
}
