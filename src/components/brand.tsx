import { useI18n } from '@/i18n'
// Three particles that together read as a Q.
export const mark =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><mask id="q"><path fill="#fff" d="M0 0h64v64H0z"/><circle cx="49" cy="49" r="16.5"/></mask><circle mask="url(#q)" cx="28" cy="28" r="26" fill="#2f55ff"/><circle cx="28" cy="28" r="11" fill="#ffc93c"/><circle cx="49" cy="49" r="12.5" fill="#ff6b52"/></svg>'
export const favicon = `data:image/svg+xml,${encodeURIComponent(mark)}`
export function Brand() {
  return (
    <strong className="brand">
      <img width="36" height="36" src={favicon} alt="" />
      {useI18n().t('common.product')}
    </strong>
  )
}
// Signed-out pages: the logo as a poster, larger than its frame.
export function Poster() {
  return (
    <div className="poster" aria-hidden="true">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="29" cy="29" r="16" fill="none" stroke="#fff" strokeWidth="11" />
        <circle cx="29" cy="29" r="5.5" fill="#ffc93c" />
        <g className="orbit">
          <circle cx="45" cy="45" r="8.5" fill="#2541e8" />
          <circle cx="45" cy="45" r="6.5" fill="#ff6b52" />
        </g>
      </svg>
    </div>
  )
}
