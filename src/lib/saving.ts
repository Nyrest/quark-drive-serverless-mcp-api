export function savingState(
  item: { direction: string; status: string; updatedAt: number; size: number; transferred: number },
  now: number | undefined,
) {
  const saving = item.direction === 'download' && item.status === 'publishing'
  const interrupted = saving && now !== undefined && now - item.updatedAt >= 600000
  return { saving, interrupted, bytes: saving ? item.size : item.transferred }
}
export function transferError(code?: string) {
  return code === 'transfer_cancelled' || code === 'transfer_finishing' ? code : undefined
}
