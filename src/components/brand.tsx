import { useI18n } from '@/i18n'
export const mark =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 20" fill="#edf1f6" stroke="#7c89a3" stroke-width="2"><path d="M5 10h26"/><circle cx="5" cy="10" r="4"/><circle cx="31" cy="10" r="4"/><circle cx="18" cy="10" r="5" stroke="#0a7a64" fill="#0a7a64"/></svg>'
export const favicon = `data:image/svg+xml,${encodeURIComponent(mark)}`
export function Brand() {
  return (
    <strong className="brand">
      <img width="36" height="20" src={favicon} alt="" />
      {useI18n().t('common.product')}
    </strong>
  )
}

