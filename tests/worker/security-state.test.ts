import { env, exports } from 'cloudflare:workers'
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { beforeAll, expect, test, vi } from 'vitest'
import { createToken } from '../../src/server/auth/tokens'
import { seal } from '../../src/server/crypto'
import { storage } from '../../src/server/domain/rename/store'
import { issue, resolve } from '../../src/server/domain/share/handles'
import { insert } from '../../src/server/domain/transfer/records'
import { restrictedFetch } from '../../src/server/quark/hosts'
import { operations } from '../../src/server/registry'
import { confirmations } from '../../src/server/registry/confirmations'
import { context } from '../../src/server/registry/context'
import { scopes } from '../../src/shared/scopes'

const origin = 'https://drive.fixture.workers.dev'
async function client(name: string) {
  const { id, token } = await createToken(env.DB, { name, scopes: [...scopes] })
  const principal = { kind: 'pat' as const, id, scopes: new Set(scopes) }
  const ctx = context(env, principal, new Request(origin), crypto.randomUUID())
  return {
    ctx,
    principal,
    send(path: string, method = 'GET', body?: unknown) {
      return exports.default.fetch(`${origin}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
  }
}
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
})
test('two transfer clients own independent records and pagination', async () => {
  const a = await client('a'),
    b = await client('b')
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  for (const id of ids) {
    await insert(
      a.ctx,
      {
        id,
        direction: 'upload',
        name: 'fixture',
        size: 1,
        transferred: 0,
        status: 'pending',
        directory: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { accountKey: 'fixture' },
    )
  }
  const page = await (await a.send('/transfers?limit=1')).json<{ nextCursor: string }>()
  expect(Boolean(page.nextCursor)).toBe(true)
  const path = `/transfers?cursor=${encodeURIComponent(page.nextCursor)}`
  expect(
    (await (await a.send(path)).json<{ data: { items: unknown[] } }>()).data.items,
  ).toHaveLength(1)
  expect(await (await b.send(path)).json()).toMatchObject({ data: { items: [] } })
  for (const id of [ids[0], crypto.randomUUID()]) {
    const item = `/transfers/${id}`
    for (const [method, url] of [
      ['GET', item],
      ['POST', `${item}/resume`],
      ['POST', `${item}/cancel`],
      ['DELETE', item],
      ['GET', `/downloads/${id}/content`],
    ]) {
      expect((await b.send(url, method)).status, url).toBe(404)
    }
  }
  expect(await (await a.send(`/transfers/${ids[0]}`)).json()).toMatchObject({
    data: { status: 'pending' },
  })
})

test('job resume is owner-bound and refuses uncertain outcomes without scheduling work', async () => {
  const a = await client('initiator'),
    b = await client('second')
  const id = crypto.randomUUID()
  const stub = env.JOBS.getByName(id)
  await runInDurableObject(stub, async (_, state) => {
    await state.storage.put('journal', {
      info: {
        id,
        kind: 'assistant.ask',
        status: 'unknown',
        resumable: false,
        updatedAt: Date.now(),
      },
      state: {},
      step: 1,
      pending: true,
      due: Date.now(),
      principal: a.principal,
    })
  })
  const path = `/jobs/${id}/resume`
  expect((await a.send(`/assistant/${id}`)).status).toBe(200)
  expect((await b.send(`/assistant/${id}`)).status).toBe(404)
  expect((await b.send(path, 'POST')).status).toBe(404)
  expect((await a.send(`/jobs/${crypto.randomUUID()}/resume`, 'POST')).status).toBe(404)
  const response = await a.send(path, 'POST')
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ error: { code: 'job_not_resumable' } })
  await runInDurableObject(stub, async (_, state) => {
    expect(await state.storage.getAlarm()).toBeNull()
  })
})

test('rename batches and share handles stay with the initiating token', async () => {
  const mock = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('No external calls expected'))
  try {
    const a = await client('first'),
      b = await client('second')
    const cipher = await seal(
      env.BETTER_AUTH_SECRET,
      'quark-credentials',
      '1',
      JSON.stringify({
        accessToken: 'fixture',
        deviceId: 'fixture',
        userId: 'fixture',
        expiresAt: null,
      }),
    )
    await runInDurableObject(env.ACCOUNT.getByName('account'), async (_, state) => {
      await state.storage.put('account', {
        generation: 1,
        device: 'fixture',
        grant: {
          epoch: 'fixture',
          cipher,
          expiresAt: null,
          lastSuccessAt: Date.now(),
          nextRefreshAt: null,
        },
      })
    })
    const key = await a.ctx.quark.accountKey()
    const batch = '0123456789abcdef'
    const store = storage(env, a.principal, key, batch)
    await store.save({ remaining: 0 })
    expect((await store.load()).remaining).toBe(0)
    expect((await b.send(`/rename/${batch}`)).status).toBe(404)
    expect((await b.send(`/rename/${batch}/resume`, 'POST')).status).toBe(404)
    const { handle } = await issue(a.ctx, key, { id: 'fixture' }, [])
    expect((await resolve(a.ctx, key, { handle })).id).toBe('fixture')
    expect((await b.send('/shares/detail', 'POST', { handle })).status).toBe(404)
    expect(mock).not.toHaveBeenCalled()
  } finally {
    mock.mockRestore()
  }
})

test('each registered confirmation uses single-use storage with expiry and principal, input and account binding', async () => {
  const a = await client('first'),
    b = await client('second')
  let now = Date.now(),
    account = 'first'
  const ledger = confirmations(
    env,
    a.principal,
    () => now,
    async () => account,
  )
  const other = confirmations(
    env,
    b.principal,
    () => now,
    async () => account,
  )
  const approved = operations.filter((op) => op.confirm)
  expect(approved.length).toBeGreaterThan(0)
  for (const op of approved) {
    const input = { choice: 1 }
    const make = () => ledger.issue(op.id, input, 'fixture')
    const { confirmationId: id } = await make()
    expect(await other.consume(id, op.id, input), op.id).toBe(false)
    expect(await ledger.consume(id, op.id, { choice: 2 }), op.id).toBe(false)
    expect(await ledger.consume(id, op.id, input), op.id).toBe(true)
    expect(await ledger.consume(id, op.id, input), op.id).toBe(false)
    const switched = await make()
    account = 'second'
    expect(await ledger.consume(switched.confirmationId, op.id, input), op.id).toBe(false)
    account = 'first'
    expect(await ledger.consume(switched.confirmationId, op.id, input), op.id).toBe(false)
    const expired = await make()
    now = expired.expiresAt
    expect(await ledger.consume(expired.confirmationId, op.id, input), op.id).toBe(false)
  }
})

test('storage URL policy is checked before transport and again on redirects', async () => {
  for (const target of [
    'http://quark.cn',
    'https://quark.cn:8443',
    ['https://user', 'quark.cn'].join('@'),
    'https://192.0.2.1',
    'https://[2001:db8::1]',
    'https://quark.cn.',
    'https://quark.cn.example.org',
    'https://near-quark.cn',
  ]) {
    const send = vi.fn(async () => Response.redirect(target))
    await expect(restrictedFetch(new URL(target), {}, env.DB, send)).rejects.toMatchObject({
      code: 'storage_host_unapproved',
    })
    expect(send).not.toHaveBeenCalled()
    await expect(
      restrictedFetch(new URL('https://storage.quark.cn'), {}, env.DB, send),
    ).rejects.toMatchObject({ code: 'storage_host_unapproved' })
    expect(send).toHaveBeenCalledTimes(1)
  }
})
