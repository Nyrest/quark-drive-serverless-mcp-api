import { ChevronDown, ChevronLeft } from 'lucide-react'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState, type CSSProperties } from 'react'
import { useI18n } from '@/i18n'
import { appName } from '@/lib/app-name'
import { clients, type Client } from '@/lib/clients'
import { guides, bearerSettings } from '@/lib/guides'
import { apps, resource } from '@/lib/data'
import { getTokens } from '@/server/functions/tokens'
import { checkConnection } from '@/server/functions/apps'
import { CopyValue, Region, useNow } from '@/components/shared'
import { AppLogo } from '@/components/app-logo'
import { Button } from '@/components/ui/button'
const tokens = resource('tokens', getTokens)
export const Route = createFileRoute('/apps_/$client')({
  loader: async ({ context: c }) => {
    await Promise.all([c.queryClient.prefetchQuery(apps), c.queryClient.prefetchQuery(tokens)])
  },
  component: Guide,
})
function Guide() {
  const { client } = Route.useParams(),
    { origin } = Route.useRouteContext(),
    { t } = useI18n()
  const url = `${origin}/mcp`,
    id = Object.hasOwn(clients, client) ? (client as Client) : 'other'
  const guide = guides(url)[id],
    name = clients[id][0] || t('apps.other')

  const [step, set] = useState(0)
  const [intro, manualValue] = guide.steps[0]
  const last = guide.steps.length
  return (
    <>
      <a className="back" href="/apps">
        <ChevronLeft aria-hidden />
        {t('apps.title')}
      </a>
      <div className="guide-title">
        <AppLogo id={id} />
        <h1>{id === 'claude' ? t('apps.claude') : name}</h1>
      </div>
      <section className="panel stack">
        <ol className="steps">
          {guide.steps.map(([key, value], i) => (
            <li key={key} style={{ '--step': i + 1 } as CSSProperties} data-active={step === i}>
              <div className="stack">
                {guide.install && i === 0 ? (
                  <Button asChild>
                    <a href={guide.install}>{t('apps.open', { name })}</a>
                  </Button>
                ) : (
                  <>
                    <p>{t(key)}</p>
                    {value && <CopyValue value={value} />}
                  </>
                )}
              </div>
            </li>
          ))}
          <li data-active={step === last} style={{ '--step': last + 1 } as CSSProperties}>
            <p className="check-step">{t('apps.checkStep')}</p>
            <Check name={name} id={id} />
          </li>
        </ol>
        <div className="step-buttons actions">
          {step > 0 && (
            <Button variant="outline" onClick={() => set(step - 1)}>
              {t('apps.previous')}
            </Button>
          )}
          {step < last && (
            <Button variant="outline" onClick={() => set(step + 1)}>
              {t('apps.next')}
            </Button>
          )}
        </div>
      </section>
      {(guide.install || id === 'gemini' || id === 'gemini-cli') && (
        <details>
          <summary>
            {t('apps.manualSetup')}
            <ChevronDown aria-hidden />
          </summary>
          <div className="stack">
            {guide.install ? (
              <>
                <p>{t(intro)}</p>
                {manualValue && <CopyValue value={manualValue} />}
              </>
            ) : id === 'gemini' ? (
              <>
                <p>{t('apps.gemManual')}</p>
                <a href="/settings/advanced#manual">{t('apps.manual')}</a>
              </>
            ) : (
              <>
                <p>{t('apps.gcli2')}</p>
                <CopyValue value={bearerSettings(url)} />
              </>
            )}
          </div>
        </details>
      )}
      <details>
        <summary>
          {t('apps.help')}
          <ChevronDown aria-hidden />
        </summary>
        <p>{t(guide.recovery[0])}</p>
        {guide.recovery[1] && <CopyValue value={guide.recovery[1]} />}
      </details>
    </>
  )
}
function Check({ name, id }: { name: string; id: Client }) {
  const { t } = useI18n(),
    [since, start] = useState(0),
    [choice, select] = useState(''),
    now = useNow()
  const timeout = !!since && !!now && now - since >= 60000
  const active = !!since && !timeout
  const a = useQuery({ ...apps, refetchInterval: active ? 3000 : false }),
    b = useQuery({ ...tokens, refetchInterval: active ? 5000 : false })
  const choices = [
    ...(a.data ?? [])
      .filter((x) => x.connected)
      .map((x) => ({
        label: appName(x),
        detail: x.callbacks.join(', '),
        id: x.clientId,
        data: { clientId: x.clientId },
      })),
    ...(b.data ?? [])
      .filter((x) => !x.revokedAt && x.expiresAt > b.dataUpdatedAt)
      .map((x) => ({
        label: x.name,
        detail: `••••${x.lastFour}`,
        id: x.id,
        data: { tokenId: x.id },
      })),
  ]
  const matches = choices.filter(
    (x) => id !== 'other' && x.label.toLowerCase() === name.toLowerCase(),
  )
  const target =
    choices.find((x) => x.id === choice) ?? (matches.length === 1 ? matches[0] : undefined)
  const q = useQuery({
    queryKey: ['test', target?.id, since],
    enabled: active && !!target,
    queryFn: () => {
      if (!target) throw Error()
      return checkConnection({ data: { ...target.data, since } })
    },
    retry: false,
    refetchInterval: (q) => (q.state.data?.connected ? false : 2000),
  })
  return (
    <Region q={a}>
      {() => (
        <Region q={b}>
          {() => (
            <div className="stack">
              {choices.length > 0 && (matches.length !== 1 || choices.length > 1) && (
                <>
                  <label htmlFor="target">{t('apps.select')}</label>
                  <Select
                    value={target?.id ?? ''}
                    onValueChange={(v) => {
                      select(v)
                      start(0)
                    }}
                  >
                    <SelectTrigger id="target">
                      <SelectValue placeholder={t('apps.select')} />
                    </SelectTrigger>
                    <SelectContent>
                      {choices.map((x) => (
                        <SelectItem key={x.id} value={x.id}>
                          {x.label} · {x.detail}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </>
              )}
              {q.data?.connected ? (
                <p className="live" role="status">
                  {t('apps.success', { name: target?.label ?? name })}
                </p>
              ) : active && !q.isError ? (
                <>
                  <p role="status">{t('apps.waiting', { name: target?.label ?? name })}</p>
                  <CopyValue sentence value={t('home.prompt')} />
                  <Button variant="ghost" onClick={() => start(0)}>
                    {t('common.cancel')}
                  </Button>
                </>
              ) : (
                <>
                  {(timeout || q.isError) && <p role="alert">{t('apps.none')}</p>}
                  <Button variant="outline" onClick={() => start(Date.now())}>
                    {t('apps.check')}
                  </Button>
                </>
              )}
            </div>
          )}
        </Region>
      )}
    </Region>
  )
}
