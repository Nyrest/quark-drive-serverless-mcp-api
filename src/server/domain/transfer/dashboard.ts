import { env } from 'cloudflare:workers'
import { requireSession } from '../../auth/session'
import { context } from '../../registry/context'
import { get, list, local, filters, identity } from './records'
import { resume } from './upload'
export async function dashboard(request: Request, check = requireSession) {
  const { userId } = await check(request)
  const ctx = context(
    env,
    { kind: 'session', id: userId, scopes: new Set(['transfer']) },
    request,
    crypto.randomUUID(),
  )
  return {
    list: (input: unknown) => list(ctx, filters.parse(input)),
    get: (input: unknown) => get(ctx, identity.parse(input).id),
    resume: (input: unknown) => resume(ctx, identity.parse(input).id),
    cancel: (input: unknown) => local(ctx, identity.parse(input).id, false),
    async deleteRecord(input: unknown) {
      await local(ctx, identity.parse(input).id, true)
      return { deleted: true }
    },
  }
}
