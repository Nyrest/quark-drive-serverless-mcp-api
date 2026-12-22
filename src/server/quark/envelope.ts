import { AppError, type Notice } from '../../shared/errors'
import type { Envelope, RequestSpec, QuarkReply } from './gateway'
export function normalize(raw: Record<string, unknown>, remapped: boolean): Envelope {
  if (!remapped || !('code' in raw)) return raw
  const { status, metadata, data, member_hint, code } = raw
  const pc = typeof status === 'number' && status >= 100
  if (!pc && ('status' in raw || !('metadata' in raw))) return raw
  const req_id = pc ? raw.req_id : (metadata as Record<string, unknown> | null)?.req_id
  const ok = code === (pc ? 0 : 2000000)
  return {
    req_id,
    data,
    metadata,
    member_hint,
    ...(ok
      ? { status: 0 }
      : { status: -1, errno: code, error_info: (pc ? raw.message : raw.msg) || '' }),
  } as Envelope
}
export function accepted(spec: RequestSpec, body: Envelope) {
  const task = (body.data as { task_id?: unknown } | undefined)?.task_id
  const path = spec.path
  return (
    typeof task === 'string' &&
    task.length > 0 &&
    (path === '/open/v1/file/rename/batch' ||
      (!!spec.body?.batch_id &&
        (path === '/open/v1/dir/batch' ||
          (path === '/open/v1/file/move' && spec.body.action_type === 3))))
  )
}
// A write that already has a task must not be sent again, even if the reply also reports an error.
export function taskStarted(spec: RequestSpec, body: Envelope) {
  const task = (body.data as { task_id?: unknown } | undefined)?.task_id
  return (
    spec.method === 'POST' && !spec.transportRetry && typeof task === 'string' && task.length > 0
  )
}
export function authCode(n: unknown): n is number {
  return (
    typeof n === 'number' &&
    ((n >= 10001 && n <= 10003) ||
      (n >= 11000 && n <= 11017) ||
      [11020, 11021, 12001, 12002, 12003, 12004].includes(n))
  )
}
// A link with a credential parameter is unsafe as a whole. Keep ordinary source,
// campaign and search parameters intact, including names such as "keyword".
const credentialName =
  /token|password|passcode|pwd|signature|authorization|secret|cookie|session|ticket|credential|expires|(?:^|[-_])(?:pass|sig|sign|auth|code|key)(?:$|[-_])|(?:api|access|auth|sign|private)key$|authcode$/i
function containsSecret(value: string, secrets: readonly string[]) {
  return (
    secrets.some((s) => s && (value.includes(s) || value.includes(encodeURIComponent(s)))) ||
    /qdm_|bearer\s|(?:token|signature|auth_key|password|passcode|pwd|cookie|expires|secret|ticket|session|credential)\s*[:=]|(?:^|[?&#])(?:sig|sign|auth|key|code|access_key|api_key)=/i.test(
      value,
    )
  )
}

export function safeMessage(body: Envelope, secrets: readonly string[] = []) {
  const message = [body.agent_msg, body.error_info, body.errorInfo].find(
    (value) => typeof value === 'string' && value.trim(),
  )
  if (
    !message ||
    message.length > 512 ||
    /https?:|[\r\n]|authorization|x-pan-/i.test(message) ||
    containsSecret(message, secrets)
  )
    return 'Quark rejected the request.'
  return message.trim()
}

function safeFragment(hash: string, secrets: readonly string[]) {
  let fragment: string
  try {
    fragment = decodeURIComponent(hash.slice(1))
  } catch {
    return false
  }
  if (containsSecret(fragment, secrets)) return false
  return fragment
    .split(/[?&#;/]/)
    .every((part) => !part.includes('=') || !credentialName.test(part.split('=')[0].trim()))
}

export function safeNotice(body: Envelope, secrets: readonly string[] = []): Notice | undefined {
  const hint = typeof body.member_hint === 'string' ? body.member_hint : undefined
  const text = hint && containsSecret(hint, secrets) ? '[redacted]' : hint
  const raw = body.metadata?.skill_vip_url
  let url: string | undefined
  if (typeof raw === 'string' && !containsSecret(raw, secrets) && URL.canParse(raw)) {
    const u = new URL(raw)
    if (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      /(^|\.)quark\.cn$/i.test(u.hostname) &&
      ![...u.searchParams].some(
        ([key, value]) => credentialName.test(key) || containsSecret(value, secrets),
      ) &&
      safeFragment(u.hash, secrets)
    )
      url = u.href
  }
  if (text === undefined && !url) return undefined
  const link = url ? `[去升级](${url})` : ''
  return {
    kind: 'member_hint',
    text: [text, link].filter(Boolean).join('\n\n'),
    ...(url ? { url } : {}),
  }
}
export function requireData<T>(reply: QuarkReply<T>, secrets: readonly string[] = []): T {
  const { body, accepted } = reply
  if ((body.status === 0 || accepted) && body.data != null) return body.data
  const code = typeof body.errno === 'number' ? body.errno : reply.httpStatus
  const category =
    code === 11000 ? 'reconnect' : [429, 42900].includes(code) ? 'rate_limited' : 'upstream'
  const id = body.req_id ?? body.reqId
  const message = safeMessage(body, secrets)
  throw new AppError(category, message, {
    notice: safeNotice(body, secrets),
    upstream: {
      code,
      message,
      requestId: typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id) ? id : undefined,
    },
  })
}
