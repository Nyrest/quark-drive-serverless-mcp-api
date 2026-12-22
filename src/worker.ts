import start from '@tanstack/react-start/server-entry'
import { preferences } from './i18n/preferences'
import { bearer } from './server/auth/bearer'
import { authenticateMcp } from './server/auth/mcp'
import { authRoute } from './server/auth/router'
import type { Env } from './server/env'
import { openapi } from './server/http/openapi'
import { isRestRoute, rest } from './server/http/rest'
import { secure } from './server/http/security'
import { skillBundle } from './server/http/skill-bundle'
import { mcp } from './server/mcp/tools'
import { AppKeys } from './server/quark/app-keys'
import { context } from './server/registry/context'
import { AppError, asAppError } from './shared/errors'

export { AccountObject } from './server/durable/account'
export { JobObject } from './server/durable/job'

async function route(req: Request, env: Env, id: string) {
  const url = new URL(req.url),
    p = url.pathname
  const { locale, theme } = preferences(req.headers)
  const lang = locale === 'zh' ? 'zh-CN' : 'en'
  if (p === '/healthz') return Response.json({ ok: true })
  if (p === '/openapi.json') return Response.json(openapi(locale))
  if (p === '/reference')
    return new Response(
      '<!doctype html><html lang="' +
        lang +
        '" data-theme="' +
        theme +
        '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
        (locale === 'zh' ? '夸克网盘 API' : 'Quark Drive API') +
        '</title></head><body><div id="app"></div><script defer src="/scalar-1.89.0.js"></script><script defer src="/reference.js"></script></body></html>',
      { headers: { 'content-type': 'text/html; charset=utf-8', 'Content-Language': lang } },
    )
  if (p.startsWith('/api/auth/') || p.startsWith('/.well-known/')) return authRoute(req, env)
  if (p === '/mcp')
    return authenticateMcp(req, env, (principal) => mcp(req, context(env, principal, req, id)))
  if (p.startsWith('/api/v1/') && isRestRoute(p))
    return rest(req, context(env, await bearer(req, env), req, id))
  if (/^\/(?:api|mcp|\.well-known|openapi\.json|reference|skill|healthz)(?:\/|$)/.test(p))
    throw new AppError('not_found')
  const res = await start.fetch(req)
  res.headers.set('Content-Language', lang)
  return res
}
export default {
  async fetch(req: Request, env: Env) {
    const id = crypto.randomUUID()
    try {
      if (new URL(req.url).pathname === '/skill/quark-drive.zip') return skillBundle(req, id)
      return secure(await route(req, env, id), id, new URL(req.url).pathname === '/reference')
    } catch (e) {
      const error = asAppError(e)
      return secure(
        Response.json(error.body(id), {
          status: error.status,
          headers: error.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {},
        }),
        id,
      )
    }
  },
  async scheduled(_event: ScheduledController, env: Env) {
    await Promise.all([
      new AppKeys(env.DB).check(),
      env.DB.prepare('DELETE FROM confirmations WHERE expires_at<=?').bind(Date.now()).run(),
    ])
  },
} satisfies ExportedHandler<Env>
