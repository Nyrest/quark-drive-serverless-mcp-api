import { DurableObject } from 'cloudflare:workers'
import { AppError, asAppError } from '../../shared/errors'
import type { Env } from '../env'
import type {
  AccountOptions,
  QuarkGateway,
  QuarkReply,
  RequestSpec,
  StreamOptions,
} from '../quark/gateway'
import { type Rpc, unwrap } from '../quark/gateway'
import type { BindingAction } from './account-binding'
import { accountKey } from './account-state'
import { guestKey, guestRead } from '../quark/share'
import { AccountTransfers } from './account-transfer'

async function rpc<T>(fn: () => Promise<T>): Promise<Rpc<T>> {
  try {
    return { value: await fn() }
  } catch (error) {
    const { code, message, options } = asAppError(error)
    return { failure: { code, message, options } }
  }
}
export class AccountObject extends DurableObject<Env> {
  #engine: AccountTransfers
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#engine = new AccountTransfers(ctx.storage, env)
    ctx.blockConcurrencyWhile(() => this.#engine.recover())
  }
  async status() {
    return this.#engine.status()
  }
  async renewNow(expectedGeneration: number) {
    return rpc(() => this.#engine.renewNow(expectedGeneration))
  }
  async clientDeviceId() {
    return (await this.#engine.get()).device
  }
  async accountKey() {
    return rpc(async () => {
      const snap = await this.#engine.snapshot(await this.#engine.get())
      const key = await accountKey(this.env.BETTER_AUTH_SECRET, snap.data.userId)
      await this.#engine.guard(snap)
      return key
    })
  }
  // For binding a revocation confirmation only. This cannot authorize requests.
  async decommissionIdentity() {
    return rpc(async () => {
      const state = await this.#engine.get()
      if (!state.grant) return undefined
      const snap = await this.#engine.snapshot(state, undefined, true)
      const key = await accountKey(this.env.BETTER_AUTH_SECRET, snap.data.userId)
      if ((await this.#engine.get()).generation !== snap.generation) throw new AppError('conflict')
      return { key, generation: snap.generation }
    })
  }
  async request(spec: RequestSpec) {
    return rpc(async () =>
      spec.accountKey === guestKey
        ? guestRead(spec, await this.clientDeviceId())
        : this.#engine.attempt(spec),
    )
  }
  async prepareUpload(options?: AccountOptions) {
    return rpc(() => this.#engine.prepareUpload(options))
  }
  async uploadPre(id: string, body: Record<string, unknown>, options?: AccountOptions) {
    return rpc(() => this.#engine.uploadPre(id, body, options))
  }
  async downloadHeaders(options?: AccountOptions) {
    return rpc(() => this.#engine.downloadHeaders(options?.accountKey))
  }
  async stream(url: string, options?: Omit<StreamOptions, 'signal'>, abort?: Request) {
    return rpc(() => this.#engine.stream(url, { ...options, signal: abort?.signal }))
  }
  async binding(sessionId: string, action: BindingAction, code?: string) {
    return rpc(() => this.#engine.binding(sessionId, action, code))
  }
  async guide() {
    return rpc(() => this.#engine.guide())
  }
  async disconnect(revoke: boolean, generation?: number) {
    return rpc(() => this.#engine.disconnect(revoke, generation))
  }
  async alarm() {
    await this.#engine.alarm()
  }
}
export function quarkGateway(env: Env): QuarkGateway {
  const stub = env.ACCOUNT.getByName('account')
  return {
    status: () => stub.status(),
    async request<T>(spec: RequestSpec) {
      return unwrap(await stub.request(spec)) as QuarkReply<T>
    },
    async accountKey() {
      return unwrap(await stub.accountKey())
    },
    async prepareUpload(options) {
      return unwrap(await stub.prepareUpload(options))
    },
    async uploadPre(id, body, options) {
      return unwrap(await stub.uploadPre(id, body, options))
    },
    async downloadHeaders(options) {
      return unwrap(await stub.downloadHeaders(options))
    },
    async stream(url, { signal, ...options } = {}) {
      signal?.throwIfAborted()
      const abort = signal ? new Request('https://account.invalid/', { signal }) : undefined
      return unwrap(await stub.stream(url, options, abort))
    },
  }
}
