import { Brand } from '@/components/brand'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { getConsent, decideConsent } from '@/server/functions/consent'
import { Region, useAction } from '@/components/shared'
import { Permissions } from '@/components/permissions'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { appName } from '@/lib/app-name'
import { resource } from '@/lib/data'
import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
const readQuery = createIsomorphicFn()
  .server(() => new URL(getRequest().url).search.slice(1))
  .client(() => window.location.search.slice(1))
function details(query: string) {
  return resource(`consent-${query}`, () => getConsent({ data: { query } }))
}
export const Route = createFileRoute('/consent')({
  loader: async ({ context }) => {
    const query = readQuery()
    if (query) await context.queryClient.prefetchQuery(details(query))
    return query
  },
  component: Consent,
})
function Consent() {
  const { t } = useI18n(),
    query = Route.useLoaderData()
  return (
    <section className="panel stack">
      <Brand />
      {query ? (
        <Decision query={query} />
      ) : (
        <>
          <h1>{t('auth.consent')}</h1>
          <p>{t('auth.bad')}</p>
        </>
      )}
    </section>
  )
}
function Decision({ query }: { query: string }) {
  const { t } = useI18n(),
    q = useQuery(details(query))
  async function decide(accept: boolean) {
    const result = await decideConsent({ data: { query, accept } })
    if (!result.url) throw Error()
    location.replace(result.url)
  }
  const yes = useAction(() => decide(true), 'auth.bad', false),
    no = useAction(() => decide(false), 'auth.bad', false)
  return (
    <>
      {!q.data && <h1>{t('auth.consent')}</h1>}
      <Region q={q} error="auth.bad">
        {(app) => (
          <>
            <h1>{t('auth.question', { name: appName(app) })}</h1>
            {!app.manual && (
              <div>
                <strong>{t('apps.unverified')}</strong>
                <p>{t('auth.request', { name: appName(app) })}</p>
              </div>
            )}
            <Permissions scopes={app.scopes} />
            <div>
              {t('auth.return')}
              <div className="well">
                <code>
                  {new URL(app.callback).protocol}
                  {'//'}
                  <strong>{new URL(app.callback).host}</strong>
                  {new URL(app.callback).pathname}
                  {new URL(app.callback).search}
                  {new URL(app.callback).hash}
                </code>
              </div>
            </div>
            {yes.alert}
            {no.alert}
            <div className="actions">
              <Button {...yes.props} disabled={yes.busy || no.busy} onClick={yes.run}>
                {t('auth.allow')}
              </Button>
              <Button
                {...no.props}
                variant="outline"
                disabled={yes.busy || no.busy}
                onClick={no.run}
              >
                {t('auth.deny')}
              </Button>
            </div>
          </>
        )}
      </Region>
    </>
  )
}
