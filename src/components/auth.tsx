import { Brand } from './brand'
import { useEffect, useState, useRef } from 'react'
import { useLocation } from '@tanstack/react-router'
import { KeyRound } from 'lucide-react'
import { claimOwner } from '@/server/functions/setup'
import { signIn } from '@/server/functions/session'
import { safeReturn } from '@/lib/return'
import { useI18n } from '@/i18n'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Password, useAction } from './shared'
export function Auth({ setup = false }: { setup?: boolean }) {
  const { t } = useI18n(),
    form = useRef<HTMLFormElement>(null)
  const [supported, set] = useState(false),
    [result, status] = useState<'taken' | 'created'>()
  useEffect(() => set(!!window.PublicKeyCredential), [])
  const raw = useLocation().searchStr.slice(1),
    params = new URLSearchParams(raw)
  const oauth = params.has('client_id'),
    back = oauth ? `/consent?${raw}` : safeReturn(params.get('returnTo'))
  const key = useAction(
    async () => {
      await (await import('@/lib/passkeys')).passkey()
      location.replace(oauth ? `/consent${window.location.search}` : back)
    },
    'auth.keyFail',
    false,
  )
  const submit = useAction(
    async () => {
      const f = new FormData(form.current ?? undefined)
      const data = { email: String(f.get('email')).trim(), password: String(f.get('password')) }
      if (setup) {
        const r = await claimOwner({ data })
        if (r.status === 'already_setup') {
          status('taken')
          return
        }
      }
      try {
        const r = await signIn({
          data: { ...data, oauth_query: oauth ? window.location.search.slice(1) : undefined },
        })
        location.replace(r.url ?? back)
      } catch (e) {
        if (setup) status('created')
        else throw e
      }
    },
    setup ? 'common.failed' : 'auth.invalid',
    false,
  )
  return (
    <section className="panel stack">
      <Brand />
      <h1>{t(setup ? 'auth.setup' : 'auth.login')}</h1>
      {result ? (
        <>
          <p role="status">{t(`auth.${result}`)}</p>
          <a href="/login">{t('auth.login')}</a>
        </>
      ) : (
        <>
          {setup ? (
            <p>{t('auth.only')}</p>
          ) : (
            supported && (
              <>
                <Button
                  variant="outline"
                  {...key.props}
                  disabled={key.busy || submit.busy}
                  onClick={key.run}
                >
                  <KeyRound aria-hidden />
                  {t('auth.passkey')}
                </Button>
                {key.alert}
              </>
            )
          )}
          <form
            ref={form}
            onSubmit={(e) => {
              e.preventDefault()
              submit.run()
            }}
            className="stack"
          >
            <label htmlFor="field-1">
              {t('auth.email')}
              <Input
                id="field-1"
                type="email"
                name="email"
                autoComplete="username"
                maxLength={254}
                required
              />
            </label>
            <Password name="password" label={t('auth.password')} fresh={setup} />
            {submit.alert}
            <Button {...submit.props} disabled={key.busy || submit.busy} type="submit">
              {t(setup ? 'auth.create' : 'auth.login')}
            </Button>
          </form>
        </>
      )}
    </section>
  )
}
