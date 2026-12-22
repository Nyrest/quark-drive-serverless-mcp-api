export const scopes = [
  'drive.read',
  'drive.write',
  'share',
  'transfer',
  'transfer.direct',
  'ai',
  'account.manage',
] as const
export type Scope = (typeof scopes)[number]
export const oauthScopes = scopes.filter((scope) => scope !== 'transfer.direct')
export function isScope(name: string): name is Scope {
  return scopes.some((scope) => scope === name)
}
