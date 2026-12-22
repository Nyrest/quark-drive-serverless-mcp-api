import type { ComponentType, ReactNode } from 'react'
import { CircleAlert } from 'lucide-react'
export type Stop = {
  body?: ReactNode
  title: string
  detail: string
  state: 'live' | 'broken' | 'off' | 'current'
  href?: string
  icon: ComponentType
}
export function Line({ stops, vertical = false }: { stops: Stop[]; vertical?: boolean }) {
  return (
    <ol className={vertical ? 'station-line vertical' : 'station-line'}>
      {stops.map(({ title, detail, state, href, icon: Icon, body }, i) => {
        const segment = vertical ? state : i === 0 ? state : stops[i + 1]?.state
        const content = (
          <>
            <span className="station-symbol">
              <Icon />
            </span>
            <span className="station-name">{title}</span>
            <span className="station-detail">{detail}</span>
          </>
        )
        return (
          <li key={title} data-state={state} data-expanded={!!body}>
            {i < stops.length - 1 && (
              <div className="track" data-state={segment} aria-hidden="true">
                <span className="coil" />
                {segment === 'broken' && <CircleAlert />}
              </div>
            )}
            {href ? (
              <a href={href} className="station">
                {content}
              </a>
            ) : (
              <span className="station" aria-current={state === 'current' ? 'step' : undefined}>
                {content}
              </span>
            )}
            {body}
          </li>
        )
      })}
    </ol>
  )
}
export function Thin({ value, max, label }: { value: number; max: number; label: string }) {
  const width = Math.min(100, Math.max(0, max ? (value / max) * 100 : 0))
  return (
    <svg className="thin" role="img" aria-label={label} width="100%">
      <title>{label}</title>
      <rect width="100%" height="100%" />
      <rect width={`${width}%`} height="100%" />
    </svg>
  )
}
