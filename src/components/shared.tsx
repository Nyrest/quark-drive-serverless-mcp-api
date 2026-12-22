import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useState, useEffect, useRef, useId, type ReactNode } from 'react'
import { Copy } from 'lucide-react'
import { useI18n, type MessageKey } from '@/i18n'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Skeleton } from './ui/skeleton'
import { FormError } from './ui/form-error'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from './ui/dialog'
export function useNow(ms = 1000) {
  const [now, set] = useState<number>()
  useEffect(() => {
    set(Date.now())
    const id = setInterval(() => set(Date.now()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}
export function Relative({ at, label }: { at: number; label?: MessageKey }) {
  const { lang, date, t } = useI18n(),
    now = useNow(15000)
  const delta = (at - (now ?? at)) / 1000
  const [unit, step] =
    Math.abs(delta) < 60
      ? (['second', 1] as const)
      : Math.abs(delta) < 3600
        ? (['minute', 60] as const)
        : Math.abs(delta) < 86400
          ? (['hour', 3600] as const)
          : (['day', 86400] as const)
  const time = !now
    ? date(at)
    : Math.abs(delta) < 60
      ? t('common.justNow')
      : new Intl.RelativeTimeFormat(lang).format(Math.trunc(delta / step), unit)
  return (
    <time title={date(at)} dateTime={new Date(at).toISOString()}>
      {label ? t(label, { time }) : time}
    </time>
  )
}
export function Region<T>({
  q,
  children,
  error = 'common.error',
}: {
  q: Pick<UseQueryResult<T>, 'data' | 'isError' | 'refetch' | 'dataUpdatedAt' | 'isFetching'>
  children: (data: T) => ReactNode
  error?: MessageKey
}) {
  const { t } = useI18n()
  return (
    <>
      {q.isError && (
        <div className="row" role="alert">
          {q.data !== undefined ? <Relative at={q.dataUpdatedAt} label="common.stale" /> : t(error)}
          <Button variant="outline" disabled={q.isFetching} onClick={() => q.refetch()}>
            {t('common.retry')}
          </Button>
        </div>
      )}
      {q.data !== undefined
        ? children(q.data)
        : !q.isError && <Skeleton className="loading" aria-label={t('common.loading')} />}
    </>
  )
}
export function useAction(
  fn: () => Promise<unknown>,
  error: MessageKey = 'common.failed',
  invalidate = true,
) {
  const { t } = useI18n(),
    qc = useQueryClient(),
    id = useId(),
    lock = useRef(false)
  const m = useMutation({
    mutationFn: async () => {
      await fn()
    },
    gcTime: 0,
    onSuccess: async () => {
      if (invalidate) await qc.invalidateQueries()
    },
    onSettled: () => {
      lock.current = false
    },
  })
  return {
    run: () => {
      if (!lock.current) {
        lock.current = true
        m.mutate()
      }
    },
    busy: m.isPending,
    success: m.isSuccess,
    reset: m.reset,
    failed: m.isError,
    alert: <FormError id={id} message={m.isError ? t(error) : undefined} />,
    props: { disabled: m.isPending, 'aria-busy': m.isPending },
  }
}
export function CopyValue({ value, sentence = false }: { value: string; sentence?: boolean }) {
  const { t } = useI18n()
  const a = useAction(() => navigator.clipboard.writeText(value), 'common.copyError', false)
  return (
    <div className={value.includes('\n') ? 'well multi' : 'well'}>
      {sentence ? <span>{value}</span> : <code>{value}</code>}
      <Button type="button" variant="outline" {...a.props} onClick={a.run}>
        <Copy aria-hidden />
        {t(a.success ? 'common.copied' : 'common.copy')}
      </Button>
      {a.alert}
    </div>
  )
}
export function Confirm({
  label,
  description,
  action,
  match,
  secondary,
  disabled,
  fromMenu,
}: {
  label: string
  description: string
  action: () => Promise<unknown>
  match?: string
  secondary?: boolean
  disabled?: boolean
  fromMenu?: () => void
}) {
  const { t } = useI18n(),
    [open, set] = useState(!!fromMenu),
    [typed, type] = useState('')
  const a = useAction(async () => {
    await action()
    set(false)
  })
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!a.busy) {
          set(v)
          type('')
          a.reset()
        }
      }}
    >
      {!fromMenu && (
        <DialogTrigger asChild>
          <Button disabled={disabled} variant={secondary ? 'outline' : 'destructive'}>
            {label}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={(e) => {
          if (fromMenu) {
            e.preventDefault()
            fromMenu()
          }
        }}
      >
        <DialogTitle>{label}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        {match && (
          <label htmlFor="field-0">
            {t('settings.type', { name: match })}
            <Input
              id="field-0"
              autoComplete="off"
              value={typed}
              onChange={(e) => type(e.target.value)}
            />
          </label>
        )}
        {a.alert}
        <div className="actions confirmations">
          <Button variant="outline" disabled={a.busy} onClick={() => set(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            {...a.props}
            disabled={a.busy || (!!match && match !== typed)}
            onClick={a.run}
          >
            {label}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
export function Password({
  label,
  name,
  fresh = false,
}: {
  label: string
  name: string
  fresh?: boolean
}) {
  const { t } = useI18n(),
    id = useId(),
    [show, set] = useState(false)
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <div className="password">
        <Input
          id={id}
          name={name}
          required
          type={show ? 'text' : 'password'}
          minLength={fresh ? 12 : 1}
          maxLength={128}
          autoComplete={fresh ? 'new-password' : 'current-password'}
        />
        <Button type="button" variant="ghost" aria-controls={id} onClick={() => set(!show)}>
          {t(show ? 'common.hide' : 'common.show')}
        </Button>
      </div>
      {fresh && <small>{t('auth.hint')}</small>}
    </div>
  )
}
