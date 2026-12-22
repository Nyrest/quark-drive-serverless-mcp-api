const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const
export function fileSize(bytes: number, lang: string) {
  let amount = bytes,
    unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit++
  }
  const value = new Intl.NumberFormat(lang, {
    maximumSignificantDigits: amount < 10 ? 2 : 3,
  }).format(amount)
  return { value, unit: units[unit] }
}
