import { z } from 'zod'
import { AppError } from '../../shared/errors'
import type { Env } from '../env'
import { makeAuth } from './config'
import { checkOrigin } from './origin'
import { limit } from './limits'

const credentials = z.strictObject({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(12).max(128),
})
const workersHost =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.workers\.dev$/
export function setupOrigin(request: Request, env: Env) {
  const url = new URL(request.url)
  checkOrigin(request, env.TRUSTED_ORIGIN ?? url.origin)
  if (
    import.meta.env.DEV &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    ['http:', 'https:'].includes(url.protocol)
  )
    return url.origin
  if (
    url.protocol !== 'https:' ||
    url.port ||
    (!env.TRUSTED_ORIGIN && !workersHost.test(url.hostname))
  )
    throw new AppError('forbidden')
  return url.origin
}
export async function setupState(request: Request, env: Env) {
  const origin = setupOrigin(request, env)
  const installed = await env.DB.prepare(
    'SELECT origin FROM installation WHERE id=1',
  ).first<string>('origin')
  if (installed && origin !== installed) throw new AppError('forbidden')
  return { installed: installed !== null, origin }
}

export async function claim(request: Request, env: Env, input: unknown) {
  const { origin, installed } = await setupState(request, env)
  if (installed) return { status: 'already_setup' as const }
  if (request.headers.get('origin') !== origin) throw new AppError('forbidden')
  const parsed = credentials.safeParse(input)
  if (!parsed.success) throw new AppError('invalid_input')
  await limit(env.DB, request, 'setup', 50)
  const { email, password } = parsed.data
  const hash = await (await makeAuth(env, origin).$context).password.hash(password)
  const userId = crypto.randomUUID(),
    now = Date.now(),
    date = new Date(now).toISOString()
  try {
    await env.DB.batch([
      env.DB.prepare('INSERT INTO installation(id,user_id,origin,created_at) VALUES(1,?,?,?)').bind(
        userId,
        origin,
        now,
      ),
      env.DB.prepare(
        "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,'Owner',?,0,?,?)",
      ).bind(userId, email, date, date),
      env.DB.prepare(
        "INSERT INTO account(id,userId,accountId,providerId,password,createdAt,updatedAt) VALUES(?,?,?,'credential',?,?,?)",
      ).bind(crypto.randomUUID(), userId, userId, hash, date, date),
    ])
  } catch {
    if ((await setupState(request, env)).installed) return { status: 'already_setup' as const }
    throw new AppError('internal')
  }
  return { status: 'created' as const }
}
