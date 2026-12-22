import { AppError } from '../../shared/errors'
import type { Env } from '../env'
import { AppKeys } from '../quark/app-keys'
import { expiry, field, identity, pageRequest, rotatePath, unbindUrl } from '../quark/auth'
import { bundled } from '../quark/bundled.server'
import { publicOperation, request, revokePath } from '../quark/client'
import { requireData, safeMessage } from '../quark/envelope'
import type { QuarkReply, RequestSpec } from '../quark/gateway'
import type { FetcherFn } from '../quark/hosts'
import { AccountState, grantHealth, type Snapshot, type State } from './account-state'

function revokeState(state: State, error: string, code?: number) {
  if (!state.grant) return
  Object.assign(state.grant, {
    lastError: error,
    upstreamCode: code,
    reauthorize: true,
    nextRefreshAt: null,
    intent: undefined,
  })
}
function remove(state: State) {
  delete state.grant
  delete state.binding
  state.generation++
}
export interface Removal {
  revoked: boolean
  removed: boolean
  upstreamCode?: number
  error?: string
  message?: string
  recovery?: string
}

export class AccountEngine extends AccountState {
  keys: AppKeys
  constructor(
    storage: DurableObjectStorage,
    env: Env,
    readonly send: FetcherFn = (url, init) => fetch(url, init),
    now = Date.now,
  ) {
    super(storage, env, now)
    this.keys = new AppKeys(env.DB, send)
  }
  // Paths that themselves issue credentials cannot recurse through refresh or expose their replies via RPC.
  async authRequest(spec: RequestSpec, state: State) {
    const old = state.grant ? await this.snapshot(state, undefined, true) : undefined
    return request(
      spec,
      { current: async () => old?.data ?? null, rotate: async () => {}, update: async () => {} },
      this.keys,
      async (url, init) => {
        const current = await this.get()
        if (
          current.generation !== state.generation ||
          (spec.path !== rotatePath && current.binding?.id !== state.binding?.id)
        )
          throw new AppError('conflict')
        return this.send(url, init)
      },
    ) as Promise<QuarkReply<Record<string, unknown>>>
  }
  private active?: { generation: number; promise: Promise<void> }
  async renewNow(expectedGeneration: number) {
    const state = await this.get()
    if (state.generation !== expectedGeneration) return this.status()
    const running = this.active
    if (running?.generation === expectedGeneration) await running.promise
    else {
      if (!grantHealth(state.grant, this.now()).canRenew) throw new AppError('reconnect')
      if (state.grant?.intent === 'revocation') throw new AppError('conflict')
      const snap = await this.snapshot(state, undefined, true)
      await this.rotate(snap, undefined, true)
    }
    const result = await this.status()
    if (result.phase === 'reauthorize' || result.lastError === 'refresh_unavailable')
      throw new AppError('reconnect')
    return result
  }
  rotate(snap: Snapshot, header?: string, manual = false) {
    if (this.active?.generation === snap.generation) return this.active.promise
    const promise = this.renew(snap, header, manual).finally(() => {
      if (this.active?.promise === promise) this.active = undefined
    })
    this.active = { generation: snap.generation, promise }
    return promise
  }
  private async renew(snap: Snapshot, header: string | undefined, manual: boolean) {
    const { data, generation, epoch } = snap
    const state = await this.change((s) => {
      const g = s.grant
      if (s.generation !== generation || !g || g.reauthorize || g.intent) return
      const now = this.now()
      if (manual) {
        if (s.manualRenewedAt != null && s.manualRenewedAt + 60000 > now) {
          throw new AppError('rate_limited', undefined, {
            retryable: true,
            retryAfterMs: s.manualRenewedAt + 60000 - now,
          })
        }
        s.manualRenewedAt = now
      } else if (!header && g.attempts && g.nextRefreshAt && g.nextRefreshAt > now) return
      if (!header && (!data.refreshToken || !data.deviceId)) {
        if (manual) {
          g.renewalUnavailable = true
          g.lastError = 'refresh_unavailable'
        } else revokeState(s, 'refresh_unavailable')
        return
      }
      g.intent = 'rotation'
      g.nextRefreshAt = null
      return s
    })
    if (!state) return
    let code: number | undefined
    let issued = !!header
    try {
      if (header)
        return await this.save({ ...data, accessToken: header, expiresAt: null }, generation, epoch)
      const now = this.now()
      const reply = await this.authRequest(
        {
          path: rotatePath,
          method: 'POST',
          body: { refresh_token: data.refreshToken, device_id: data.deviceId },
        },
        state,
      )
      const body = reply.body
      code = typeof body.errno === 'number' ? body.errno : reply.httpStatus
      const accessToken = field(body.data?.access_token)
      const refreshToken = field(body.data?.refresh_token)
      issued = body.status === 0
      if (!issued || !accessToken || !refreshToken) throw new AppError('upstream')
      await this.save(
        {
          ...data,
          accessToken,
          refreshToken,
          expiresAt: expiry(body.data?.expires_in, now, true),
          refreshExpiresAt: null,
        },
        generation,
        epoch,
      )
    } catch {
      await this.change((s) => {
        const g = s.grant
        if (s.generation !== generation || g?.intent !== 'rotation') return
        if (issued || code === 11000)
          return revokeState(s, issued ? 'rotation_uncertain' : 'reconnect', code)
        delete g.intent
        g.lastError = 'refresh_failed'
        g.upstreamCode = code
        g.attempts = (g.attempts ?? 0) + 1
        const delay = Math.min(300000, 2000 * 2 ** Math.min(8, g.attempts - 1))
        g.nextRefreshAt = this.now() + Math.floor(delay * (0.75 + Math.random() * 0.25))
      })
    }
  }
  async attempt(spec: RequestSpec, prepared?: { headers: Headers; generation: number }) {
    if (!publicOperation(spec)) throw new AppError('invalid_input')
    let snap: Snapshot | undefined
    let pendingWrite = false
    let transportLost = false
    try {
      const reply = await request(
        spec,
        {
          refused: () => {
            pendingWrite = false
          },
          current: async () => {
            const next = await this.snapshot(await this.get(), spec.accountKey)
            if (snap && snap.epoch !== next.epoch) throw new AppError('account_changed')
            if (prepared && prepared.generation !== next.generation)
              throw new AppError('upload_challenge_expired', undefined, { retryable: true })
            snap = next
            return snap.data
          },
          update: async (_, token) => {
            if (snap) await this.rotate(snap, token)
          },
          rotate: async () => {
            if (snap) await this.rotate(snap)
          },
        },
        this.keys,
        async (url, init) => {
          if (!snap) throw new AppError('disconnected')
          await this.guard(snap, !!prepared)
          // From this point a lost reply cannot establish that the write failed.
          pendingWrite = !(spec.transportRetry ?? spec.method === 'GET')
          try {
            return await this.send(url, init)
          } catch (error) {
            transportLost = !(error instanceof AppError)
            throw error
          }
        },
        undefined,
        prepared?.headers,
      )
      if (snap) {
        await this.guard(snap)
        if (!reply.accepted && reply.body.errno === 11000)
          await this.change((s) => {
            if (s.generation === snap?.generation) revokeState(s, 'reconnect', 11000)
          })
      }
      return reply
    } catch (error) {
      if (
        pendingWrite &&
        spec.path === '/open/v1/file/rename/batch' &&
        (transportLost || ['TimeoutError', 'AbortError'].includes((error as Error)?.name))
      )
        throw new AppError('upstream', 'Rename submission interrupted.')
      if (pendingWrite) throw new AppError('outcome_unknown')
      throw error
    }
  }
  async guide() {
    const state = await this.get()
    let id = state.grant ? (await this.snapshot(state, undefined, true)).data.deviceId : undefined
    if (!id) {
      const key = await this.keys.resolve()
      const user = state.grant
        ? (await this.snapshot(state, undefined, true)).data.userId
        : undefined
      id = field(
        requireData(
          await this.authRequest(pageRequest(state.device, key.clientId, user, true), state),
        ).device_id,
      )
    }
    if (!id)
      throw new AppError('upstream', undefined, {
        upstream: { code: -110, message: 'Missing device ID.' },
      })
    return unbindUrl(id)
  }
  async disconnect(revoke: boolean, expected?: number): Promise<Removal> {
    if (!revoke) {
      await this.change((s) => {
        if (expected !== undefined && s.generation !== expected) throw new AppError('conflict')
        remove(s)
      })
      return { revoked: false, removed: true }
    }
    if (this.active) await this.active.promise
    const state = await this.change((s) => {
      if (!s.grant) return
      if (s.grant.intent || (expected !== undefined && s.generation !== expected))
        throw new AppError('conflict')
      s.grant.intent = 'revocation'
      delete s.binding
      return s
    })
    if (!state) return { revoked: false, removed: false }
    let revoked = false
    let upstreamCode: number | undefined
    let message: string | undefined
    try {
      const { data } = await this.snapshot(state, undefined, true)
      const r = await this.authRequest(
        {
          method: 'POST',
          path: revokePath,
          queryMode: 'account',
          query: { device_id: data.deviceId || bundled.deviceId },
          body: {},
        },
        state,
      )
      revoked = r.body.status === 0
      if (!revoked) {
        upstreamCode = typeof r.body.errno === 'number' ? r.body.errno : r.httpStatus
        message = safeMessage(r.body, [
          data.accessToken,
          data.refreshToken ?? '',
          data.clientToken ?? '',
        ])
        if (message === 'Quark rejected the request.')
          message = 'Quark declined to revoke this device.'
      }
    } catch {
      /* The outcome is unknown. Preserve local access for reconciliation. */
    }
    try {
      return await this.change((s) => {
        if (s.generation !== state.generation || !s.grant)
          return { revoked, removed: !s.grant, upstreamCode }
        if (revoked) remove(s)
        else {
          delete s.grant.intent
          s.grant.lastError =
            upstreamCode === undefined ? 'revocation_uncertain' : 'revocation_failed'
          s.grant.upstreamCode = upstreamCode
        }
        return {
          revoked,
          removed: revoked,
          upstreamCode,
          error: s.grant?.lastError,
          ...(!revoked && {
            message: message ?? 'Could not confirm revocation.',
            recovery: 'Check this device in Quark Drive authorization management.',
          }),
        }
      })
    } catch {
      return { revoked, removed: false, upstreamCode, error: 'cleanup_uncertain' }
    }
  }
  async downloadHeaders(key?: string) {
    const snap = await this.snapshot(await this.get(), key)
    const { accessToken, clientToken } = snap.data
    const app = await this.keys.resolve()
    await this.guard(snap)
    if ((await this.get()).generation !== snap.generation)
      throw new AppError('conflict', undefined, { retryable: true })
    return {
      generation: snap.generation,
      headers: {
        'X-Agent-ID': identity.agent_id,
        Cookie: `x_pan_client_id=${app.clientId};x_pan_access_token=${accessToken}${clientToken ? `;x_pan_client_token=${clientToken}` : ''}`,
      },
    }
  }
}
