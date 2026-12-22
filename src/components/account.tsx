import type { getAccountInfo, connectionHealth } from '@/server/functions/connection'
import { useI18n } from '@/i18n'
import { Thin } from './line'
import { Relative } from './shared'
type Info = Awaited<ReturnType<typeof getAccountInfo>>
type Health = Awaited<ReturnType<typeof connectionHealth>>
export function nickname(info?: Info) {
  const name = info?.userInfo?.nickname
  return name && name !== 'N/A' ? name : undefined
}
// Quark doesn't document this field. Only a value that is clearly a date is shown as one.
export function memberUntil(raw: unknown) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 1e9 || value > 1e13) return undefined
  return value < 1e11 ? value * 1000 : value
}
export function Identity({ info }: { info: Info }) {
  const { t } = useI18n(),
    name = nickname(info) ?? t('settings.quark'),
    tier = info.vipInfo?.vipType
  return (
    <div className="account-name">
      <span className="charge" data-charge="drive" aria-hidden="true">
        {Array.from(name)[0].toUpperCase()}
      </span>
      <div>
        <h2>{name}</h2>
        {tier != null && tier !== '' && <span className="badge">{String(tier)}</span>}
      </div>
    </div>
  )
}
export function Account({ info, status }: { info: Info; status: Health }) {
  const { t, lang, number, size, exact } = useI18n(),
    v = info.vipInfo,
    used = Number(v?.used ?? Number.NaN),
    total = Number(v?.capacity ?? Number.NaN),
    known = total > 0 && used >= 0,
    until = memberUntil(v?.expiresIn),
    usage = (format: (n: number) => string) =>
      t('home.used', { used: format(used), total: format(total) })
  const day = (n: number) =>
    new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'Asia/Shanghai' }).format(n)
  return (
    <section className="panel account">
      <div className="stack">
        <Identity info={info} />
        <div className="storage">
          {known ? (
            <>
              <div className="percent" aria-hidden="true">
                {number(Math.min(100, Math.round((used / total) * 100)))}
                <small>%</small>
              </div>
              <Thin value={used} max={total} label={usage(size)} />
              <p title={usage(exact)}>{usage(size)}</p>
            </>
          ) : (
            <p>{t('home.unavailable')}</p>
          )}
        </div>
      </div>
      <dl className="facts">
        {known && (
          <div>
            <dt>{t('home.free')}</dt>
            <dd>{size(Math.max(0, total - used))}</dd>
          </div>
        )}
        {known && (
          <div>
            <dt>{t('home.total')}</dt>
            <dd>{size(total)}</dd>
          </div>
        )}
        {until && (
          <div>
            <dt>{t('home.until')}</dt>
            <dd>{day(until)}</dd>
          </div>
        )}
        {status.lastSuccessAt && (
          <div>
            <dt>{t('settings.renewed')}</dt>
            <dd>
              <Relative at={status.lastSuccessAt} />
            </dd>
          </div>
        )}
        {status.nextRefreshAt && (
          <div>
            <dt>{t('settings.next')}</dt>
            <dd>
              <Relative at={status.nextRefreshAt} />
            </dd>
          </div>
        )}
        <div>
          <dt>{t('home.manage')}</dt>
          <dd>
            <a href="/settings/quark">{t('settings.quark')}</a>
          </dd>
        </div>
      </dl>
    </section>
  )
}
