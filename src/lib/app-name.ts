// Apps choose their own names, so drop invisible characters and keep the text around them visible.
export function appName(app: { name?: string | null; clientId: string }) {
  const name = (app.name ?? '').replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim()
  const letters = [...(name || app.clientId)]
  return letters.length > 40 ? `${letters.slice(0, 40).join('').trim()}…` : letters.join('')
}
