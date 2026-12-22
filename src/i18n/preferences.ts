export type Locale = 'en' | 'zh'
export type Theme = 'light' | 'dark' | 'system'
export interface Preferences {
  locale: Locale
  language: Locale | 'auto'
  theme: Theme
}
export function detect(value: string): Locale {
  const sorted = value
    .toLowerCase()
    .split(',')
    .map((item) => {
      const [tag, quality] = item.trim().split(/\s*;\s*q=/)
      return { tag, q: Number(quality ?? 1) }
    })
    .filter((x) => x.q > 0 && x.q <= 1)
    .sort((a, b) => b.q - a.q)
  for (const { tag } of sorted) {
    if (/^zh(?:-hans)?(?:-cn|-sg|-my)?$/.test(tag)) return 'zh'
    if (/^en(?:-|$)/.test(tag)) return 'en'
  }
  return 'en'
}
export function preferences(headers: Headers): Preferences {
  const cookies = Object.fromEntries(
    (headers.get('cookie') ?? '').split(';').map((x) => x.trim().split('=')),
  )
  const language = cookies.locale === 'en' || cookies.locale === 'zh' ? cookies.locale : 'auto'
  const theme = cookies.theme === 'light' || cookies.theme === 'dark' ? cookies.theme : 'system'
  return {
    language,
    theme,
    locale: language === 'auto' ? detect(headers.get('accept-language') ?? '') : language,
  }
}
