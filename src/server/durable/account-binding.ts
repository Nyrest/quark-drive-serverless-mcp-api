import { AppError, asAppError } from '../../shared/errors'
import { seal, sha256, unseal } from '../crypto'
import {
  authorizePage,
  exchangeCredentials,
  exchangePath,
  field,
  identity,
  pageRequest,
  pollPath,
} from '../quark/auth'
import { vipUrl, loginResult, checkLogin } from '../quark/account'
import { requireData } from '../quark/envelope'
import { AccountEngine } from './account-engine'
import { type Binding, type BindingPhase, finish, grantHealth } from './account-state'

export type BindingAction = 'start' | 'status' | 'cancel' | 'manual'
export interface BindingView extends Partial<ReturnType<typeof loginResult>> {
  phase: BindingPhase
  startedAt: number | null
  updatedAt: number | null
  expiresAt: number | null
  pageUrl?: string
  error?: string
  upstreamCode?: number
  approval?: string
}

export class AccountBinding extends AccountEngine {
  private polling?: string
  private async view(owner: string): Promise<BindingView> {
    const state = await this.get()
    const { binding: b } = state
    if (!b) return { phase: 'idle', startedAt: null, updatedAt: null, expiresAt: null }
    if (b.owner !== owner) throw new AppError('forbidden')
    const pageUrl = b.phase === 'waiting' && b.page ? (await this.page(b)).url : undefined
    return {
      ...(b.phase === 'connected' && b.approval && state.grant
        ? loginResult(
            (await this.snapshot(state, undefined, true)).data.userId,
            b.approval,
            b.skill_vip_url,
          )
        : {}),
      phase: b.phase,
      startedAt: b.startedAt,
      updatedAt: b.updatedAt,
      expiresAt: b.expiresAt ?? null,
      pageUrl,
      error: b.error,
      upstreamCode: b.upstreamCode,
      approval: b.approval,
    }
  }
  private async page(b: Binding): Promise<{ url: string; code: string }> {
    return JSON.parse(await unseal(this.env.BETTER_AUTH_SECRET, 'quark-page', b.id, b.page ?? ''))
  }
  private async fail(id: string, err: unknown, phase: BindingPhase) {
    const e = asAppError(err)
    await this.change(({ binding: b }) => {
      if (b?.id === id && b.phase === phase)
        finish(
          b,
          'failed',
          this.now(),
          e.code === 'internal' ? 'upstream' : e.code,
          e.options.upstream?.code,
        )
    })
  }
  async binding(sessionId: string, action: BindingAction, code?: string) {
    if (!sessionId) throw new AppError('unauthorized')
    const owner = await sha256(sessionId)
    if (action === 'start') {
      const before = await this.get()
      let checked: string | undefined
      if (before.grant && !grantHealth(before.grant, this.now()).canBind) {
        const reply = await this.attempt({ method: 'GET', path: '/open/v1/user/info' })
        if (reply.body.status === 0)
          checkLogin(reply.body.data as Record<string, unknown> | undefined)
        checked = before.grant.epoch
      }
      const state = await this.change((s) => {
        if (
          s.grant?.intent === 'revocation' ||
          (!grantHealth(s.grant, this.now()).canBind && checked !== s.grant?.epoch)
        )
          throw new AppError('conflict')
        const b = s.binding
        if (
          b &&
          ['waiting', 'requesting', 'exchanging'].includes(b.phase) &&
          (b.phase !== 'waiting' || !b.expiresAt || b.expiresAt > this.now())
        ) {
          if (b.owner !== owner) throw new AppError('forbidden')
          return
        }
        const now = this.now()
        s.binding = {
          owner,
          id: crypto.randomUUID(),
          phase: 'requesting',
          startedAt: now,
          updatedAt: now,
        }
        return s
      })
      if (state?.binding) {
        const { id } = state.binding
        try {
          const key = await this.keys.resolve()
          const user = state.grant
            ? (await this.snapshot(state, undefined, true)).data.userId
            : undefined
          const reply = await this.authRequest(pageRequest(state.device, key.clientId, user), state)
          const page = await authorizePage(requireData(reply), state.device, key.clientId)
          const cipher = await seal(
            this.env.BETTER_AUTH_SECRET,
            'quark-page',
            id,
            JSON.stringify(page),
          )
          await this.change(({ binding: b }) => {
            if (b?.id !== id || b.phase !== 'requesting') return
            const now = this.now()
            Object.assign(b, {
              page: cipher,
              phase: 'waiting',
              updatedAt: now,
              expiresAt: now + 60000,
              pollAt: now,
            })
          })
        } catch (e) {
          await this.fail(id, e, 'requesting')
        }
      }
    } else {
      const b = (await this.get()).binding
      if (b && b.owner !== owner && !(action === 'manual' && b.phase === 'connected'))
        throw new AppError('forbidden')
      if (action === 'cancel') {
        await this.change((s) => {
          if (s.binding?.id === b?.id) delete s.binding
        })
      } else if (action === 'manual') {
        if (!field(code)) throw new AppError('invalid_input')
        // Manual exchange can also start from idle without requesting a new page.
        const id = await this.change((s) => {
          if (
            s.binding?.id !== b?.id ||
            s.grant?.intent === 'revocation' ||
            s.binding?.phase === 'exchanging'
          )
            throw new AppError('conflict')
          const now = this.now()
          s.binding = {
            id: crypto.randomUUID(),
            owner,
            phase: 'requesting',
            startedAt: now,
            updatedAt: now,
          }
          return s.binding.id
        })
        await this.exchange(id, String(code), true)
      } else if (b) await this.poll(b.id)
    }
    return this.view(owner)
  }
  private async exchange(id: string, code: string, manual = false) {
    const state = await this.change((s) => {
      const b = s.binding
      if (
        b?.id !== id ||
        !(
          b.phase === 'waiting' ||
          (manual && ['requesting', 'expired', 'failed'].includes(b.phase))
        )
      ) {
        if (manual) throw new AppError('conflict')
        return
      }
      finish(b, 'exchanging', this.now())
      return s
    })
    if (!state) return
    try {
      const query = {
        agent_auth_code: code,
        client_device_id: state.device,
        device_name: identity.device_name,
        agent_id: identity.agent_id,
        work_dir: identity.work_dir,
      }
      const now = this.now()
      const data = requireData(
        await this.authRequest(
          { method: 'GET', path: exchangePath, query, transportRetry: false },
          state,
        ),
      )
      if (data.status === 'expired') {
        await this.change(({ binding: b }) => {
          if (b?.id === id) finish(b, 'expired', this.now())
        })
        return
      }
      const old = state.grant ? (await this.snapshot(state, undefined, true)).data : undefined
      const grant = exchangeCredentials(data, old, now)
      const approval = ['confirmed', 'second_confirmed', 'install_confirmed'].find(
        (x) => x === data.status,
      )
      const epoch = crypto.randomUUID()
      await this.save(grant, state.generation, epoch, id, approval)
      if (approval && (await this.get()).grant?.epoch === epoch) {
        // Optional membership lookup must never undo a successful exchange.
        const reply = await this.attempt({ method: 'GET', path: '/open/v1/user/info' }).catch(
          () => undefined,
        )
        if (reply?.body.status === 0) {
          const url = vipUrl(
            (reply.body.data as Record<string, unknown> | undefined)?.skill_vip_url,
          )
          if (url)
            await this.change((s) => {
              if (s.binding?.id === id && s.grant?.epoch === epoch) s.binding.skill_vip_url = url
            })
        }
      }
    } catch (e) {
      await this.fail(id, e, 'exchanging')
    }
  }
  async poll(id: string) {
    if (this.polling === id) return
    this.polling = id
    try {
      const state = await this.get()
      const b = state.binding
      if (b?.id !== id || b.phase !== 'waiting' || !b.expiresAt || this.now() < (b.pollAt ?? 0))
        return
      if (this.now() >= b.expiresAt) {
        await this.change(({ binding: x }) => {
          if (x?.id === id && x.phase === 'waiting') finish(x, 'expired', this.now())
        })
        return
      }
      const page = await this.page(b)
      const { body } = await this.authRequest(
        { method: 'GET', path: pollPath, query: { page_code: page.code } },
        state,
      )
      const code = field(body.data?.agent_auth_code)
      if (body.status === 0 && body.data?.status === 'success' && code)
        return await this.exchange(id, code)
      await this.change(({ binding: x }) => {
        if (x?.id === id && x.phase === 'waiting')
          x.pollAt = Math.min(this.now() + 2000, x.expiresAt ?? Infinity)
      })
    } catch (e) {
      await this.fail(id, e, 'waiting')
    } finally {
      if (this.polling === id) this.polling = undefined
    }
  }
  async alarm() {
    const state = await this.get()
    if (state.binding?.pollAt !== undefined && state.binding.pollAt <= this.now())
      await this.poll(state.binding.id)
    if (state.grant?.nextRefreshAt != null && state.grant.nextRefreshAt <= this.now())
      await this.rotate(await this.snapshot(state, undefined, true))
  }
}
