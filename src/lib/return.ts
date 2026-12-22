export function safeReturn(raw: string | null) {
  if (!raw?.startsWith('/') || raw.startsWith('//') || /[\\\s]/.test(raw)) return '/'
  try {
    const u = new URL(raw, 'https://local.invalid')
    return u.origin === 'https://local.invalid' &&
      /^\/(?:apps(?:\/[a-z-]+)?|settings(?:\/[a-z]+)?|connect|transfers|consent)?$/.test(u.pathname)
      ? u.pathname + u.search
      : '/'
  } catch {
    return '/'
  }
}
