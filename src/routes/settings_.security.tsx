import { ChevronDown } from 'lucide-react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useState, useRef } from 'react'
import { useI18n } from '@/i18n'
import { resource } from '@/lib/data'
import {
  getSecurity,
  signOutEverywhere,
  removePasskey,
  renamePasskey,
  revokeSession,
  changePassword,
} from '@/server/functions/security'
import { Settings, Logout } from '@/components/settings'
import { Password, Region, Confirm, useAction, useNow } from '@/components/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
const security = resource('security', getSecurity)
export const Route = createFileRoute('/settings_/security')({
  loader: ({ context: c }) => c.queryClient.prefetchQuery(security),
  component: Security,
})
function KeyForm({ id, initial = '' }: { id?: string; initial?: string }) {
  const { t } = useI18n(),
    [name, set] = useState(initial)
  const a = useAction(async () => {
    if (id) await renamePasskey({ data: { id, name } })
    else {
      await (await import('@/lib/passkeys')).passkey(name)
      set('')
    }
  }, 'auth.keyFail')
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        a.run()
      }}
    >
      <label htmlFor={id ?? 'add-key'}>
        {t('settings.keyName')}
        <Input
          id={id ?? 'add-key'}
          required
          maxLength={80}
          value={name}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      {a.alert}
      <Button variant="outline" {...a.props}>
        {t(id ? 'settings.rename' : 'settings.add')}
      </Button>
    </form>
  )
}
function Security() {
  const { t, date } = useI18n(),
    q = useQuery(security),
    session = Route.useRouteContext().session,
    now = useNow(15000)
  const form = useRef<HTMLFormElement>(null)
  const pw = useAction(async () => {
    const data = new FormData(form.current ?? undefined)
    await changePassword({
      data: { currentPassword: String(data.get('current')), newPassword: String(data.get('new')) },
    })
    form.current?.reset()
  })
  return (
    <Settings>
      <section className="panel stack">
        <div className="row">
          <h2>{t('settings.security')}</h2>
          <Logout />
        </div>
        <p>{session?.email}</p>
        <details>
          <summary>
            {t('settings.password')}
            <ChevronDown aria-hidden />
          </summary>
          <form
            className="stack"
            ref={form}
            onSubmit={(e) => {
              e.preventDefault()
              pw.run()
            }}
          >
            <Password name="current" label={t('settings.current')} />
            <Password name="new" label={t('settings.new')} fresh />
            <p>{t('settings.passwordHint')}</p>
            {pw.alert}
            <Button {...pw.props}>{t('settings.password')}</Button>
            {pw.success && <p role="status">{t('common.done')}</p>}
          </form>
        </details>
      </section>
      <Region q={q}>
        {(data) => (
          <>
            <section className="panel stack">
              <h2>{t('settings.keys')}</h2>
              {now && session && now >= session.recentUntil ? (
                <p>{t('auth.recent')}</p>
              ) : (
                <>
                  {!data.passkeys.length && <p>{t('settings.emptyKeys')}</p>}
                  <KeyForm />
                  <ul className="rows">
                    {data.passkeys.map((k) => (
                      <li key={k.id}>
                        <div className="row">
                          <strong>{k.name || t('settings.keys')}</strong>
                          <Confirm
                            label={t('common.remove')}
                            description={t('settings.keyRemove', {
                              name: k.name ?? t('settings.keys'),
                            })}
                            action={() => removePasskey({ data: { id: k.id } })}
                          />
                        </div>
                        <details>
                          <summary>
                            {t('settings.rename')}
                            <ChevronDown aria-hidden />
                          </summary>
                          <KeyForm id={k.id} initial={k.name ?? ''} />
                        </details>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
            <section className="panel stack">
              <h2>{t('settings.devices')}</h2>
              <ul className="rows">
                {data.sessions.map((s) => (
                  <li className="row" key={s.id}>
                    <div>
                      {s.current ? t('settings.here') : s.userAgent || t('common.unknown')}
                      <small>{t('settings.since', { time: date(s.createdAt) })}</small>
                    </div>
                    {!s.current && (
                      <Confirm
                        label={t('auth.logout')}
                        description={t('settings.deviceHint')}
                        action={() => revokeSession({ data: { id: s.id } })}
                      />
                    )}
                  </li>
                ))}
              </ul>
              <div>
                <Confirm
                  label={t('settings.everywhere')}
                  description={t('settings.everyHint')}
                  action={async () => {
                    await signOutEverywhere()
                    location.replace('/login')
                  }}
                />
              </div>
            </section>
          </>
        )}
      </Region>
    </Settings>
  )
}
