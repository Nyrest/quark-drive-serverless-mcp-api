import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { beforeAll, expect, test, vi } from 'vitest'
import { quarkGateway } from '../../src/server/durable/account'
import { accountKey } from '../../src/server/durable/account-state'
import { AccountTransfers } from '../../src/server/durable/account-transfer'
import { exchangePath, pagePath, pollPath, rotatePath } from '../../src/server/quark/auth'
import { revokePath } from '../../src/server/quark/client'
import { filesApi } from '../../src/server/quark/files'
import { unwrap } from '../../src/server/quark/gateway'
import type { FetcherFn } from '../../src/server/quark/hosts'
import { shareApi } from '../../src/server/quark/share'
import { dummy, fakeQuark } from '../fixtures/fake-quark'

const epoch = Date.now() + 86400000
function gate() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const page = {
  authorize_page_url: 'https://pan.quark.cn/login?other=yes&page_code=private-page#/app',
  page_code: 'private-page',
  device_id: 'page-id',
}
const approval = { status: 'success', agent_auth_code: 'private-manual' }
const grant = {
  access_token: 'fixture-access',
  refresh_token: 'fixture-refresh',
  user_id: 'one',
  device_id: 'server-id',
  access_token_expires_at: epoch + 3600000,
}
const rotated = {
  access_token: 'updated-access',
  refresh_token: 'updated-refresh',
  expires_in: 3600,
}
const read = { method: 'GET' as const, path: '/open/v1/user/info' }
const ok = (data?: unknown, headers?: HeadersInit) => () =>
  Response.json({ status: 0, data }, { headers })
const error = (errno: number) => () =>
  Response.json({ status: -1, errno, error_info: 'untrusted text' })
function script(...responses: (() => Response)[]) {
  let upstream: ReturnType<typeof fakeQuark> | undefined
  const send: FetcherFn = async (url, init) => {
    upstream ??= fakeQuark(...responses.map((create) => create()))
    return upstream.send(url, init)
  }
  return {
    send,
    get calls() {
      return upstream?.calls ?? []
    },
  }
}
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.prepare(
    "INSERT OR REPLACE INTO app_keys(slot,client_id,sign_key,version,fetched_at,last_checked_at) VALUES('current',?,?,?,1,1)",
  )
    .bind(dummy.clientId, dummy.signKey, dummy.version)
    .run()
})
async function fixture(
  send: FetcherFn,
  run: (a: AccountTransfers, tick: (ms: number) => void) => Promise<void>,
) {
  const stub = env.ACCOUNT.getByName(crypto.randomUUID())
  await runInDurableObject(stub, async (_, state) => {
    let time = epoch
    const a = new AccountTransfers(state.storage, env, send, () => time)
    await a.recover()
    await run(a, (ms) => {
      time += ms
    })
  })
}
async function login(a: AccountTransfers) {
  expect((await a.binding('a', 'start')).phase).toBe('waiting')
  expect((await a.binding('a', 'manual', 'private-manual')).phase).toBe('connected')
}
test('binding is session-bound and alarms finish it after the tab closes', async () => {
  const fake = script(ok(page), ok({ status: 'waiting' }), ok(approval), ok(grant))
  await fixture(fake.send, async (a, tick) => {
    const start = await a.binding('a', 'start')
    expect(start.pageUrl?.endsWith('#/app')).toBe(true)
    // The approval page needs the code that Quark put in its link.
    expect(new URL(start.pageUrl ?? '').searchParams.get('page_code')).toBe(page.page_code)
    for (const action of ['start', 'status', 'cancel', 'manual'] as const)
      await expect(a.binding('b', action, 'manual')).rejects.toMatchObject({ code: 'forbidden' })
    await a.binding('a', 'status')
    tick(1999)
    await a.alarm()
    expect(fake.calls).toHaveLength(2)
    tick(1)
    await a.alarm()
    const health = await a.status()
    expect(health).toMatchObject({
      generation: 1,
      phase: 'connected',
      expiresAt: epoch + 3600000,
      lastSuccessAt: epoch + 2000,
    })
    expect(health.nextRefreshAt).toBeLessThan(epoch + 3600000)
    expect(await a.storage.getAlarm()).toBe(health.nextRefreshAt)
    const result = JSON.stringify([await a.get(), health, await a.binding('a', 'status')])
    for (const value of [
      page.page_code,
      approval.agent_auth_code,
      grant.access_token,
      grant.refresh_token,
    ])
      expect(result.includes(value)).toBe(false)
    expect(fake.calls.map((c) => c.url.pathname.split('/').at(-1))).toEqual([
      'get_authorize_page_url',
      'get_aac_by_pagecode',
      'get_aac_by_pagecode',
      'agent_auth_code',
    ])
  })
})
test('expiry, retry, manual exchange failure and cancellation clear polling', async () => {
  const fake = script(
    ok(page),
    error(11002),
    ok({ ...page, authorize_page_url: 'https://invalid.example' }),
    ok(page),
  )
  await fixture(fake.send, async (a, tick) => {
    await a.binding('a', 'start')
    tick(60000)
    await a.alarm()
    expect((await a.binding('a', 'status')).phase).toBe('expired')
    expect(await a.binding('a', 'manual', 'code')).toMatchObject({
      phase: 'failed',
      upstreamCode: 11002,
    })
    expect((await a.binding('a', 'start')).phase).toBe('failed')
    await a.binding('a', 'start')
    expect((await a.binding('a', 'cancel')).phase).toBe('idle')
    expect(await a.storage.getAlarm()).toBeNull()
  })
})
test('twenty concurrent rejected requests share one rotation and replay successfully', async () => {
  const fake = script(ok(page), ok(grant))
  let count = 0,
    rejected = 0
  const barrier = gate()
  await fixture(
    async (url, init) => {
      if (url.pathname === rotatePath) {
        count++
        return ok(rotated)()
      }
      if (url.pathname !== read.path) return fake.send(url, init)
      if (new Headers(init.headers).get('authorization')?.endsWith(rotated.access_token))
        return ok({})()
      if (++rejected === 20) barrier.resolve()
      await barrier.promise
      return error(11001)()
    },
    async (a) => {
      await login(a)
      const results = await Promise.all(Array.from({ length: 20 }, () => a.attempt(read)))
      expect(results.every((r) => r.body.status === 0)).toBe(true)
      expect(count).toBe(1)
      expect(rejected).toBe(20)
      await a.alarm()
      expect(count).toBe(1)
      expect((await a.status()).generation).toBe(2)
    },
  )
})
test('a racing header cannot overwrite the rotating pair, standalone headers clear unknown expiry', async () => {
  const fake = script(
    ok(page),
    ok(grant),
    ok(rotated),
    ok({}, { 'x-new-access-token': 'header-only' }),
  )
  await fixture(fake.send, async (a) => {
    await login(a)
    const snap = await a.snapshot(await a.get())
    await Promise.all([a.rotate(snap), a.rotate(snap, 'late-header')])
    expect((await a.snapshot(await a.get())).data.refreshToken === rotated.refresh_token).toBe(true)
    await a.attempt(read)
    expect(await a.status()).toMatchObject({ generation: 3, expiresAt: null, nextRefreshAt: null })
    await a.alarm()
    expect(fake.calls).toHaveLength(4)
  })
})
test('disconnect and account switch during refresh cannot resurrect credentials or replay a job', async () => {
  const fake = script(ok(page), ok(grant), error(11001), ok(page), ok({ ...grant, user_id: 'two' }))
  const sent = gate(),
    release = gate()
  await fixture(
    async (url, init) => {
      if (url.pathname !== rotatePath) return fake.send(url, init)
      sent.resolve()
      await release.promise
      return ok(rotated)()
    },
    async (a) => {
      await login(a)
      const key = await accountKey(env.BETTER_AUTH_SECRET, 'one')
      const operation = a.attempt({ ...read, accountKey: key })
      await sent.promise
      await a.disconnect(false)
      await a.alarm()
      expect(await a.storage.getAlarm()).toBeNull()
      expect((await a.status()).phase).toBe('disconnected')
      await login(a)
      release.resolve()
      await expect(operation).rejects.toMatchObject({ code: 'account_changed' })
      await expect(a.attempt({ ...read, accountKey: key })).rejects.toMatchObject({
        code: 'account_changed',
      })
      expect(fake.calls).toHaveLength(5)
      expect((await a.snapshot(await a.get())).data.userId).toBe('two')
    },
  )
})
test('same account reconnect retains the job binding and the installation device', async () => {
  const fake = script(ok(page), ok(grant), ok(page), ok(grant), ok({}))
  await fixture(fake.send, async (a) => {
    await login(a)
    const id = (await a.get()).device
    const key = await accountKey(
      env.BETTER_AUTH_SECRET,
      (await a.snapshot(await a.get())).data.userId,
    )
    await a.disconnect(false)
    await login(a)
    expect((await a.get()).device).toBe(id)
    expect((await a.attempt({ ...read, accountKey: key })).body.status).toBe(0)
  })
})
test('refresh alarm backs off transient failure and stops after invalid authorization', async () => {
  const fake = script(ok(page), ok(grant), error(429), error(11000))
  await fixture(fake.send, async (a, tick) => {
    await login(a)
    tick(3600000)
    await a.alarm()
    await a.alarm()
    expect(fake.calls).toHaveLength(3)
    expect(await a.status()).toMatchObject({ phase: 'expired', lastError: 'refresh_failed' })
    tick(2100)
    await a.alarm()
    expect(await a.status()).toMatchObject({
      phase: 'reauthorize',
      upstreamCode: 11000,
      nextRefreshAt: null,
    })
    expect(await a.storage.getAlarm()).toBeNull()
  })
})
test('restart with an uncommitted rotation reports uncertainty rather than reusing a grant', async () => {
  const fake = script(ok(page), ok(grant))
  await fixture(fake.send, async (a) => {
    await login(a)
    await a.change((s) => {
      if (s.grant) s.grant.intent = 'rotation'
    })
    await a.recover()
    expect(await a.status()).toMatchObject({
      phase: 'reauthorize',
      lastError: 'rotation_uncertain',
      nextRefreshAt: null,
    })
    await expect(a.attempt(read)).rejects.toMatchObject({ code: 'reconnect' })
  })
})
test('revoke failure preserves credentials and successful retry removes local access', async () => {
  const fake = script(ok(page), ok(grant), error(32013), ok())
  await fixture(fake.send, async (a) => {
    await login(a)
    expect(await a.disconnect(true, 1)).toMatchObject({
      revoked: false,
      removed: false,
      upstreamCode: 32013,
    })
    expect(fake.calls[2].url.pathname).toBe(revokePath)
    expect(fake.calls[2].url.searchParams.get('device_id')).toBe(grant.device_id)
    expect((await a.status()).phase).toBe('connected')
    expect(await a.disconnect(true, 1)).toMatchObject({ revoked: true, removed: true })
    expect((await a.get()).grant).toBeUndefined()
  })
})
test('upload challenges are single use, generation bound, time limited and never replayed', async () => {
  const fake = script(ok(page), ok(grant), error(11001), ok(rotated))
  await fixture(fake.send, async (a, tick) => {
    await login(a)
    const expired = { code: 'upload_challenge_expired' }
    const first = await a.prepareUpload()
    tick(300000)
    await expect(a.uploadPre(first.reservation, {})).rejects.toMatchObject(expired)
    const second = await a.prepareUpload(),
      third = await a.prepareUpload()
    tick(1000)
    expect((await a.uploadPre(second.reservation, {})).body.errno).toBe(11001)
    expect(fake.calls[2].headers.get('x-pan-tm')).toBe(String(epoch + 300000))
    await expect(a.uploadPre(second.reservation, {})).rejects.toMatchObject(expired)
    await expect(a.uploadPre(third.reservation, {})).rejects.toMatchObject(expired)
    expect(fake.calls).toHaveLength(4)
  })
})
test('RPC refuses credential routes and the gateway unwraps typed failures', async () => {
  const gateway = quarkGateway(env)
  await expect(gateway.accountKey()).rejects.toMatchObject({ code: 'not_connected' })
  await expect(gateway.request({ method: 'POST', path: rotatePath })).rejects.toMatchObject({
    code: 'invalid_input',
  })
})

test('ordinary replies cannot echo credentials in diagnostics, data or metadata', async () => {
  const fake = script(ok(page), ok(grant), () =>
    Response.json({
      status: -1,
      errno: 32013,
      error_info: `refused ${grant.access_token}`,
      data: { access_token: 'unused-private-field' },
      metadata: { detail: grant.refresh_token },
    }),
  )
  await fixture(fake.send, async (a) => {
    await login(a)
    const reply = await a.attempt(read)
    expect(reply.body.errno).toBe(32013)
    const serialized = JSON.stringify(reply)
    for (const value of [grant.access_token, grant.refresh_token, 'unused-private-field'])
      expect(serialized.includes(value)).toBe(false)
  })
})
test('a successful upstream rotation with a local save failure stops renewal and reports uncertainty', async () => {
  const fake = script(ok(page), ok(grant), ok(rotated))
  await fixture(fake.send, async (a) => {
    await login(a)
    a.save = async () => {
      throw new Error('persistence failure')
    }
    await a.rotate(await a.snapshot(await a.get()))
    expect(await a.status()).toMatchObject({
      phase: 'reauthorize',
      lastError: 'rotation_uncertain',
      nextRefreshAt: null,
    })
    await a.alarm()
    expect(fake.calls).toHaveLength(3)
  })
})
test('range and conditional headers reach the first host and cross-host redirects drop credentials', async () => {
  const fake = script(ok(page), ok(grant))
  const seen: Headers[] = []
  await fixture(
    async (url, init) => {
      if (url.hostname === 'open-api-drive.quark.cn') return fake.send(url, init)
      seen.push(new Headers(init.headers))
      if (seen.length === 1) return Response.redirect('https://b.quark.cn/file', 302)
      return new Response('abc', {
        status: 206,
        headers: { 'content-range': 'bytes 1-3/4', 'set-cookie': 'private' },
      })
    },
    async (a) => {
      await login(a)
      const res = await a.stream('https://a.quark.cn/file', {
        range: 'bytes=1-3',
        ifRange: '"abc"',
      })
      expect(seen[0].has('Cookie')).toBe(true)
      expect(seen[0].get('If-Range')).toBe('"abc"')
      expect(seen[1].has('Cookie')).toBe(false)
      expect(seen[1].get('Range')).toBe('bytes=1-3')
      expect(seen[1].get('If-Range')).toBe('"abc"')
      expect(seen.map((headers) => headers.get('Accept-Encoding'))).toEqual([
        'identity',
        'identity',
      ])
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe('bytes 1-3/4')
      expect(res.headers.has('set-cookie')).toBe(false)
      expect(await res.text()).toBe('abc')
    },
  )
})
test('manual entry from idle skips page issuance and missing expiry schedules no alarm', async () => {
  const fake = script(ok({ ...grant, access_token_expires_at: undefined }))
  await fixture(fake.send, async (a) => {
    expect((await a.binding('owner', 'manual', 'manual-code')).phase).toBe('connected')
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].url.pathname).toBe('/agent/v1/oauth/agent_auth_code')
    expect([...fake.calls[0].url.searchParams.keys()]).toEqual([
      'req_id',
      'agent_auth_code',
      'client_device_id',
      'device_name',
      'agent_id',
      'work_dir',
    ])
    expect(await a.status()).toMatchObject({ expiresAt: null, nextRefreshAt: null })
    expect(await a.storage.getAlarm()).toBeNull()
  })
})
test('cancellation while exchanging prevents late credentials from being stored', async () => {
  const fake = script(ok(page), ok(grant))
  const exchange = gate(),
    resume = gate()
  await fixture(
    async (url, init) => {
      if (url.pathname.endsWith('/agent_auth_code')) {
        exchange.resolve()
        await resume.promise
      }
      return fake.send(url, init)
    },
    async (a) => {
      await a.binding('owner', 'start')
      const pending = a.binding('owner', 'manual', 'manual-code')
      await exchange.promise
      expect((await a.binding('owner', 'status')).phase).toBe('exchanging')
      await a.binding('owner', 'cancel')
      resume.resolve()
      expect((await pending).phase).toBe('idle')
      expect((await a.status()).phase).toBe('disconnected')
    },
  )
})
test('guidance obtains only a device ID when disconnected and never revokes', async () => {
  const fake = script(ok({ device_id: 'device-only' }))
  await fixture(fake.send, async (a) => {
    expect(new URL(await a.guide()).searchParams.get('revoke_device_id')).toBe('device-only')
    expect(fake.calls).toHaveLength(1)
    const body = JSON.parse(String(fake.calls[0].body))
    expect(Object.hasOwn(body, 'is_cloud_agent')).toBe(false)
    expect(Object.hasOwn(body, 'is_unsure_agent')).toBe(false)
  })
})

async function connectedRpc(
  responses: (() => Response)[],
  run: (q: ReturnType<typeof quarkGateway>, fake: ReturnType<typeof script>) => Promise<void>,
) {
  const fake = script(ok({ ...grant, access_token_expires_at: undefined }), ...responses)
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!(url instanceof URL) || !init) throw new Error('Unexpected transport')
    return fake.send(url, init)
  })
  const stub = env.ACCOUNT.getByName('account')
  try {
    await runInDurableObject(stub, async () => {
      expect(globalThis.fetch === network).toBe(true)
    })
    expect(unwrap(await stub.binding('fixture', 'manual', 'manual-code')).phase).toBe('connected')
    await run(quarkGateway(env), fake)
  } finally {
    network.mockRestore()
    await stub.disconnect(false)
  }
}
test.each(['search', 'create'])(
  'account RPC signs and redacts the agent %s POST',
  async (action) => {
    await connectedRpc(
      [ok({ title: 'safe', access_token: 'internal', nested: { info: grant.refresh_token } })],
      async (q, fake) => {
        const key = await q.accountKey()
        const response =
          action === 'search'
            ? await filesApi(q, key).search('report', 10, 'mix', 1)
            : await shareApi(q, key).create({ fid_list: ['file'] })
        const call = fake.calls[1]
        expect(call.url.pathname).toBe(
          action === 'search' ? '/agent/v1/file/search' : '/agent/v1/share/create',
        )
        expect(call.url.searchParams.get('access_token') === grant.access_token).toBe(true)
        expect(call.url.searchParams.get('device_id')).toBe(grant.device_id)
        expect(call.headers.has('authorization')).toBe(true)
        expect(JSON.parse(String(call.body))).toMatchObject(
          action === 'search' ? { keyword: 'report' } : { fid_list: ['file'] },
        )
        expect(
          JSON.stringify(response.body.data) ===
            JSON.stringify({ title: 'safe', nested: { info: '[redacted]' } }),
        ).toBe(true)
      },
    )
  },
)
test('connected RPC denies credential paths and noncanonical aliases before sending anything', async () => {
  await connectedRpc([], async (q, fake) => {
    const paths = [
      pagePath,
      pollPath,
      exchangePath,
      rotatePath,
      revokePath,
      '/open/v1/oauth/token',
      '/open/v1/oauth/authorize',
    ]
    for (const path of paths) {
      for (const variant of [
        path,
        path.toUpperCase(),
        path.replace('/v1/', '/v1//'),
        path.replace('oauth', 'OAuth'),
        path.replace('a', '%61'),
        `${path}?x=1`,
      ]) {
        for (const method of ['GET', 'POST'] as const)
          await expect(q.request({ method, path: variant })).rejects.toMatchObject({
            code: 'invalid_input',
          })
      }
    }
    for (const path of ['/agent/v1/file/search', '/agent/v1/share/create']) {
      await expect(q.request({ method: 'GET', path })).rejects.toMatchObject({
        code: 'invalid_input',
      })
      for (const variant of [
        path.toUpperCase(),
        path.replace('v1/', 'v1//'),
        path.replace('a', '%61'),
        `${path}?next=${rotatePath}`,
        `${path}/../oauth/token`,
        `${path}/`,
      ]) {
        await expect(q.request({ method: 'POST', path: variant })).rejects.toMatchObject({
          code: 'invalid_input',
        })
      }
    }
    expect(fake.calls).toHaveLength(1)
  })
})
test('known expiry without refresh transitions at the deadline', async () => {
  const fake = script(ok(page), ok({ ...grant, refresh_token: undefined }))
  await fixture(fake.send, async (a, tick) => {
    await login(a)
    tick(3599999)
    expect((await a.status()).phase).toBe('connected')
    tick(1)
    expect(await a.status()).toMatchObject({
      phase: 'expired',
      expiresAt: epoch + 3600000,
      nextRefreshAt: null,
    })
  })
})
test('encoded partial responses are refused without consuming file data', async () => {
  const fake = script(ok(page), ok(grant))
  let cancelled = false
  await fixture(
    async (url, init) => {
      if (url.hostname === 'open-api-drive.quark.cn') return fake.send(url, init)
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true
          },
        }),
        { status: 206, headers: { 'content-encoding': 'gzip' } },
      )
    },
    async (a) => {
      await login(a)
      await expect(
        a.stream('https://a.quark.cn/file', { range: 'bytes=0-1' }),
      ).rejects.toMatchObject({ code: 'upstream' })
      expect(cancelled).toBe(true)
    },
  )
})
test('manual renewal through dashboard RPC rearms and throttles only fresh generations', async () => {
  await connectedRpc([ok(rotated)], async (_, fake) => {
    const stub = env.ACCOUNT.getByName('account')
    const { generation } = await stub.status()
    const updated = unwrap(await stub.renewNow(generation))
    expect(updated.generation).toBe(generation + 1)
    expect(updated.nextRefreshAt).toBeGreaterThan(Date.now())
    expect(unwrap(await stub.renewNow(generation))).toEqual(updated)
    const result = await stub.renewNow(updated.generation)
    expect(result).toMatchObject({
      failure: { code: 'rate_limited', options: { retryAfterMs: expect.any(Number) } },
    })
    expect(fake.calls).toHaveLength(2)
  })
})
test.each(['alarm', 'request'] as const)(
  'manual renewal joins an in-flight %s rotation and waits for the stored result',
  async (source) => {
    const fake = script(ok(page), ok(grant))
    const dispatched = gate(),
      complete = gate()
    let rotations = 0
    await fixture(
      async (url, init) => {
        if (url.pathname === rotatePath) {
          rotations++
          dispatched.resolve()
          await complete.promise
          return ok(rotated)()
        }
        if (url.pathname === read.path) {
          const refreshed = new Headers(init.headers)
            .get('authorization')
            ?.endsWith(rotated.access_token)
          return refreshed ? ok({})() : error(11001)()
        }
        return fake.send(url, init)
      },
      async (a, tick) => {
        await login(a)
        if (source === 'alarm') tick(3600000)
        const first = source === 'alarm' ? a.alarm() : a.attempt(read)
        await dispatched.promise
        let finished = false
        const manual = a.renewNow(1).then((status) => {
          finished = true
          return status
        })
        await a.get()
        await a.get()
        expect(finished).toBe(false)
        complete.resolve()
        await first
        const status = await manual
        expect(status).toMatchObject({ generation: 2, phase: 'connected' })
        expect(status.nextRefreshAt).toBeGreaterThan(a.now())
        expect(await a.storage.getAlarm()).toBe(status.nextRefreshAt)
        expect(rotations).toBe(1)
      },
    )
  },
)
test('manual throttle survives recovery and allows a new renewal exactly one minute later', async () => {
  const fake = script(ok(page), ok(grant), ok(rotated), ok(rotated))
  await fixture(fake.send, async (a, tick) => {
    await login(a)
    await a.renewNow(1)
    const recovered = new AccountTransfers(a.storage, env, fake.send, a.now)
    await recovered.recover()
    tick(59999)
    await expect(recovered.renewNow(2)).rejects.toMatchObject({
      code: 'rate_limited',
      options: { retryAfterMs: 1 },
    })
    tick(1)
    expect((await recovered.renewNow(2)).generation).toBe(3)
    expect(fake.calls).toHaveLength(4)
  })
})
test('manual renewal cannot revive missing or revoked refresh grants', async () => {
  const fake = script(
    ok(page),
    ok({ ...grant, refresh_token: undefined }),
    ok(page),
    ok(grant),
    error(11000),
  )
  await fixture(fake.send, async (a) => {
    await login(a)
    await expect(a.renewNow(1)).rejects.toMatchObject({ code: 'reconnect' })
    await a.disconnect(false)
    await login(a)
    await expect(a.renewNow(3)).rejects.toMatchObject({ code: 'reconnect' })
    await expect(a.renewNow(3)).rejects.toMatchObject({ code: 'reconnect' })
    expect(fake.calls).toHaveLength(5)
  })
})
test('expired grants permit a new binding and a fresh expiry replaces the old one', async () => {
  const fake = script(
    ok(page),
    ok({ ...grant, refresh_token: undefined }),
    ok(page),
    ok({ ...grant, access_token_expires_at: epoch + 7200000 }),
  )
  await fixture(fake.send, async (a, tick) => {
    await login(a)
    tick(3600001)
    await login(a)
    expect(await a.status()).toMatchObject({
      phase: 'connected',
      generation: 2,
      expiresAt: epoch + 7200000,
    })
  })
})
test('ambiguous renewal TTL stays unknown even after both candidate deadlines', async () => {
  const fake = script(ok(page), ok(grant), ok({ ...rotated, expires_in: 3600000 }))
  await fixture(fake.send, async (a, tick) => {
    await login(a)
    await a.renewNow(1)
    tick(3600000001)
    expect(await a.status()).toMatchObject({
      phase: 'connected',
      expiresAt: null,
      nextRefreshAt: null,
    })
  })
})
test('ordinary login validates the nickname and manual login replaces a healthy grant', async () => {
  const fake = script(
    ok(page),
    ok(grant),
    ok({ user_id: 'one', nickname: 'Owner' }),
    ok({ ...grant, user_id: 'two', status: 'install_confirmed' }),
    ok({ skill_vip_url: 'https://pan.quark.cn/#/vip' }),
  )
  await fixture(fake.send, async (a) => {
    await login(a)
    await expect(a.binding('a', 'start')).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('Owner'),
    })
    expect(await a.binding('b', 'manual', 'new-code')).toMatchObject({
      userId: 'two',
      status: 'install_confirmed',
      skill_vip_url: 'https://pan.quark.cn/#/vip',
    })
    expect(await a.status()).toMatchObject({
      generation: 2,
      userId: 'two',
      msg: expect.stringContaining('All files'),
    })
    expect(fake.calls).toHaveLength(5)
  })
})
test.each(['refresh_token', 'device_id'] as const)(
  'unrenewable access missing %s stays usable across cancelled and failed reconnects',
  async (missing) => {
    const fake = script(
      ok(page),
      ok({ ...grant, [missing]: undefined }),
      ok(page),
      ok({}),
      ok(page),
      error(11002),
      ok({}),
      ok(page),
    )
    await fixture(fake.send, async (a, tick) => {
      await login(a)
      const previous = (await a.get()).grant?.cipher
      await expect(a.renewNow(1)).rejects.toMatchObject({ code: 'reconnect' })
      expect((await a.status()).phase).toBe('connected')
      expect((await a.binding('a', 'start')).phase).toBe('waiting')
      await a.binding('a', 'cancel')
      expect((await a.attempt(read)).body.status).toBe(0)
      await a.binding('a', 'start')
      expect((await a.binding('a', 'manual', 'manual-code')).phase).toBe('failed')
      expect((await a.attempt(read)).body.status).toBe(0)
      expect((await a.get()).grant?.cipher === previous).toBe(true)
      tick(3600001)
      await expect(a.attempt(read)).rejects.toMatchObject({ code: 'reconnect' })
      expect((await a.binding('a', 'start')).phase).toBe('waiting')
    })
  },
)
test('upstream refusal with no renewal path persists reconnect even before expiry', async () => {
  const fake = script(ok(page), ok({ ...grant, refresh_token: undefined }), error(11001), ok(page))
  await fixture(fake.send, async (a) => {
    await login(a)
    await expect(a.attempt(read)).rejects.toMatchObject({ code: 'reconnect' })
    await a.recover()
    expect((await a.status()).phase).toBe('reauthorize')
    expect((await a.binding('a', 'start')).phase).toBe('waiting')
  })
})
test.each(['rotation', 'exchange'])(
  'reconnect during backoff preserves the first committed result when %s wins',
  async (winner) => {
    const fake = script(ok(page), ok(grant), error(429), ok(page))
    const rotating = gate(),
      exchanging = gate(),
      finishRotation = gate(),
      finishExchange = gate()
    let recovering = false
    await fixture(
      async (url, init) => {
        if (recovering && url.pathname === rotatePath) {
          rotating.resolve()
          await finishRotation.promise
          return ok(rotated)()
        }
        if (recovering && url.pathname === exchangePath) {
          exchanging.resolve()
          await finishExchange.promise
          return ok({
            ...grant,
            user_id: 'replacement',
            access_token_expires_at: epoch + 7200000,
          })()
        }
        return fake.send(url, init)
      },
      async (a, tick) => {
        await login(a)
        tick(3600001)
        await a.alarm()
        expect(await a.status()).toMatchObject({ phase: 'expired', lastError: 'refresh_failed' })
        expect((await a.binding('a', 'start')).phase).toBe('waiting')
        recovering = true
        const exchange = a.binding('a', 'manual', 'manual-code')
        await exchanging.promise
        tick(2100)
        const rotation = a.alarm()
        await rotating.promise
        if (winner === 'rotation') {
          finishRotation.resolve()
          await rotation
          finishExchange.resolve()
        } else {
          finishExchange.resolve()
          await exchange
          finishRotation.resolve()
        }
        await Promise.all([exchange, rotation])
        const state = await a.get()
        expect(state.generation).toBe(2)
        expect(state.binding?.phase).not.toBe('exchanging')
        expect((await a.snapshot(state)).data.userId).toBe(
          winner === 'rotation' ? 'one' : 'replacement',
        )
        expect(await a.storage.getAlarm()).toBe(state.grant?.nextRefreshAt)
      },
    )
  },
)

test.each(['expired', 'reauthorize', 'connected'] as const)(
  'second confirmation preserves %s token validity',
  async (phase) => {
    const f = script(
      ok(page),
      ok({ ...grant, refresh_token: undefined }),
      ...(phase === 'reauthorize' ? [error(11000)] : []),
      ok(page),
      ok({ status: 'second_confirmed', user_id: grant.user_id }),
    )
    await fixture(f.send, async (a, tick) => {
      await login(a)
      if (phase === 'expired') tick(3600001)
      if (phase === 'reauthorize') await a.attempt(read)
      const before = await a.status()
      expect(before.phase).toBe(phase)
      await a.binding('a', 'start')
      const binding = await a.binding('a', 'manual', 'manual-code')
      if (phase === 'connected') expect(binding.phase).toBe('connected')
      else {
        expect(binding).toMatchObject({ phase: 'failed', error: 'reconnect' })
        expect((await a.status()).generation).toBe(before.generation)
      }
      expect(await a.status()).toMatchObject({ phase, expiresAt: grant.access_token_expires_at })
    })
  },
)
test('second confirmation with a fresh deadline can restore expired access', async () => {
  const deadline = epoch + 7200000
  const f = script(
    ok(page),
    ok({ ...grant, refresh_token: undefined }),
    ok(page),
    ok({ status: 'second_confirmed', user_id: grant.user_id, access_token_expires_at: deadline }),
  )
  await fixture(f.send, async (a, tick) => {
    await login(a)
    tick(3600001)
    await login(a)
    expect(await a.status()).toMatchObject({ phase: 'connected', expiresAt: deadline })
  })
})

test('repeated logout without a grant is a no-op', async () => {
  const f = script()
  await fixture(f.send, async (a) => {
    for (let i = 0; i < 2; i++)
      expect(await a.disconnect(true, 0)).toEqual({ revoked: false, removed: false })
    expect(f.calls).toHaveLength(0)
  })
})
