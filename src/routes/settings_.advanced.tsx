import { ChevronDown, ExternalLink } from 'lucide-react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState, useId, type ReactNode } from 'react'
import { useI18n } from '@/i18n'
import { appName } from '@/lib/app-name'
import { scopes, type Scope } from '@/shared/scopes'
import { resource, apps, health } from '@/lib/data'
import { Settings, Logout } from '@/components/settings'
import { Region, Confirm, CopyValue, Relative, useAction, useNow } from '@/components/shared'
import { Permissions, usePermission } from '@/components/permissions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { getTokens, issueToken, revokePersonalToken } from '@/server/functions/tokens'
import { createManualClient, disconnectApp } from '@/server/functions/apps'
import { approvedHosts, approveHost, removeHost } from '@/server/functions/hosts'
import { appKeyStatus, checkAppKey, setAppKeyUpdates } from '@/server/functions/appkey'
const tokens = resource('tokens', getTokens),
  hosts = resource('hosts', approvedHosts),
  keys = resource('keys', appKeyStatus)
export const Route = createFileRoute('/settings_/advanced')({
  loader: async ({ context: { queryClient: q } }) => {
    await Promise.all([
      q.prefetchQuery(tokens),
      q.prefetchQuery(apps),
      q.prefetchQuery(keys),
      q.prefetchQuery(hosts),
      q.prefetchQuery(health),
    ])
  },
  component: Advanced,
})
function Advanced() {
  const { t } = useI18n(),
    session = Route.useRouteContext().session,
    now = useNow(15000)
  const recent = !!session && (!now || now < session.recentUntil)
  return (
    <Settings>
      {!recent && (
        <div className="row">
          <p>{t('auth.recent')}</p>
          <Logout />
        </div>
      )}
      <Tokens recent={recent} />
      <Manual recent={recent} />
      <Updates />
      <Hosts />
      <a className="row panel reference" href="/reference" rel="noreferrer" target="_blank">
        {t('settings.api')}
        <ExternalLink aria-hidden />
      </a>
    </Settings>
  )
}
function Choice({
  children,
  checked,
  set,
}: {
  children: ReactNode
  checked: boolean
  set: (v: boolean) => void
}) {
  const id = useId()
  return (
    <label className="choice" htmlFor={id}>
      <Checkbox id={id} checked={checked} onCheckedChange={(v) => set(v === true)} />
      {children}
    </label>
  )
}
function Secret({
  title,
  close,
  children,
}: {
  title: string
  close: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const [prior] = useState(() => document.activeElement)
  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={(e) => {
          if (prior instanceof HTMLElement) {
            e.preventDefault()
            prior.focus()
          }
        }}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{t('settings.once')}</DialogDescription>
        {children}
        <Button onClick={close}>{t('settings.saved')}</Button>
      </DialogContent>
    </Dialog>
  )
}
function Tokens({ recent }: { recent: boolean }) {
  const { t, number, date } = useI18n(),
    q = useQuery(tokens),
    permission = usePermission()
  const [name, set] = useState(''),
    [days, expiry] = useState('90'),
    [selected, choose] = useState<Scope[]>(['drive.read']),
    [secret, show] = useState('')
  const create = useAction(async () => {
    const r = await issueToken({ data: { name, days: Number(days), scopes: selected } })
    show(r.token)
    set('')
    choose(['drive.read'])
  })
  return (
    <section className="panel stack">
      <h3>{t('settings.tokens')}</h3>
      <Region q={q}>
        {(list) =>
          list.length ? (
            <ul className="rows">
              {list.map((x) => (
                <li key={x.id}>
                  <div className="row">
                    <div>
                      <strong>
                        {x.name} · ••••{x.lastFour}
                      </strong>
                      <small>
                        {x.lastUsedAt ? (
                          <Relative at={x.lastUsedAt} label="common.last" />
                        ) : (
                          t('common.unused')
                        )}
                      </small>
                      <small>{t('settings.expires', { time: date(x.expiresAt) })}</small>
                    </div>
                    {x.revokedAt ? (
                      t('settings.revoked')
                    ) : (
                      <Confirm
                        label={t('settings.revoke')}
                        description={t('settings.revokeHint', { name: x.name })}
                        action={() => revokePersonalToken({ data: { id: x.id } })}
                      />
                    )}
                  </div>
                  <details>
                    <summary>
                      {t('apps.scopes')}
                      <ChevronDown aria-hidden />
                    </summary>
                    <Permissions scopes={x.scopes} />
                  </details>
                </li>
              ))}
            </ul>
          ) : (
            <p>{t('settings.emptyTokens')}</p>
          )
        }
      </Region>
      {recent && (
        <details>
          <summary>
            {t('settings.create')}
            <ChevronDown aria-hidden />
          </summary>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              create.run()
            }}
          >
            <label htmlFor="token-name">
              {t('common.name')}
              <Input
                id="token-name"
                value={name}
                onChange={(e) => set(e.target.value)}
                required
                maxLength={80}
              />
            </label>
            <fieldset className="stack">
              <legend>{t('apps.scopes')}</legend>
              {scopes.map((s) => (
                <Choice
                  key={s}
                  checked={selected.includes(s)}
                  set={(v) => choose(v ? [...selected, s] : selected.filter((x) => x !== s))}
                >
                  {permission(s)}
                </Choice>
              ))}
            </fieldset>
            <label htmlFor="expiry">{t('settings.expiry')}</label>
            <Select value={days} onValueChange={expiry}>
              <SelectTrigger id="expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {[1, 7, 30, 90, 180, 365].map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {t('settings.days', { n: number(n) })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {create.alert}
            <Button {...create.props} disabled={create.busy || !selected.length}>
              {t('settings.create')}
            </Button>
          </form>
        </details>
      )}
      {secret && (
        <Secret title={t('settings.tokens')} close={() => show('')}>
          <CopyValue value={secret} />
        </Secret>
      )}
    </section>
  )
}
function Manual({ recent }: { recent: boolean }) {
  const { t } = useI18n(),
    q = useQuery(apps)
  const [name, set] = useState(''),
    [callback, url] = useState(''),
    [google, flag] = useState(false),
    [basic, method] = useState(false)
  const [secret, show] = useState<Awaited<ReturnType<typeof createManualClient>>>()
  const create = useAction(async () => {
    show(
      await createManualClient({
        data: {
          name,
          callback,
          google,
          method: basic ? 'client_secret_basic' : 'client_secret_post',
        },
      }),
    )
    set('')
    url('')
  })
  return (
    <section className="panel stack" id="manual">
      <h3>{t('apps.manual')}</h3>
      <p>{t('settings.manualHint')}</p>
      <Region q={q}>
        {(list) => (
          <ul className="rows">
            {list
              .filter((x) => x.manual)
              .map((x) => (
                <li key={x.clientId}>
                  <div className="row">
                    <strong>{x.name}</strong>
                    <Confirm
                      label={t('common.disconnect')}
                      description={t('apps.disconnect', { name: appName(x) })}
                      action={() => disconnectApp({ data: { clientId: x.clientId } })}
                    />
                  </div>
                  <CopyValue value={x.clientId} />
                </li>
              ))}
          </ul>
        )}
      </Region>
      {recent && (
        <details>
          <summary>
            {t('settings.register')}
            <ChevronDown aria-hidden />
          </summary>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              create.run()
            }}
          >
            <label htmlFor="app-name">
              {t('common.name')}
              <Input
                id="app-name"
                value={name}
                onChange={(e) => set(e.target.value)}
                required
                maxLength={80}
              />
            </label>
            <label htmlFor="callback">
              {t('settings.callback')}
              <Input
                id="callback"
                type="url"
                value={callback}
                onChange={(e) => url(e.target.value)}
                required
                maxLength={2048}
              />
            </label>
            <Choice checked={google} set={flag}>
              {t('settings.google')}
            </Choice>
            <Choice checked={basic} set={method}>
              {t('settings.basic')}
            </Choice>
            {create.alert}
            <Button variant="outline" {...create.props}>
              {t('settings.register')}
            </Button>
          </form>
        </details>
      )}
      {secret && (
        <Secret title={t('apps.manual')} close={() => show(undefined)}>
          {t('settings.id')}
          <CopyValue value={secret.clientId} />
          {t('settings.secret')}
          <CopyValue value={secret.clientSecret} />
        </Secret>
      )}
    </section>
  )
}
function Updates() {
  const { t, date } = useI18n(),
    q = useQuery(keys),
    h = useQuery(health)
  const toggle = useAction(() => setAppKeyUpdates({ data: { enabled: !q.data?.enabled } })),
    check = useAction(checkAppKey)
  return (
    <Region q={q}>
      {(x) => (
        <>
          <section className="panel stack">
            <h3>{t('settings.keysTitle')}</h3>
            <div className="row">
              <label htmlFor="updates">{t('settings.nightly')}</label>
              <Switch
                id="updates"
                disabled={toggle.busy || check.busy}
                checked={x.enabled}
                onCheckedChange={toggle.run}
              />
            </div>
            <div className="row">
              {t('settings.source')}
              <span>{t(x.source === 'bundled' ? 'settings.bundled' : 'settings.updated')}</span>
            </div>
            <div className="row">
              {t('settings.version')}
              <code>{x.version}</code>
            </div>
            <div className="row">
              {t('settings.checked')}
              <span>{x.lastCheckedAt ? date(x.lastCheckedAt) : t('common.never')}</span>
            </div>
            <div className="row">
              {t('settings.lastError')}
              <span>{x.lastError ? t('settings.failure') : t('common.none')}</span>
            </div>
            {toggle.alert}
            {check.alert}
            {x.enabled && (
              <Button
                variant="outline"
                {...check.props}
                disabled={toggle.busy || check.busy}
                onClick={check.run}
              >
                {t('settings.check')}
              </Button>
            )}
          </section>
          <section className="panel stack">
            <h3>{t('settings.diagnostics')}</h3>
            <p>{t('settings.safe')}</p>
            <Region q={h}>
              {(s) => (
                <CopyValue
                  value={JSON.stringify(
                    {
                      version: x.version,
                      source: x.source,
                      enabled: x.enabled,
                      lastCheckedAt: x.lastCheckedAt,
                      failed: !!x.lastError,
                      phase: s.phase,
                    },
                    null,
                    2,
                  )}
                />
              )}
            </Region>
          </section>
        </>
      )}
    </Region>
  )
}
function Hosts() {
  const { t } = useI18n(),
    q = useQuery(hosts),
    [host, set] = useState('')
  return (
    <section className="panel stack" id="hosts">
      <h3>{t('settings.hosts')}</h3>
      <p>{t('settings.hostHint')}</p>
      <div className="actions host-input">
        <label htmlFor="host">
          {t('settings.host')}
          <Input id="host" maxLength={253} value={host} onChange={(e) => set(e.target.value)} />
        </label>
        <Confirm
          secondary
          disabled={!host.trim()}
          label={t('settings.approve')}
          description={t('settings.confirmHost', { name: host.trim() })}
          action={async () => {
            await approveHost({ data: { host: host.trim(), confirm: true } })
            set('')
          }}
        />
      </div>
      <Region q={q}>
        {(list) =>
          list.length > 0 && (
            <ul className="rows">
              {list.map((x) => (
                <li className="row" key={x.host}>
                  {x.host}
                  <Confirm
                    label={t('common.remove')}
                    description={t('settings.removeHost', { name: x.host })}
                    action={() => removeHost({ data: { host: x.host } })}
                  />
                </li>
              ))}
            </ul>
          )
        }
      </Region>
    </section>
  )
}
