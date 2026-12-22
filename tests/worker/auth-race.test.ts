import { env } from 'cloudflare:workers'
import { applyD1Migrations } from 'cloudflare:test'
import { expect, test } from 'vitest'
import { claim } from '../../src/server/auth/setup'
import { randomSecret } from '../../src/server/auth/tokens'
test('50 concurrent admin claims commit just one full installation', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const origin = 'https://drive.fixture.workers.dev'
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      claim(new Request(origin, { method: 'POST', headers: { origin } }), env, {
        email: `owner${i}@example.org`,
        password: randomSecret(),
      }),
    ),
  )
  expect(results.filter((r) => r.status === 'created')).toHaveLength(1)
  expect(results.filter((r) => r.status === 'already_setup')).toHaveLength(49)
  for (const table of ['installation', 'user', 'account']) {
    expect(await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first('count')).toBe(1)
  }
  expect(
    await env.DB.prepare(`SELECT email FROM installation i JOIN user u ON i.user_id=u.id
 JOIN account a ON a.userId=i.user_id WHERE a.providerId='credential'`).first('email'),
  ).toBe(`owner${results.findIndex((r) => r.status === 'created')}@example.org`)
}, 30000)
