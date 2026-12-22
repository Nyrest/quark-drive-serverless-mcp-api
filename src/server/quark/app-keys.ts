import { AppError } from '../../shared/errors'
import { bundled } from './bundled.server'
import { bounded, restrictedFetch, type FetcherFn } from './hosts'
import { compressedLimit, extractPackage } from './package'
export interface AppKey {
  signKey: string
  clientId: string
  version: string
}
type Stored = AppKey & { slot: 'current' | 'previous'; rejected: number }
export type SignatureRejected = (code: number) => boolean
export const signatureRejected: SignatureRejected = () => false
const onSql = "COALESCE((SELECT value FROM settings WHERE key='app_updates'),'on')='on'"
const setting = 'INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)'
export class AppKeys {
  constructor(
    private db: D1Database,
    private send: FetcherFn = fetch,
  ) {}
  async enabled() {
    return !!(await this.db.prepare(`SELECT 1 WHERE ${onSql}`).first())
  }
  async toggle(on: boolean) {
    await this.db
      .prepare(setting)
      .bind('app_updates', on ? 'on' : 'off')
      .run()
    if (on) await this.check()
  }
  async resolve(): Promise<AppKey & { slot?: Stored['slot'] }> {
    return (
      (await this.db
        .prepare(
          'SELECT slot,client_id AS clientId,sign_key AS signKey,version FROM app_keys WHERE rejected=0 AND ' +
            onSql +
            ' ORDER BY slot LIMIT 1',
        )
        .first<Stored>()) ?? bundled
    )
  }
  async diagnostics() {
    const key = await this.resolve()
    const rows = await this.db
      .prepare(
        "SELECT key,value FROM settings WHERE key IN ('app_checked','app_error','auth_code','app_rejection')",
      )
      .all<{ key: string; value: string }>()
    const s = Object.fromEntries(rows.results.map((r) => [r.key, r.value]))
    return {
      enabled: await this.enabled(),
      source: key.slot ? 'updated' : 'bundled',
      version: key.version,
      lastCheckedAt: Number(s.app_checked) || null,
      lastError: s.app_rejection || s.app_error || null,
      authCode: Number(s.auth_code) || null,
    }
  }
  async recordAuth(code: number) {
    if (Number.isSafeInteger(code))
      await this.db.prepare(setting).bind('auth_code', String(code)).run()
  }
  async reject(key: AppKey & { slot?: Stored['slot'] }) {
    await this.db.prepare(setting).bind('app_rejection', 'signature_rejected').run()
    if (!key.slot) throw new AppError('signature_rejected')
    await this.db
      .prepare('UPDATE app_keys SET rejected=1,last_error=? WHERE slot=? AND version=?')
      .bind('signature_rejected', key.slot, key.version)
      .run()
  }
  async check() {
    if (!(await this.enabled())) return
    const now = Date.now()
    const record = (error: string) =>
      this.db.batch([
        this.db.prepare(setting).bind('app_checked', String(now)),
        this.db.prepare(setting).bind('app_error', error),
        this.db
          .prepare("UPDATE app_keys SET last_checked_at=?,last_error=? WHERE slot='current'")
          .bind(now, error || null),
      ])
    const download = async (url: URL, limit: number) => {
      const r = await restrictedFetch(
        url,
        { signal: AbortSignal.timeout(20000) },
        undefined,
        this.send,
      )
      if (!r.ok) {
        await r.body?.cancel()
        throw Error('Download failed')
      }
      return bounded(r, limit)
    }
    try {
      const config = new URL('https://open-api-drive.quark.cn/agent/v1/skill_config')
      config.searchParams.set(
        'req_id',
        String(Math.floor(now / 1000)) + String(crypto.getRandomValues(new Uint32Array(1))[0]),
      )
      const json = JSON.parse(new TextDecoder().decode(await download(config, 65536)))
      const { qkPanVersion: version, qkPan: url } = json.data.config
      if (
        typeof version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version) ||
        version.length > 64
      )
        throw Error('Invalid version')
      const old = await this.db
        .prepare("SELECT version FROM app_keys WHERE slot='current'")
        .first<string>('version')
      if (version === (old ?? bundled.version)) return await record('')
      if (!(await this.enabled())) return
      const { signKey, clientId } = extractPackage(await download(new URL(url), compressedLimit))
      await this.db.batch([
        this.db
          .prepare(
            "INSERT OR REPLACE INTO app_keys SELECT 'previous',client_id,sign_key,version,fetched_at,last_checked_at,last_error,rejected FROM app_keys WHERE slot='current' AND version<>? AND rejected=0 AND " +
              onSql,
          )
          .bind(version),
        this.db
          .prepare(
            "INSERT OR REPLACE INTO app_keys(slot,client_id,sign_key,version,fetched_at,last_checked_at) SELECT 'current',?,?,?,?,? WHERE " +
              onSql,
          )
          .bind(clientId, signKey, version, now, now),
        this.db.prepare("DELETE FROM settings WHERE key='app_rejection'"),
      ])
      await record('')
    } catch {
      await record('update_failed')
    }
  }
}
