import { createFileRoute } from '@tanstack/react-router'
import { records, Transfers, selectedRecord, Selected } from '@/components/transfers'
import { useI18n } from '@/i18n'
export const Route = createFileRoute('/transfers')({
  validateSearch: (query: Record<string, unknown>): { id?: string } =>
    typeof query.id === 'string' && /^[a-f\d-]{36}$/i.test(query.id) ? { id: query.id } : {},
  loaderDeps: ({ search }) => search,
  loader: ({ context: c, deps }) =>
    deps.id
      ? c.queryClient.prefetchQuery(selectedRecord(deps.id))
      : c.queryClient.prefetchInfiniteQuery(records(20)),
  component: Page,
})
function Page() {
  const { id } = Route.useSearch()
  return (
    <>
      <h1>{useI18n().t('transfers.title')}</h1>
      {id ? <Selected id={id} /> : <Transfers />}
    </>
  )
}
