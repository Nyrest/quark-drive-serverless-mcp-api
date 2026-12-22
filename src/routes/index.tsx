import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { needsReconnect, health, apps, account, guidance } from '@/lib/data'
import { Account, nickname } from '@/components/account'
import { AppsGlyph, DriveGlyph, ServiceGlyph } from '@/components/glyphs'
import { Line } from '@/components/line'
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
  const { t, number } = useI18n(),
    h = useQuery(health),
    a = useQuery(apps)
  const info = useQuery({
    ...account(h.data?.generation ?? 0),
    enabled: h.data?.phase === 'connected',
  })
  const live = h.data?.phase === 'connected' ? h.data : undefined
  const name = live && nickname(info.data)
  const [hidden, set] = useState<string[]>()
  useEffect(() => set((localStorage.getItem(guidance) ?? '').split(',')), [])
  return (
    <>
      <h1>{name ? t('home.hello', { name }) : t('home.title')}</h1>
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
                        icon: DriveGlyph,
                        href: live ? '/settings/quark' : '/connect',
                      },
                      {
                        title: t('home.service'),
                        detail: t('home.ready'),
                        state: 'live',
                        icon: ServiceGlyph,
                        href: '/settings',
                      },
                      {
                        body: live && body,
                        title: t('apps.title'),
                        detail: count
                          ? t('home.count', { count: number(count) })
                          : t('common.disconnected'),
                        state: count ? 'live' : 'off',
                        icon: AppsGlyph,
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
      {live && (
        <>
          <Region q={info}>{(data) => <Account info={data} status={live} />}</Region>
          <Transfers recent />
        </>
      )}
    </>
  )
}
