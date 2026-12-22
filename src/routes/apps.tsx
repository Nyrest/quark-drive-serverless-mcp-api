import { ChevronDown } from 'lucide-react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { apps } from '@/lib/data'
import { clients, type Client } from '@/lib/clients'
import { AppLogo } from '@/components/app-logo'
import { disconnectApp } from '@/server/functions/apps'
import { Confirm, Region, Relative } from '@/components/shared'
import { Permissions } from '@/components/permissions'
import { useI18n } from '@/i18n'
import { appName } from '@/lib/app-name'
export const Route = createFileRoute('/apps')({
  loader: ({ context: c }) => c.queryClient.prefetchQuery(apps),
  component: Apps,
})
function Apps() {
  const { t } = useI18n(),
    q = useQuery(apps)
  return (
    <>
      <h1>{t('apps.title')}</h1>
      <Region q={q}>
        {(list) => {
          const linked = list.filter((a) => a.connected)
          return linked.length ? (
            <section className="panel stack">
              <h2>{t('common.connected')}</h2>
              <ul className="rows">
                {linked.map((a) => {
                  const name = appName(a)
                  return (
                    <li key={a.clientId}>
                      <div className="row">
                        <div>
                          <div className="app-name">
                            <span className="charge" data-charge="apps" aria-hidden="true">
                              {Array.from(name)[0]?.toUpperCase()}
                            </span>
                            <strong>{name}</strong>
                            {!a.manual && <small>{t('apps.unverified')}</small>}
                          </div>
                          <small>
                            {a.lastUsedAt ? (
                              <Relative at={a.lastUsedAt} label="common.last" />
                            ) : (
                              t('common.unused')
                            )}
                          </small>
                        </div>
                        <Confirm
                          label={t('common.disconnect')}
                          description={t('apps.disconnect', { name })}
                          action={() => disconnectApp({ data: { clientId: a.clientId } })}
                        />
                      </div>
                      <details>
                        <summary>
                          {t('apps.scopes')}
                          <ChevronDown aria-hidden />
                        </summary>
                        {a.callbacks.map((c) => (
                          <code key={c}>{c}</code>
                        ))}
                        <Permissions scopes={a.scopes} />
                      </details>
                    </li>
                  )
                })}
              </ul>
            </section>
          ) : (
            <p>{t('apps.choose')}</p>
          )
        }}
      </Region>
      {(['chat', 'coding', 'other'] as const).map((group) => (
        <section key={group} className="stack">
          {group !== 'other' && <h2>{t(`apps.${group}`)}</h2>}
          <ul className="app-grid">
            {Object.entries(clients)
              .filter(
                ([id]) =>
                  id !== 'claude-desktop' &&
                  (id === 'other'
                    ? 'other'
                    : ['chatgpt', 'gemini', 'claude'].includes(id)
                      ? 'chat'
                      : 'coding') === group,
              )
              .map(([id, [name, note]]) => (
                <li key={id}>
                  <a className="tile" href={`/apps/${id}`}>
                    <AppLogo id={id as Client} />
                    <span>
                      {id === 'claude' ? t('apps.claude') : name || t('apps.other')}
                      <small>{t(`apps.${note}`)}</small>
                    </span>
                    <ChevronRight aria-hidden />
                  </a>
                </li>
              ))}
          </ul>
        </section>
      ))}
    </>
  )
}
