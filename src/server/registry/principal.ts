import type { Scope } from '../../shared/scopes'
import type { OperationDef } from './operation'
export interface Principal {
  kind: 'session' | 'pat' | 'oauth'
  id: string
  scopes: ReadonlySet<Scope>
}
export function owner(p: Principal) {
  return `${p.kind}:${p.id}`
}
export function allows(p: Principal, op: Pick<OperationDef, 'id' | 'scope'>) {
  const allowed = (scope: Scope) =>
    p.scopes.has(scope) && (scope !== 'transfer.direct' || p.kind === 'pat')
  if (op.scope === 'job') return allowed('drive.write') || allowed('share') || allowed('ai')
  return op.id === 'account.status' ? [...p.scopes].some(allowed) : allowed(op.scope)
}
