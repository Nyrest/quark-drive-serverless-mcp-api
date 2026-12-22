export function parseKeys(source: string) {
  const get = (field: string) => {
    const matches = source.matchAll(
      new RegExp(`(?:^|[^\\w$])["\\x27]?${field}["\\x27]?\\s*:\\s*(["\\x27])([^"\\x27]*)\\1`, 'g'),
    )
    const value = matches.next().value?.[2]
    if (!matches.next().done || !value || !/^[!-~]+$/.test(value) || value.includes('\\'))
      throw Error('Invalid app identifier')
    return value
  }
  const signKey = get('signKey')
  if (signKey.length !== 32) throw Error('Invalid key length')
  return { clientId: get('clientId'), signKey }
}
