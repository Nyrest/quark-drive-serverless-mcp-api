import { AppError } from '../../shared/errors'
import { sha256 } from '../crypto'
import { type AppKey, type AppKeys, type SignatureRejected, signatureRejected } from './app-keys'
import { identity, rotatePath, uploadAgents } from './auth'
import { bundled } from './bundled.server'
import { accepted, authCode, normalize, taskStarted } from './envelope'
import type { QuarkReply, RequestSpec } from './gateway'
import { bounded, type FetcherFn } from './hosts'

const api = 'https://open-api-drive.quark.cn'
export const revokePath = '/api/v3/oauth_access_token/revoke_auth'
function agentOperation(spec: RequestSpec) {
  if (spec.method !== 'POST') return
  if (spec.path === '/agent/v1/file/search') return 'file'
  if (spec.path === '/agent/v1/share/create') return 'share'
}

// Use the same strict route boundary for RPC access and response redaction.
export function publicOperation(spec: RequestSpec) {
  return (
    agentOperation(spec) !== undefined ||
    /^\/open\/v1\/(?!oauth(?:\/|$))[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(spec.path)
  )
}
const remaps = new Map([
  ['/open/v1/share/detail', 'https://drive-pc.quark.cn/1/clouddrive/share/sharepage/v2/detail'],
  ['/open/v1/share/page_detail', 'https://drive-pc.quark.cn/1/clouddrive/share/sharepage/detail'],
  ['/open/v1/share/search', 'https://api-album.quark.cn/api/share/file/search'],
])
export interface Credentials {
  accessToken: string
  clientToken?: string
  refreshToken?: string
  deviceId?: string
  userId: string
  expiresAt: number | null
}
export interface Authorization {
  refused?(): void
  current(): Promise<Credentials | null>
  update(old: Credentials, accessToken: string): Promise<void>
  rotate(): Promise<void>
}
export async function signedHeaders(method: string, path: string, key: AppKey, now = Date.now()) {
  return new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-pan-client-id': key.clientId,
    'x-pan-tm': String(now),
    'x-pan-token': await sha256([method.toUpperCase(), path, now, key.signKey].join('&')),
  })
}
function endpoint(spec: RequestSpec, c: Credentials | null) {
  if (spec.path !== revokePath && !/^\/(?:open|agent)\/v1\/[A-Za-z0-9_/-]+$/.test(spec.path))
    throw new AppError('invalid_input')
  if (spec.path === '/open/v1/user/info') {
    return new URL(
      `${api + spec.path}?device_id=${encodeURIComponent(c?.deviceId ?? '')}&req_id=${crypto.randomUUID()}`,
    )
  }
  const mode =
    agentOperation(spec) ??
    spec.queryMode ??
    (spec.path.startsWith('/agent/')
      ? 'account'
      : spec.path.startsWith('/open/v1/share/')
        ? 'share'
        : 'file')
  const params = new URLSearchParams({ req_id: crypto.randomUUID() })
  if (mode !== 'account' && c) params.set('access_token', c.accessToken)
  function fields() {
    for (const [k, v] of Object.entries(spec.query ?? {})) {
      if (v != null && k !== 'access_token' && k !== 'req_id') params.set(k, String(v))
    }
  }
  if (mode === 'file') fields()
  if (!['account', 'download'].includes(mode))
    params.set('device_id', c?.deviceId || bundled.deviceId)
  if (mode !== 'file') fields()
  const dest = remaps.get(spec.path)
  if (dest?.includes('drive-pc')) {
    params.set('pr', 'ucpro')
    params.set('fr', 'third')
  }
  if (dest?.includes('api-album')) params.set('biz_scene', 'share-search')
  const query =
    mode === 'account' || mode === 'organize' || dest?.includes('api-album')
      ? params.toString()
      : [...params].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  return new URL(`${dest ?? api + spec.path}?${query}`)
}
async function dispatch(url: URL, spec: RequestSpec, init: RequestInit, send: FetcherFn) {
  const assistant =
    /^\/open\/v1\/assistant\/(?:ask|ask\/pull_result|file_organize|file_organize\/pull_result|file_organize\/confirm)$/.test(
      spec.path,
    )
  try {
    return await send(url, init)
  } catch (error) {
    if (error instanceof AppError) throw error
    const code =
      (error as { code?: string; cause?: { code?: string } })?.code ??
      (error as { cause?: { code?: string } })?.cause?.code
    if (
      !(spec.transportRetry ?? spec.method === 'GET') ||
      assistant ||
      !code ||
      !['EPIPE', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH'].includes(code) ||
      init.signal?.aborted
    )
      throw new AppError('upstream')
    try {
      return await send(url, init)
    } catch (retryError) {
      throw retryError instanceof AppError ? retryError : new AppError('upstream')
    }
  }
}
export async function request(
  spec: RequestSpec,
  auth: Authorization,
  keys: Pick<AppKeys, 'resolve' | 'recordAuth' | 'reject'>,
  send: FetcherFn = fetch,
  rejected: SignatureRejected = signatureRejected,
  prepared?: Headers,
): Promise<QuarkReply> {
  let c = await auth.current()
  if (!c && !spec.path.startsWith('/agent/')) throw new AppError('disconnected')
  const url = endpoint(spec, c)
  const secrets = new Set<string>()
  const remapped = remaps.has(spec.path)
  const body = spec.body === undefined ? undefined : JSON.stringify(spec.body)
  let replayed = false
  for (let attempt = 0; attempt < 3; attempt++) {
    const key = await keys.resolve()
    const signed = prepared ?? (await signedHeaders(spec.method, spec.path, key))
    for (;;) {
      const headers = new Headers(signed)
      const agent =
        spec.path === '/open/v1/file/upload_pre' && spec.method === 'POST'
          ? uploadAgents.find((id) => id === spec.body?.agent_id)
          : undefined
      headers.set('X-Agent-ID', agent ?? identity.agent_id)
      if (c?.accessToken) headers.set('Authorization', `Bearer ${c.accessToken}`)
      if (c?.clientToken) {
        headers.set('x-pan-client-token', c.clientToken)
        headers.set('x-client-token', c.clientToken)
      }
      if (remapped)
        for (const k of ['x-pan-client-id', 'x-pan-tm', 'x-pan-token']) headers.delete(k)
      const res = await dispatch(
        url,
        spec,
        {
          method: spec.method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(spec.timeoutMs ?? 60000),
        },
        send,
      )
      const bytes = await bounded(res, 8 * 1024 * 1024)
      // Account endpoints consume credentials privately. For ordinary replies, never
      // return echoed credentials, even inside an upstream diagnostic or URL.
      const publicReply = publicOperation(spec)
      if (publicReply) {
        for (const value of [
          c?.accessToken,
          c?.refreshToken,
          c?.clientToken,
          res.headers.get('x-new-access-token'),
        ]) {
          if (value) {
            secrets.add(value)
            secrets.add(encodeURIComponent(value))
          }
        }
      }
      let raw: Record<string, unknown>
      try {
        raw = JSON.parse(
          new TextDecoder().decode(bytes),
          publicReply
            ? (name: string, value: unknown) => {
                if (
                  /^(?:(?:x[-_](?:pan[-_])?)?(?:access|refresh|client)[_-]?token|page_code|agent_auth_code|x-new-access-token)$/i.test(
                    name,
                  )
                )
                  return undefined
                for (const s of secrets) {
                  if (name === s || (s.length >= 8 && name.includes(s))) return undefined
                  if (typeof value === 'string' && value.includes(s)) return '[redacted]'
                }
                return value
              }
            : undefined,
        )
      } catch {
        if ([401, 403].includes(res.status)) await keys.recordAuth(res.status)
        throw new AppError('upstream', undefined, {
          upstream: { code: res.status, message: 'Invalid response from Quark.' },
        })
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('upstream')
      const envelope = normalize(raw, remapped)
      const code = envelope.errno
      const taken = accepted(spec, envelope)
      const refused =
        !taken &&
        !taskStarted(spec, envelope) &&
        typeof code === 'number' &&
        [11001, 11017, 12003, 12004].includes(code) &&
        spec.path !== rotatePath
      if (refused) auth.refused?.()
      const reply = {
        httpStatus: res.status,
        body: envelope,
        accepted: taken,
        authError: !taken && authCode(code),
      }
      if (!taken && typeof code === 'number' && !remapped && rejected(code)) {
        await keys.reject(key)
        if (prepared) return reply
        break
      }
      if (!taken && (reply.authError || [401, 403].includes(res.status)))
        await keys.recordAuth(typeof code === 'number' ? code : res.status)
      if (!taken && code === 11000 && (replayed || spec.path !== rotatePath)) return reply
      const next = res.headers.get('x-new-access-token')
      if (c && next && next !== c.accessToken) await auth.update(c, next)
      if (!refused || replayed) return reply
      replayed = true
      if (code === 11001) await auth.rotate().catch(() => undefined)
      if (prepared) return reply
      c = await auth.current()
      if (!c) throw new AppError('disconnected')
    }
  }
  throw new AppError('signature_rejected')
}
