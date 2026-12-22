import { infiniteQueryOptions, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { ArrowUp, ArrowDown, Ellipsis } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from './ui/dropdown-menu'
import { useI18n } from '@/i18n'
import { listTransfers, changeTransfer, getTransfer } from '@/server/functions/transfers'
import { Button } from './ui/button'
import { savingState, transferError } from '@/lib/saving'
import { TransfersGlyph } from './glyphs'
import { Thin } from './line'
import { Region, Confirm, useAction, useNow, CopyValue } from './shared'
export function records(limit: number) {
  return infiniteQueryOptions({
    queryKey: ['transfers', limit],
    queryFn: ({ pageParam }) => listTransfers({ data: { cursor: pageParam, limit } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
    refetchInterval: 8000,
    staleTime: 4000,
  })
}
type Item = Awaited<ReturnType<typeof listTransfers>>['data']['items'][number]
function group(item: Item) {
  return ['success', 'completed', 'skipped', 'cancelled'].includes(item.status)
    ? 'finished'
    : item.status === 'failed'
      ? 'failed'
      : 'active'
}
export const selectedRecord = (id: string) => ({
  queryKey: ['transfers', id],
  queryFn: () => getTransfer({ data: { id } }),
  retry: false,
  refetchInterval: 8000,
})
export function Selected({ id }: { id: string }) {
  const q = useQuery(selectedRecord(id)),
    { t } = useI18n(),
    now = useNow(15000)
  return (
    <section className="panel stack">
      <a href="/transfers">{t('home.all')}</a>
      <Region q={q}>
        {(item) => (
          <ul>
            <Row item={item} now={now} selected />
          </ul>
        )}
      </Region>
    </section>
  )
}
function failureReason(item: Item, t: ReturnType<typeof useI18n>['t']) {
  const code = item.errorCode
  switch (code) {
    case '11000':
    case 'reconnect':
      return t('transfers.expired')
    case 'account_changed':
      return t('transfers.changed')
    case 'not_connected':
    case 'disconnected':
      return t('transfers.network')
    case 'storage_host_unapproved':
      return t('transfers.host')
    case 'forbidden':
      return t('transfers.denied')
    case 'rate_limited':
      return t('transfers.limited')
    case 'upstream':
      return t('transfers.upstream')
    default:
      if (item.directory) return t('transfers.folderFailure')
      return code && /^-?\d+$/.test(code)
        ? t('transfers.failedCode', { code })
        : t('transfers.unknownFailure')
  }
}
function Row({ item, now, selected }: { item: Item; now: number | undefined; selected?: boolean }) {
  const { t, size: compact, exact } = useI18n(),
    { id, name, status, size, direction } = item
  const { saving, interrupted, bytes } = savingState(item, now)
  const [issue, setIssue] = useState<{ code: string; existing?: { kind: string; id: string } }>()
  async function change(action: 'resume' | 'cancel' | 'deleteRecord') {
    const r = await changeTransfer({ data: { action, id } })
    if (!r.ok) {
      if (action === 'cancel' && r.code === 'transfer_finishing') {
        setIssue(undefined)
        return
      }
      setIssue(r)
      return
    }
    setIssue(undefined)
    if (action === 'deleteRecord' && selected) location.replace('/transfers')
  }
  const resume = useAction(() => change('resume'))
  const finished = group(item) === 'finished'
  const progress = (format: (n: number) => string) =>
    finished ? format(size) : t('transfers.progress', { value: format(bytes), total: format(size) })
  const label = progress(compact)
  const error = transferError(issue?.code ?? item.errorCode)
  const [confirm, ask] = useState<'cancel' | 'deleteRecord'>()
  const trigger = useRef<HTMLButtonElement>(null)
  const failed = status === 'failed'
  const canResume = (failed || status === 'paused') && !item.directory
  const needsConnection = [
    'reconnect',
    '11000',
    'not_connected',
    'disconnected',
    'account_changed',
  ].includes(item.errorCode ?? '')
  const Icon = direction === 'upload' ? ArrowUp : ArrowDown
  return (
    <li className="transfer" id={`transfer-${id}`}>
      <div className="file">
        <span
          className="charge"
          data-charge={direction === 'upload' ? 'apps' : 'drive'}
          aria-hidden="true"
        >
          <Icon />
        </span>
        <div>
          <strong>{name}</strong>
          {failed && <small className="danger">{failureReason(item, t)}</small>}
          <small>{t(`transfers.${direction}`)}</small>
        </div>
      </div>
      <div className="progress" title={progress(exact)}>
        <Thin value={saving ? 1 : bytes} max={saving ? 1 : size} label={label} />
        <small>{label}</small>
      </div>
      <span className={failed ? 'danger' : finished ? 'live' : ''}>{t(`transfers.${status}`)}</span>
      {(!saving || interrupted) && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              ref={trigger}
              variant="ghost"
              className="more-actions"
              aria-label={t('transfers.actions', { name })}
            >
              <Ellipsis aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            onCloseAutoFocus={(e) => {
              if (confirm) e.preventDefault()
            }}
          >
            {!finished && !saving && (
              <DropdownMenuItem onSelect={() => ask('cancel')}>
                {t('transfers.stop')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem variant="destructive" onSelect={() => ask('deleteRecord')}>
              {t('transfers.remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {confirm && (
        <Confirm
          label={t(confirm === 'cancel' ? 'transfers.stop' : 'transfers.remove')}
          description={t(confirm === 'cancel' ? 'transfers.confirm' : 'transfers.keep', { name })}
          action={() => change(confirm)}
          fromMenu={() => {
            ask(undefined)
            trigger.current?.focus()
          }}
        />
      )}
      {canResume && (
        <div className="recovery">
          {needsConnection ? (
            <a href="/settings/quark">{t('common.reconnect')}</a>
          ) : item.errorCode === 'storage_host_unapproved' ? (
            <a href="/settings/advanced#hosts">{t('settings.hosts')}</a>
          ) : (
            <Button variant="outline" {...resume.props} onClick={resume.run}>
              {t('transfers.resume')}
            </Button>
          )}
          {resume.alert}
        </div>
      )}
      {interrupted && (
        <div className="recovery stack">
          <p>{t('transfers.interrupted')}</p>
          <CopyValue value={`python scripts/quark_drive.py resume ${id}`} />
        </div>
      )}
      {(issue || error) && (
        <div className="recovery" role="alert">
          {error ? t(`transfers.${error}`) : t('common.failed')}
          {issue?.existing?.kind === 'transfer' && (
            <a href={`/transfers?id=${issue.existing.id}`}>{t('transfers.view')}</a>
          )}
        </div>
      )}
      {resume.success && !issue && (
        <p className="recovery" role="status">
          {t('transfers.continue')}
        </p>
      )}
    </li>
  )
}
export function Transfers({ recent = false }: { recent?: boolean }) {
  const { t } = useI18n(),
    [filter, set] = useState('all')
  const now = useNow(15000)
  const q = useInfiniteQuery(records(recent ? 5 : 20))
  if (recent && q.data && !q.isError && !q.data.pages[0].data.items.length) return null
  return (
    <section className="panel stack">
      {recent ? (
        <div className="row">
          <h2>{t('home.recent')}</h2>
          <a href="/transfers">{t('home.all')}</a>
        </div>
      ) : (
        <fieldset className="actions">
          <legend className="sr-only">{t('transfers.filter')}</legend>
          {(['all', 'active', 'finished', 'failed'] as const).map((key) => (
            <Button
              key={key}
              variant="ghost"
              aria-pressed={key === filter}
              onClick={() => set(key)}
            >
              {t(`transfers.${key}`)}
            </Button>
          ))}
        </fieldset>
      )}
      <Region q={q}>
        {(data) => {
          const items = data.pages.flatMap((page) => page.data.items)
          const shown = items.filter((x) => filter === 'all' || filter === group(x))
          return (
            <>
              {!items.length ? (
                <div className="empty">
                  <span className="station-symbol" aria-hidden="true">
                    <TransfersGlyph />
                  </span>
                  <p>{t('transfers.empty')}</p>
                  <div className="actions">
                    <a href="/apps">{t('apps.guide')}</a>
                    <a href="/skill/quark-drive.zip">{t('transfers.python')}</a>
                  </div>
                </div>
              ) : !shown.length ? (
                <p>{t('transfers.none')}</p>
              ) : (
                <ul>
                  {shown.map((item) => (
                    <Row key={item.id} item={item} now={now} />
                  ))}
                </ul>
              )}
              {!recent && q.hasNextPage && (
                <Button variant="outline" disabled={q.isFetching} onClick={() => q.fetchNextPage()}>
                  {t('common.more')}
                </Button>
              )}
            </>
          )
        }}
      </Region>
    </section>
  )
}
