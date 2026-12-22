import { env } from 'cloudflare:workers'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { requireSession } from '../auth/session'
import { AppKeys } from '../quark/app-keys'

async function keys() {
  await requireSession(getRequest())
  return new AppKeys(env.DB)
}
export const appKeyStatus = createServerFn({ method: 'GET' }).handler(async () =>
  (await keys()).diagnostics(),
)
export const setAppKeyUpdates = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ enabled: z.boolean() }))
  .handler(async ({ data }) => {
    const app = await keys()
    await app.toggle(data.enabled)
    return app.diagnostics()
  })
export const checkAppKey = createServerFn({ method: 'POST' }).handler(async () => {
  const app = await keys()
  await app.check()
  return app.diagnostics()
})
