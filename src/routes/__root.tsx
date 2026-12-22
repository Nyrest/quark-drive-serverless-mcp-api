import { favicon } from '@/components/brand'
import touchIcon from '@/assets/touch-icon.png?no-inline'
import { createRootRouteWithContext, redirect, HeadContent, Scripts } from '@tanstack/react-router'
import { createIsomorphicFn, createServerFn } from '@tanstack/react-start'
import { getRequest, getRequestHeaders } from '@tanstack/react-start/server'
import type { QueryClient } from '@tanstack/react-query'
import { preferences } from '../i18n/preferences'
import { LocaleContext } from '../i18n'
import { getSession } from '@/server/functions/session'
import { getSetupState } from '@/server/functions/setup'
import { safeReturn } from '@/lib/return'
import { Shell, Placeholder } from '../components/shell'
import { TooltipProvider } from '../components/ui/tooltip'
import { Toaster } from '../components/ui/sonner'
import '../styles/app.css'
const rawSearch = createIsomorphicFn()
  .server(() => new URL(getRequest().url).search)
  .client(() => window.location.search)
const prefs = createServerFn({ method: 'GET' }).handler(() => preferences(getRequestHeaders()))
export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    links: [
      { rel: 'icon', href: favicon },
      { rel: 'apple-touch-icon', href: touchIcon },
    ],
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'Quark Drive MCP' },
    ],
  }),
  beforeLoad: async ({ location }) => {
    const { installed, origin } = await getSetupState()
    const session = installed ? await getSession() : null
    const path = location.pathname
    if (!installed && path !== '/setup') throw redirect({ to: '/setup' })
    if (installed && !session && path !== '/login') {
      const back = safeReturn(path + (path === '/consent' ? rawSearch() : location.searchStr))
      throw redirect({ href: `/login?returnTo=${encodeURIComponent(back)}` })
    }
    if (session && (path === '/setup' || path === '/login')) {
      const params = new URLSearchParams(location.searchStr)
      throw redirect({
        href: params.has('client_id')
          ? `/consent${rawSearch()}`
          : safeReturn(params.get('returnTo')),
      })
    }
    return { origin, session }
  },
  loader: () => prefs(),
  component: Root,
  notFoundComponent: () => <Placeholder title="errors.notFound" />,
})
function Root() {
  const pref = Route.useLoaderData()
  return (
    <html lang={pref.locale === 'zh' ? 'zh-CN' : 'en'} data-theme={pref.theme}>
      <head>
        <HeadContent />
      </head>
      <body>
        <LocaleContext.Provider value={pref}>
          <TooltipProvider>
            <Shell />
            <Toaster />
          </TooltipProvider>
        </LocaleContext.Provider>
        <Scripts />
      </body>
    </html>
  )
}
