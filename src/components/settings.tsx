import { useState, type ReactNode } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { useI18n } from '@/i18n'
import { PreferencesForm } from './shell'
import { Button } from './ui/button'
import { guidance } from '@/lib/data'
import { useAction } from './shared'
import { signOut } from '@/server/functions/session'
export function Settings({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const root = useLocation({ select: (location) => location.pathname === '/settings' })
  return (
    <>
      <h1>{t('settings.title')}</h1>
      <nav className="sections" aria-label={t('settings.title')}>
        {(['general', 'security', 'quark', 'advanced'] as const).map((section) => (
          <Link
            key={section}
            to={root && section === 'general' ? '/settings' : `/settings/${section}`}
            activeOptions={{ exact: true, includeSearch: false }}
          >
            {t(`settings.${section}`)}
          </Link>
        ))}
      </nav>
      {children}
    </>
  )
}
export function Logout() {
  const { t } = useI18n(),
    a = useAction(
      async () => {
        await signOut()
        location.replace('/login')
      },
      'common.failed',
      false,
    )
  return (
    <>
      <Button variant="outline" onClick={a.run} {...a.props}>
        {t('auth.logout')}
      </Button>
      {a.alert}
    </>
  )
}
export function General() {
  const { t } = useI18n(),
    [done, set] = useState(false)
  return (
    <Settings>
      <section className="panel stack">
        <h2>{t('settings.general')}</h2>
        <PreferencesForm />
        <p>{t('settings.guideInfo')}</p>
        <Button
          variant="outline"
          onClick={() => {
            localStorage.removeItem(guidance)
            set(true)
          }}
        >
          {t('settings.guidance')}
        </Button>
        {done && <a href="/">{t('home.title')}</a>}
      </section>
      <div>
        <Logout />
      </div>
    </Settings>
  )
}
