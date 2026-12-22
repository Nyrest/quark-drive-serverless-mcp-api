import { Brand } from './brand'
import { useEffect } from 'react'
import { Link, Outlet, useLocation } from '@tanstack/react-router'
import { House, ArrowDownUp, Blocks, Settings } from 'lucide-react'
import { useI18n, type MessageKey } from '../i18n'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from './ui/select'
const nav = [
  ['/', 'home.title', House],
  ['/transfers', 'transfers.title', ArrowDownUp],
  ['/apps', 'apps.title', Blocks],
  ['/settings', 'settings.title', Settings],
] as const
function change(key: string, value: string) {
  // biome-ignore lint/suspicious/noDocumentCookie: non-sensitive SSR preferences must work in browsers without Cookie Store.
  document.cookie =
    key +
    '=' +
    value +
    '; Path=/; SameSite=Lax; Max-Age=' +
    (['auto', 'system'].includes(value) ? 0 : 31536000) +
    (location.protocol === 'https:' ? '; Secure' : '')
  location.reload()
}
export function PreferencesForm() {
  const { theme, language, t } = useI18n()
  return (
    <div className="prefs">
      <div>
        <label htmlFor="locale">{t('common.language')}</label>
        <Select value={language} onValueChange={(v) => change('locale', v)}>
          <SelectTrigger id="locale">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">{t('common.auto')}</SelectItem>
            <SelectItem value="zh">简体中文</SelectItem>
            <SelectItem value="en">English</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div>
        <label htmlFor="theme">{t('common.theme')}</label>
        <Select value={theme} onValueChange={(v) => change('theme', v)}>
          <SelectTrigger id="theme">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(['system', 'light', 'dark'] as const).map((v) => (
              <SelectItem key={v} value={v}>
                {t(`common.${v}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}
export function Shell() {
  const { t } = useI18n()
  const path = useLocation({ select: (l) => l.pathname })
  useEffect(() => {
    if (path) document.querySelector('main')?.focus({ preventScroll: true })
  }, [path])
  const signedOut = ['/setup', '/login', '/consent'].includes(path)
  return signedOut ? (
    <div className="guest">
      <main tabIndex={-1}>
        <Outlet />
      </main>
      <footer>
        <PreferencesForm />
      </footer>
    </div>
  ) : (
    <div className="shell">
      <aside>
        <Brand />
        <nav aria-label={t('common.navigation')}>
          {nav.map(([to, key, Icon]) => (
            <Link key={to} to={to} activeOptions={{ exact: to === '/' }}>
              <Icon aria-hidden />
              {t(key)}
            </Link>
          ))}
        </nav>
      </aside>
      <main tabIndex={-1}>
        {path === '/' && <Brand />}
        <Outlet />
      </main>
    </div>
  )
}
export function Placeholder({ title }: { title: MessageKey }) {
  const { t } = useI18n()
  return (
    <>
      <h1>{t(title)}</h1>
      <Link to="/">{t('home.title')}</Link>
    </>
  )
}
