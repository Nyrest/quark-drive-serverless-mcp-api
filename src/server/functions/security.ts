import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { z } from 'zod'
import { dashboardPost, revoke, security } from '../auth/dashboard'

const id = z.string().min(1).max(128)
export const getSecurity = createServerFn({ method: 'GET' }).handler(() => security(getRequest()))
export const revokeSession = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ id }))
  .handler(({ data }) => revoke(getRequest(), data.id))
export const signOutEverywhere = createServerFn({ method: 'POST' }).handler(async () => {
  await revoke(getRequest())
  return dashboardPost('sign-out')
})
export const changePassword = createServerFn({ method: 'POST' })
  .validator(
    z.strictObject({
      currentPassword: z.string().min(1).max(128),
      newPassword: z.string().min(12).max(128),
    }),
  )
  .handler(({ data }) => dashboardPost('change-password', data))
export const renamePasskey = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ id, name: z.string().trim().min(1).max(80) }))
  .handler(({ data }) => dashboardPost('passkey/update-passkey', data))
export const removePasskey = createServerFn({ method: 'POST' })
  .validator(z.strictObject({ id }))
  .handler(({ data }) => dashboardPost('passkey/delete-passkey', data))
