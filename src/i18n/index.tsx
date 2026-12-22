import encommon from './en/common'
import enauth from './en/auth'
import enhome from './en/home'
import enconnect from './en/connect'
import entransfers from './en/transfers'
import enapps from './en/apps'
import ensettings from './en/settings'
import enerrors from './en/errors'
import zhcommon from './zh/common'
import zhauth from './zh/auth'
import zhhome from './zh/home'
import zhconnect from './zh/connect'
import zhtransfers from './zh/transfers'
import zhapps from './zh/apps'
import zhsettings from './zh/settings'
import zherrors from './zh/errors'

import { fileSize } from '../lib/size'
import { createContext, useContext, useSyncExternalStore } from 'react'
import type { Preferences } from './preferences'
const en = {
  common: encommon,
  auth: enauth,
  home: enhome,
  connect: enconnect,
  transfers: entransfers,
  apps: enapps,
  settings: ensettings,
  errors: enerrors,
}
const zh: typeof en = {
  common: zhcommon,
  auth: zhauth,
  home: zhhome,
  connect: zhconnect,
  transfers: zhtransfers,
  apps: zhapps,
  settings: zhsettings,
  errors: zherrors,
}
export const messages = { en, zh }
type Area = keyof typeof en
export type MessageKey = { [A in Area]: `${A}.${keyof (typeof en)[A] & string}` }[Area]
export const LocaleContext = createContext<Preferences>({
  language: 'auto',
  theme: 'system',
  locale: 'en',
})
const subscribe = () => () => {}
export function useI18n() {
  const client = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
  const prefs = useContext(LocaleContext)
  const lang = prefs.locale === 'zh' ? 'zh-CN' : 'en'
  const t = (key: MessageKey, values: Record<string, string | number> = {}) => {
    const [area, name] = [key.slice(0, key.indexOf('.')), key.slice(key.indexOf('.') + 1)]
    const items: Record<string, string> = messages[prefs.locale][area as Area]
    return items[name].replace(/\{(\w+)\}/g, (_, key) => String(values[key]))
  }
  return {
    ...prefs,
    t,
    lang,
    number: (n: number) => new Intl.NumberFormat(lang).format(n),
    size: (n: number) => t('common.size', fileSize(n, lang)),
    exact: (n: number) => t('common.bytes', { n: new Intl.NumberFormat(lang).format(n) }),
    date: (n: number) =>
      client
        ? new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(n)
        : '—',
  }
}
export function CloseLabel() {
  return useI18n().t('common.close')
}
