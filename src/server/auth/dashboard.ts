import { env } from 'cloudflare:workers'
import { appendResponseHeader, getRequest } from '@tanstack/react-start/server'
import { AppError } from '../../shared/errors'
import { authRoute } from './router'
import { requireSession } from './session'

export async function dashboardPost(path: string, body: unknown = {}) {
  const request = getRequest()
  const headers = new Headers(request.headers)
  headers.set('content-type', 'application/json')
  headers.set('accept', 'application/json')
  headers.delete('content-length')
  const result = await authRoute(
    new Request(new URL(`/api/auth/${path}`, request.url), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
    env,
  )
  for (const cookie of result.headers.getSetCookie()) appendResponseHeader('set-cookie', cookie)
  if (!result.ok) throw new AppError(result.status === 429 ? 'rate_limited' : 'unauthorized')
  const data = await result.json<{ url?: string; redirect?: boolean }>()
  return { ok: true, url: data?.redirect ? data.url : undefined }
}
export async function security(request: Request) {
  const { sessionId, userId } = await requireSession(request)
  const [sessions, keys] = await Promise.all([
    env.DB.prepare(
      `SELECT id,userAgent,createdAt,expiresAt FROM session WHERE userId=? AND expiresAt>? ORDER BY createdAt DESC`,
    )
      .bind(userId, new Date().toISOString())
      .all<{ id: string; userAgent: string | null; createdAt: string; expiresAt: string }>(),
    env.DB.prepare(
      'SELECT id,name,createdAt,deviceType,backedUp FROM passkey WHERE userId=? ORDER BY createdAt DESC',
    )
      .bind(userId)
      .all<{
        id: string
        name: string | null
        createdAt: string | null
        deviceType: string
        backedUp: number
      }>(),
  ])
  return {
    sessions: sessions.results.map((s) => ({
      ...s,
      current: s.id === sessionId,
      createdAt: Date.parse(s.createdAt),
      expiresAt: Date.parse(s.expiresAt),
    })),
    passkeys: keys.results.map((k) => ({
      ...k,
      createdAt: k.createdAt ? Date.parse(k.createdAt) : null,
      backedUp: !!k.backedUp,
    })),
  }
}
export async function revoke(request: Request, id?: string) {
  const { userId } = await requireSession(request)
  if (id) await env.DB.prepare('DELETE FROM session WHERE id=? AND userId=?').bind(id, userId).run()
  else await env.DB.prepare('DELETE FROM session WHERE userId=?').bind(userId).run()
  return { ok: true }
}
