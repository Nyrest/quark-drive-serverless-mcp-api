import type { Scope } from '../../shared/scopes'
import type { OperationDef } from './operation'
export interface Principal {
  kind: 'session' | 'pat' | 'oauth'
  id: string
  scopes: ReadonlySet<Scope>
  // A paired local script. It moves files for its app and cannot pair another script.
  script?: true
}
// Usable with any permission.
export const openOperations: ReadonlySet<string> = new Set(['account.status', 'guide.get'])
export function owner(p: Principal) {
  return `${p.kind}:${p.id}`
}
export function allows(p: Principal, op: Pick<OperationDef, 'id' | 'scope'>) {
  const allowed = (scope: Scope) =>
    p.scopes.has(scope) && (scope !== 'transfer.direct' || p.kind === 'pat')
  if (p.script && op.id === 'transfer.pair_script') return false
  if (op.scope === 'job') return allowed('drive.write') || allowed('share') || allowed('ai')
  return openOperations.has(op.id) ? [...p.scopes].some(allowed) : allowed(op.scope)
}
