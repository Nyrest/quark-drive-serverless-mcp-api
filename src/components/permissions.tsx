import { Check } from 'lucide-react'
import { useI18n } from '@/i18n'
import { isScope } from '@/shared/scopes'
export function usePermission() {
  const { t } = useI18n()
  return (name: string) => {
    if (!isScope(name) && name !== 'offline_access') return t('common.unknown')
    const [allow, limit] = t(`apps.${name}`).split('|')
    return (
      <span>
        {allow}
        <small>{limit}</small>
      </span>
    )
  }
}
export function Permissions({ scopes }: { scopes: string[] }) {
  const explain = usePermission()
  return (
    <ul className="rows">
      {scopes.map((scope) => (
        <li className="choice" key={scope}>
          <Check className="live shrink-0" aria-hidden />
          <div>{explain(scope)}</div>
        </li>
      ))}
    </ul>
  )
}
