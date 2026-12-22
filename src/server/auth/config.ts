import type { DatabaseSync } from 'node:sqlite'
import { betterAuth } from 'better-auth'
import { jwt, signJWT } from 'better-auth/plugins'
import { createAuthEndpoint } from 'better-auth/api'
import { z } from 'zod'
import { passkey } from '@better-auth/passkey'
import { mcp } from '@better-auth/mcp'
import { oauthScopes } from '../../shared/scopes'
export const accessSeconds = 3600
export const refreshSeconds = 30 * 86400
export function makeAuth(
  env: { DB: D1Database | DatabaseSync; BETTER_AUTH_SECRET: string },
  origin: string,
) {
  const allowed = [...oauthScopes, 'offline_access']
  return betterAuth({
    database: env.DB,
    baseURL: origin,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [origin],
    logger: { disabled: true },
    telemetry: { enabled: false },
    // Requests are limited in D1 before reaching the provider.
    rateLimit: { enabled: false },
    advanced: { ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] } },
    session: { freshAge: 900 },
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12 },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      {
        id: 'persistent-grant',
        endpoints: {
          signPersistentGrant: createAuthEndpoint.serverOnly(
            {
              method: 'POST',
              body: z.object({
                sub: z.string(),
                client: z.string(),
                scope: z.string(),
                sid: z.string().optional(),
              }),
            },
            async (ctx) => {
              const { sub, client, scope, sid } = ctx.body
              const iat = Math.floor(Date.now() / 1000),
                exp = iat + accessSeconds
              const token = await signJWT(ctx, {
                header: { typ: 'at+jwt' },
                payload: {
                  sub,
                  aud: `${origin}/mcp`,
                  client_id: client,
                  azp: client,
                  scope,
                  sid,
                  iss: ctx.context.baseURL,
                  iat,
                  exp,
                  jti: crypto.randomUUID(),
                },
              })
              return {
                access_token: token,
                expires_in: accessSeconds,
                expires_at: exp,
                scope,
                token_type: 'Bearer',
              }
            },
          ),
        },
      },
      passkey({
        rpID: new URL(origin).hostname,
        rpName: 'Quark Drive',
        origin,
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      }),
      mcp({
        loginPage: '/login',
        consentPage: '/consent',
        resource: `${origin}/mcp`,
        scopes: allowed,
        advertisedMetadata: {
          token_endpoint_auth_methods_supported: [
            'none',
            'client_secret_basic',
            'client_secret_post',
          ],
        },
        accessTokenExpiresIn: accessSeconds,
        refreshTokenExpiresIn: refreshSeconds,
        clientRegistrationDefaultScopes: ['drive.read'],
        clientRegistrationAllowedScopes: allowed,
        refreshTokenReuseInterval: 0,
        grantTypes: ['authorization_code', 'refresh_token'],
        clientRegistrationDefaultApplicationType: 'infer',
        validateRedirectUri: (uri, list, ok) => ok && list.includes(uri),
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationRequirePKCE: true,
        storeTokens: 'hashed',
        storeClientSecret: 'hashed',
      }),
    ],
  })
}
