import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { Blocks, Cloud, Server } from 'lucide-react'
import { needsReconnect, health, apps, account, guidance } from '@/lib/data'
import { Line, Thin } from '@/components/line'
import { Region, CopyValue } from '@/components/shared'
import { records, Transfers } from '@/components/transfers'
import { useI18n } from '@/i18n'
import { Button } from '@/components/ui/button'
export const Route = createFileRoute('/')({
  loader: async ({ context: { queryClient: q } }) => {
    await Promise.all([
      q.prefetchQuery(health).then(() => {
        const h = q.getQueryData(health.queryKey)
        if (h?.phase === 'connected')
          return Promise.all([
            q.prefetchQuery(account(h.generation)),
            q.prefetchInfiniteQuery(records(5)),
          ])
      }),
      q.prefetchQuery(apps),
    ])
  },
  component: Home,
})
function Home() {
  const { t, number, size, exact } = useI18n(),
    h = useQuery(health),
    a = useQuery(apps)
  const info = useQuery({
    ...account(h.data?.generation ?? 0),
    enabled: h.data?.phase === 'connected',
  })
  const [hidden, set] = useState<string[]>()
  useEffect(() => set((localStorage.getItem(guidance) ?? '').split(',')), [])
  return (
    <>
      <h1>{t('home.title')}</h1>
      <Region q={h}>
        {(s) => (
          <Region q={a}>
            {(list) => {
              const count = list.filter((x) => x.connected).length,
                live = s.phase === 'connected',
                expired = needsReconnect(s.phase)
              const next = expired ? 'again' : !live ? 'start' : !count ? 'choose' : 'example'
              const title = t(
                expired
                  ? 'common.reconnect'
                  : !live
                    ? 'connect.title'
                    : !count
                      ? 'apps.guide'
                      : 'home.try',
              )
              const body = hidden && !hidden.includes(next) && (
                <section className={`panel stack guidance ${next}`}>
                  <h2>{title}</h2>
                  <p>{t(`home.${next}`)}</p>
                  {next === 'example' && (
                    <>
                      <CopyValue sentence value={t('home.prompt')} />
                      <CopyValue sentence value={t('home.find')} />
                    </>
                  )}
                  <div className="actions">
                    {next !== 'example' && (
                      <Button asChild>
                        <a href={live ? '/apps' : '/connect'}>{title}</a>
                      </Button>
                    )}
                    <Button
                      variant="link"
                      onClick={() => {
                        const value = [...hidden, next]
                        localStorage.setItem(guidance, value.join(','))
                        set(value)
                      }}
                    >
                      {t('home.skip')}
                    </Button>
                  </div>
                </section>
              )
              return (
                <div className="hero">
                  <Line
                    stops={[
                      {
                        body: !live && body,
                        title: t('settings.quark'),
                        detail: t(
                          live
                            ? 'common.connected'
                            : expired
                              ? 'common.expired'
                              : 'common.disconnected',
                        ),
                        state: live ? 'live' : expired ? 'broken' : 'off',
                        icon: Cloud,
                        href: live ? '/settings/quark' : '/connect',
                      },
                      {
                        title: t('home.service'),
                        detail: t('home.ready'),
                        state: 'live',
                        icon: Server,
                        href: '/settings',
                      },
                      {
                        body: live && body,
                        title: t('apps.title'),
                        detail: count
                          ? t('home.count', { count: number(count) })
                          : t('common.disconnected'),
                        state: count ? 'live' : 'off',
                        icon: Blocks,
                        href: '/apps',
                      },
                    ]}
                  />
                </div>
              )
            }}
          </Region>
        )}
      </Region>
      {h.data?.phase === 'connected' && (
        <>
          <section className="storage">
            <h2>{t('home.storage')}</h2>
            {h.data?.phase === 'connected' ? (
              <Region q={info}>
                {({ vipInfo: v }) => {
                  if (
                    v?.used == null ||
                    v.capacity == null ||
                    !(Number(v.capacity) > 0) ||
                    !(Number(v.used) >= 0)
                  )
                    return <p>{t('home.unavailable')}</p>
                  const usage = (format: (n: number) => string) =>
                    t('home.used', {
                      used: format(Number(v.used)),
                      total: format(Number(v.capacity)),
                    })
                  const label = usage(size)
                  return (
                    <>
                      <Thin value={Number(v.used)} max={Number(v.capacity)} label={label} />
                      <p title={usage(exact)}>{label}</p>
                    </>
                  )
                }}
              </Region>
            ) : (
              <p>{t('home.wait')}</p>
            )}
          </section>
          <Transfers recent />
        </>
      )}
    </>
  )
}
