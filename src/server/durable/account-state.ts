import { AppError } from '../../shared/errors'
import { seal, unseal } from '../crypto'
import type { Env } from '../env'
import { loginResult } from '../quark/account'
import type { Credentials } from '../quark/client'
import type { AccountStatus } from '../quark/gateway'

export type BindingPhase =
  'idle' | 'requesting' | 'waiting' | 'exchanging' | 'connected' | 'expired' | 'failed'
export interface Binding {
  id: string
  owner: string
  phase: BindingPhase
  startedAt: number
  updatedAt: number
  expiresAt?: number
  pollAt?: number
  page?: string
  error?: string
  upstreamCode?: number
  skill_vip_url?: string
  approval?: string
}
export type Grant = Credentials & { refreshExpiresAt?: number | null }
export interface State {
  generation: number
  device: string
  manualRenewedAt?: number
  binding?: Binding
  grant?: {
    epoch: string
    cipher: string
    expiresAt: number | null
    lastSuccessAt: number
    nextRefreshAt: number | null
    lastError?: string
    upstreamCode?: number
    reauthorize?: boolean
    renewalUnavailable?: boolean
    attempts?: number
    intent?: 'rotation' | 'revocation'
  }
}
// A working access grant can still be replaced when it has no renewal path.
// Expiry alone does not disable background attempts to obtain a new grant.
export function grantHealth(grant: State['grant'], now: number) {
  const phase = !grant
    ? 'disconnected'
    : grant.reauthorize
      ? 'reauthorize'
      : grant.expiresAt != null && grant.expiresAt <= now
        ? 'expired'
        : 'connected'
  return {
    phase,
    canBind:
      grant?.intent !== 'revocation' && (phase !== 'connected' || !!grant?.renewalUnavailable),
    canRenew: !!grant && !grant.reauthorize && !grant.renewalUnavailable,
  } as const
}
export interface Snapshot {
  generation: number
  epoch: string
  data: Grant
}

export async function accountKey(secret: string, userId: string) {
  const bytes = new TextEncoder()
  const root = await crypto.subtle.importKey('raw', bytes.encode(secret), 'HKDF', false, [
    'deriveKey',
  ])
  const key = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: bytes.encode('quark-drive'),
      info: bytes.encode('account-key/v1'),
    },
    root,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, bytes.encode(userId))
  return btoa(String.fromCharCode(...new Uint8Array(mac)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}
export function finish(
  b: Binding,
  phase: BindingPhase,
  now: number,
  error?: string,
  upstreamCode?: number,
) {
  Object.assign(b, { phase, updatedAt: now, error, upstreamCode })
  delete b.page
  delete b.pollAt
}

export class AccountState {
  constructor(
    readonly storage: DurableObjectStorage,
    readonly env: Env,
    readonly now = Date.now,
  ) {}
  async get() {
    const state = await this.storage.get<State>('account')
    if (!state) throw new AppError('internal')
    if (!state.generation && !state.grant) {
      const old = await this.storage.get<{
        generation: number
        cipher: string
        lastSuccessAt: number
      }>('credentials')
      if (old) {
        const data: Grant = JSON.parse(
          await unseal(
            this.env.BETTER_AUTH_SECRET,
            'quark-credentials',
            String(old.generation),
            old.cipher,
          ),
        )
        return this.change((s) => {
          if (!s.generation && !s.grant) {
            s.generation = old.generation
            s.grant = {
              epoch: crypto.randomUUID(),
              cipher: old.cipher,
              lastSuccessAt: old.lastSuccessAt,
              expiresAt: data.expiresAt,
              renewalUnavailable: !data.refreshToken || !data.deviceId,
              nextRefreshAt: null,
            }
          }
          return s
        })
      }
    }
    return state
  }
  async change<T>(fn: (state: State) => T) {
    return this.storage.transaction(async (tx) => {
      const state = (await tx.get<State>('account')) ?? {
        generation: 0,
        device: (await tx.get<string>('clientDeviceId')) ?? crypto.randomUUID(),
      }
      const result = fn(state)
      if (state.generation) await tx.delete(['credentials', 'generation', 'clientDeviceId'])
      await tx.put('account', state)
      const next = Math.min(
        state.binding?.pollAt ?? Infinity,
        state.grant?.intent ? Infinity : (state.grant?.nextRefreshAt ?? Infinity),
      )
      if (Number.isFinite(next)) await tx.setAlarm(next)
      else await tx.deleteAlarm()
      return result
    })
  }
  async recover() {
    await this.change(({ grant, binding }) => {
      if (grant?.intent) {
        grant.lastError = `${grant.intent}_uncertain`
        grant.reauthorize = true
        grant.nextRefreshAt = null
        delete grant.intent
      }
      if (binding && ['requesting', 'exchanging'].includes(binding.phase))
        finish(
          binding,
          'failed',
          this.now(),
          binding.phase === 'exchanging' ? 'exchange_uncertain' : 'interrupted',
        )
    })
  }
  async status(): Promise<AccountStatus & Partial<ReturnType<typeof loginResult>>> {
    const state = await this.get()
    const { generation, grant, binding } = state
    const connected =
      grantHealth(grant, this.now()).phase === 'connected' && binding?.phase === 'connected'
    const completion =
      connected && binding.approval
        ? loginResult(
            (await this.snapshot(state)).data.userId,
            binding.approval,
            binding.skill_vip_url,
          )
        : undefined
    return {
      ...completion,
      generation,
      phase: grantHealth(grant, this.now()).phase,
      lastError: grant?.lastError ?? null,
      upstreamCode: grant?.upstreamCode ?? null,
      expiresAt: grant?.expiresAt ?? null,
      lastSuccessAt: grant?.lastSuccessAt ?? null,
      nextRefreshAt: grant?.nextRefreshAt ?? null,
    }
  }
  async snapshot(state: State, key?: string, allowRevoked = false): Promise<Snapshot> {
    const { grant, generation } = state
    if (!grant) throw new AppError(key !== undefined ? 'account_changed' : 'not_connected')
    if (!allowRevoked) {
      if (grantHealth(grant, this.now()).phase !== 'connected') throw new AppError('reconnect')
      if (grant.intent === 'revocation') throw new AppError('conflict')
    }
    const secret = this.env.BETTER_AUTH_SECRET
    const data: Grant = JSON.parse(
      await unseal(secret, 'quark-credentials', String(generation), grant.cipher),
    )
    if (key !== undefined && (await accountKey(secret, data.userId)) !== key)
      throw new AppError('account_changed')
    return { generation, epoch: grant.epoch, data }
  }
  async guard(snapshot: Snapshot, exact = false) {
    const state = await this.get()
    if (snapshot.epoch !== state.grant?.epoch) throw new AppError('account_changed')
    if (exact && state.generation !== snapshot.generation)
      throw new AppError('upload_challenge_expired', undefined, { retryable: true })
  }
  async save(data: Grant, expected: number, epoch: string, bindingId?: string, approval?: string) {
    const generation = expected + 1
    const cipher = await seal(
      this.env.BETTER_AUTH_SECRET,
      'quark-credentials',
      String(generation),
      JSON.stringify(data),
    )
    await this.change((state) => {
      if (state.generation !== expected) return
      const now = this.now()
      if (bindingId) {
        if (state.binding?.id !== bindingId || state.binding.phase !== 'exchanging') return
        // A second confirmation reuses the stored token. Check its validity
        // at commit time, including refusals while the exchange was in flight.
        if (
          approval === 'second_confirmed' &&
          (state.grant?.reauthorize || (data.expiresAt !== null && data.expiresAt <= now))
        )
          throw new AppError('reconnect')
        finish(state.binding, 'connected', now)
        state.binding.approval = approval
      } else {
        if (state.grant?.epoch !== epoch || state.grant.reauthorize) return
        // Renewal won the generation race. Retire any page or exchange for
        // the old grant, including its poll alarm and encrypted page code.
        if (state.binding?.phase !== 'connected') delete state.binding
      }
      const { expiresAt } = data
      const nextRefreshAt =
        expiresAt && data.refreshToken && data.deviceId
          ? Math.floor(now + Math.max(0, expiresAt - now) * (0.8 + Math.random() * 0.1))
          : null
      state.generation = generation
      state.grant = {
        epoch,
        cipher,
        expiresAt,
        lastSuccessAt: now,
        nextRefreshAt,
        renewalUnavailable: !data.refreshToken || !data.deviceId,
      }
    })
  }
}
