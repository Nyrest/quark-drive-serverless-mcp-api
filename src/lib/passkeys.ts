import { createAuthClient } from 'better-auth/client'
import { passkeyClient } from '@better-auth/passkey/client'
const auth = createAuthClient({ plugins: [passkeyClient()] })
export async function passkey(name?: string) {
  const result =
    name === undefined ? await auth.signIn.passkey() : await auth.passkey.addPasskey({ name })
  if (result.error) throw Error()
}
