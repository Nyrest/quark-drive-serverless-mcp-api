import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { AppError } from '../../shared/errors'
import { requireSession } from '../auth/session'
import { quarkHost } from '../quark/hosts'

const host = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
async function list() {
  return (
    await env.DB.prepare(
      'SELECT host,approved_at AS approvedAt FROM approved_hosts ORDER BY host',
    ).all<{ host: string; approvedAt: number }>()
  ).results
}
export const approvedHosts = createServerFn({ method: 'GET' }).handler(async () => {
  await requireSession(getRequest())
  return list()
})
export const approveHost = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ host, confirm: z.literal(true) }))
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    if (quarkHost(data.host) || new URL(`https://${data.host}`).hostname !== data.host)
      throw new AppError('invalid_input')
    await env.DB.prepare('INSERT OR IGNORE INTO approved_hosts VALUES(?,?)')
      .bind(data.host, Date.now())
      .run()
    return list()
  })
export const removeHost = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ host }))
  .handler(async ({ data }) => {
    await requireSession(getRequest())
    await env.DB.prepare('DELETE FROM approved_hosts WHERE host=?').bind(data.host).run()
    return list()
  })
