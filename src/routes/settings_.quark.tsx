import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useI18n } from '@/i18n'
import { account, health, needsReconnect } from '@/lib/data'
import {
  getUpgradeLink,
  renewConnection,
  unbindGuide,
  disconnectQuark,
  decommissionQuark,
} from '@/server/functions/connection'
import { Settings } from '@/components/settings'
import { Region, Confirm, useAction, useNow } from '@/components/shared'
import { Thin } from '@/components/line'
import { Button } from '@/components/ui/button'
export const Route = createFileRoute('/settings_/quark')({
  loader: async ({ context: { queryClient: q } }) => {
    await q.prefetchQuery(health)
    const s = q.getQueryData(health.queryKey)
    if (s?.phase === 'connected') await q.prefetchQuery(account(s.generation))
  },
  component: Drive,
})
function Renew({ generation }: { generation: number }) {
  const { t, number } = useI18n(),
    client = useQueryClient(),
    now = useNow()
  const [until, wait] = useState(0)
  const [result, set] = useState<'reconnect' | 'renewed' | 'failed'>()
  const action = useAction(
    async () => {
      set(undefined)
      const res = await renewConnection({ data: { generation } })
      if (res.kind === 'limited') {
        wait(Date.now() + res.retryAfterMs)
        return
      }
      if (res.kind === 'reconnect') {
        set('reconnect')
        await client.invalidateQueries({ queryKey: health.queryKey })
        return
      }
      client.setQueryData(health.queryKey, res.status)
      if (res.status.phase === 'connected')
        set(res.status.generation > generation && !res.status.lastError ? 'renewed' : 'failed')
    },
    'settings.renewFailed',
    false,
  )
  const seconds = until && now ? Math.max(0, Math.ceil((until - now) / 1000)) : 0
  return (
    <div className="row">
      {result === 'reconnect' ? (
        <a href={`/connect?renew=${generation}`}>{t('common.reconnect')}</a>
      ) : (
        <Button
          className="renew"
          variant="outline"
          {...action.props}
          disabled={action.busy || seconds > 0}
          onClick={action.run}
        >
          {t(action.busy ? 'settings.renewing' : 'settings.renew')}
        </Button>
      )}
      {action.alert}
      {seconds > 0 ? (
        <small>
          {seconds === 1
            ? t('settings.waitOne')
            : t('settings.waitRenew', { seconds: number(seconds) })}
        </small>
      ) : result === 'renewed' ? (
        <span role="status" className="live">
          {t('settings.renewedNow')}
        </span>
      ) : result === 'failed' ? (
        <span role="alert">{t('settings.renewFailed')}</span>
      ) : null}
    </div>
  )
}
function Drive() {
  const { t, date, lang } = useI18n(),
    q = useQuery(health),
    now = useNow()
  const info = useQuery({
    ...account(q.data?.generation ?? 0),
    enabled: q.data?.phase === 'connected',
  })
  const upgrade = useAction(
    async () => location.assign((await getUpgradeLink()).skill_vip_url),
    'common.failed',
    false,
  )
  const guide = useAction(async () => location.assign(await unbindGuide()), 'common.failed', false)
  return (
    <Settings>
      <Region q={q}>
        {(s) => {
          const { lastSuccessAt: last, nextRefreshAt: next, generation } = s,
            live = s.phase === 'connected'
          const name = live ? info.data?.userInfo?.nickname : null
          const left = Math.max(0, Math.ceil(((next ?? 0) - (now ?? 0)) / 1000))
          const time = [Math.floor(left / 3600), Math.floor(left / 60) % 60, left % 60]
            .map((n) => n.toLocaleString(lang, { minimumIntegerDigits: 2, useGrouping: false }))
            .join(':')
          return (
            <>
              <section className="panel stack">
                <div className="row">
                  <h2>{t('settings.quark')}</h2>
                  <span className={live ? 'live' : 'muted'}>
                    {t(
                      live
                        ? 'common.connected'
                        : needsReconnect(s.phase)
                          ? 'common.expired'
                          : 'common.disconnected',
                    )}
                  </span>
                </div>
                {live ? (
                  <Region q={info}>
                    {(a) => (
                      <>
                        <strong>{a.userInfo?.nickname ?? t('common.unknown')}</strong>
                        <div className="row">
                          <span>{t('settings.membership')}</span>
                          {a.vipInfo?.vipType ?? t('common.unknown')}
                        </div>
                        <Button variant="outline" {...upgrade.props} onClick={upgrade.run}>
                          {t('settings.upgrade')}
                        </Button>
                        {upgrade.alert}
                      </>
                    )}
                  </Region>
                ) : (
                  <Button asChild>
                    <a href="/connect">
                      {t(needsReconnect(s.phase) ? 'common.reconnect' : 'connect.title')}
                    </a>
                  </Button>
                )}
              </section>
              {s.phase !== 'disconnected' && (
                <>
                  <section className="panel stack">
                    <h2>{t('settings.health')}</h2>
                    <div className="row">
                      {t('settings.renewed')}
                      <span>{last ? date(last) : t('common.never')}</span>
                    </div>
                    {next ? (
                      <>
                        <div className="row">
                          {t('settings.next')}
                          <span>{date(next)}</span>
                        </div>
                        {now && last && (
                          <>
                            <Thin value={now - last} max={next - last} label={t('settings.next')} />
                            <time>{t('settings.countdown', { time })}</time>
                          </>
                        )}
                      </>
                    ) : (
                      live && (
                        <p>
                          {s.expiresAt
                            ? t('settings.expires', { time: date(s.expiresAt) })
                            : t('settings.unknown')}
                        </p>
                      )
                    )}
                    {s.lastError && (
                      <p role="alert">
                        {t('settings.error', { code: s.upstreamCode ?? s.lastError })}
                      </p>
                    )}
                    {live && <Renew generation={generation} />}
                  </section>
                  <section className="panel rows">
                    <div className="row">
                      <Button variant="outline" {...guide.props} onClick={guide.run}>
                        {t('settings.unbind')}
                      </Button>
                      {guide.alert}
                    </div>
                    <div className="row access-row">
                      <div>
                        <h3>{t('common.disconnect')}</h3>
                        <p>{t('settings.stopDrive')}</p>
                      </div>
                      <Confirm
                        secondary
                        label={t('common.disconnect')}
                        description={t('settings.disconnect')}
                        action={() => disconnectQuark({ data: { generation, confirm: true } })}
                      />
                    </div>
                    {name && name !== 'N/A' && (
                      <div className="row access-row">
                        <div>
                          <h3>{t('settings.revokeAccess')}</h3>
                          <p>{t('settings.revokeDrive')}</p>
                        </div>
                        <Confirm
                          label={t('settings.revokeAccess')}
                          description={t('settings.remove')}
                          match={name}
                          action={async () => {
                            const r = await decommissionQuark({
                              data: { confirm: true, nickname: name, generation },
                            })
                            if (!r.revoked || !r.removed) throw Error()
                          }}
                        />
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )
        }}
      </Region>
    </Settings>
  )
}
