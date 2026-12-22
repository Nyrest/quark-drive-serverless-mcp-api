import { test, expect } from 'vitest'
import { setupOrigin } from '../../src/server/auth/setup'
import { googleCallback } from '../../src/server/auth/origin'
import { tokenInput } from '../../src/server/auth/tokens'
import type { Env } from '../../src/server/env'

test('setup accepts a canonical workers.dev host and ignores forwarded names', () => {
  const origin = 'https://quark-drive.example.workers.dev'
  const request = new Request(origin, {
    headers: { 'x-forwarded-host': 'elsewhere.example', 'x-forwarded-proto': 'http' },
  })
  expect(setupOrigin(request, {} as Env)).toBe(origin)
  for (const url of [
    'http://quark-drive.example.workers.dev',
    'https://preview.quark-drive.example.workers.dev',
    'https://example.workers.dev',
    'https://drive.example.workers.dev:8080',
    'https://drive.example.workers.dev.example.org',
  ]) {
    expect(() => setupOrigin(new Request(url), {} as Env)).toThrow()
  }
  const custom = 'https://drive.example.org'
  const env = { TRUSTED_ORIGIN: custom } as Env
  expect(setupOrigin(new Request(custom), env)).toBe(custom)
  expect(() => setupOrigin(request, env)).toThrow()
  expect(() =>
    setupOrigin(new Request(custom, { headers: { host: 'evil.example.org' } }), env),
  ).toThrow()
})
test('manual Google callbacks require exact HTTPS endpoint variants', () => {
  expect(googleCallback('https://oauth-redirect.googleusercontent.com/a/fixture')).toBe(true)
  for (const address of [
    'https://oauth-redirect.googleusercontent.com/r/*',
    'https://oauth-redirect.googleusercontent.com.evil.example/r/a',
    'https://oauth-redirect.googleusercontent.com/r/../',
    'http://oauth-redirect.googleusercontent.com/a/fixture',
  ]) {
    expect(googleCallback(address)).toBe(false)
  }
})
test('personal token creation requires a scope and bounded expiry', () => {
  const valid = { name: 'demo', scopes: ['transfer.direct'] }
  expect(tokenInput.parse(valid).days).toBe(90)
  for (const bad of [
    { days: 366 },
    { days: 0 },
    { days: 0.5 },
    { scopes: [] },
    { scopes: ['offline_access'] },
  ]) {
    expect(tokenInput.safeParse({ ...valid, ...bad }).success).toBe(false)
  }
})
