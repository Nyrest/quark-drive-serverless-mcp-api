import { ChevronDown } from 'lucide-react'
import { createFileRoute, useLocation } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, useEffect } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Link2, Check, Smartphone } from 'lucide-react'
import { Line } from '@/components/line'
import { Region, useAction, useNow } from '@/components/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'
import { health, needsReconnect } from '@/lib/data'
import {
  connectionStatus,
  submitConnectionCode,
  startConnection,
  cancelConnection,
} from '@/server/functions/connection'
export const Route = createFileRoute('/connect')({
  loader: ({ context: c }) => c.queryClient.prefetchQuery(health),
  component: Connect,
})
function Connect() {
  const { t } = useI18n(),
    q = useQuery(health)
  const requested = useLocation({
    select: (location) => new URLSearchParams(location.searchStr).get('renew'),
  })
  const forceRenewal = requested !== null && requested === String(q.data?.generation)
  return (
    <>
      <h1>
        {t(needsReconnect(q.data?.phase) || forceRenewal ? 'common.reconnect' : 'connect.title')}
      </h1>
      <section className="binding">
        <Region q={q}>
          {(s) =>
            s.phase === 'connected' && !forceRenewal ? (
              <Success />
            ) : (
              <Binding key={s.generation} reconnect={needsReconnect(s.phase) || forceRenewal} />
            )
          }
        </Region>
      </section>
    </>
  )
}
function Success() {
  const { t } = useI18n()
  return (
    <div className="stack">
      <p role="status" className="live">
        {t('common.connected')}
      </p>
      <Button asChild>
        <a href="/apps">{t('apps.guide')}</a>
      </Button>
    </div>
  )
}
function Binding({ reconnect }: { reconnect: boolean }) {
  const { t, number } = useI18n(),
    qc = useQueryClient(),
    [code, set] = useState(''),
    now = useNow()
  const key = ['binding']
  const q = useQuery({
    queryKey: key,
    queryFn: () => connectionStatus(),
    retry: false,
    enabled: !!now && document.visibilityState === 'visible',
    gcTime: 0,
    refetchInterval: (q) =>
      ['waiting', 'requesting', 'exchanging'].includes(q.state.data?.phase ?? '') ? 2000 : false,
  })
  const save = async (fn: typeof startConnection | (() => ReturnType<typeof startConnection>)) => {
    await qc.cancelQueries({ queryKey: key })
    const data = await fn()
    qc.setQueryData(key, data)
    if (data.phase === 'connected') await qc.invalidateQueries({ queryKey: health.queryKey })
  }
  const start = useAction(() => save(startConnection), 'connect.session', false)
  const manual = useAction(
    () => save(() => submitConnectionCode({ data: { code } })),
    'common.failed',
    false,
  )
  const cancel = useAction(() => save(cancelConnection), 'common.failed', false)
  const phase = q.data?.phase
  const begin = start.run,
    busy = start.busy || manual.busy || cancel.busy
  const auto = phase === 'idle' || (reconnect && phase === 'connected')
  const [begun, mark] = useState(false)
  useEffect(() => {
    if (auto && !begun && !busy) {
      mark(true)
      begin()
    }
  }, [auto, begun, busy, begin])
  return (
    <>
      {q.isError && !q.data && (
        <Button variant="outline" {...start.props} onClick={start.run}>
          {t('connect.new')}
        </Button>
      )}
      <Region q={q} error="connect.session">
        {(b) => {
          const p = auto && (!begun || busy || start.failed) ? 'requesting' : b.phase
          const elapsed = Math.max(0, Math.floor(((now ?? 0) - (b.startedAt ?? 0)) / 1000))
          const done = p === 'connected',
            approved = done || p === 'exchanging',
            waiting = p === 'waiting',
            bad = p === 'failed' || p === 'expired'
          const qr = b.pageUrl && (
            <QRCodeSVG
              className="qr"
              value={b.pageUrl}
              size={232}
              marginSize={4}
              role="img"
              title={t('connect.qr')}
              aria-label={t('connect.qr')}
            />
          )
          const body = (
            <div className="stack">
              <p role="status" className={bad ? 'danger' : 'muted'}>
                {done
                  ? t('common.connected')
                  : t(`connect.${p}`, {
                      seconds: number(
                        Math.max(0, Math.floor(((now ?? 0) - (b.startedAt ?? 0)) / 1000)),
                      ),
                      code: b.upstreamCode ?? b.error ?? '—',
                    })}
              </p>
              {done && (
                <Button asChild>
                  <a href="/apps">{t('apps.guide')}</a>
                </Button>
              )}
              {waiting && b.pageUrl && (
                <>
                  {waiting && elapsed >= 10 && (
                    <small>{t('connect.seconds', { seconds: number(elapsed) })}</small>
                  )}
                  <p className="desktop-qr">{t('connect.scan')}</p>
                  <div className="desktop-qr">{qr}</div>
                  <div className="actions">
                    <Button asChild>
                      <a target="_blank" rel="noreferrer" href={b.pageUrl}>
                        {t('connect.open')}
                      </a>
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={cancel.run}>
                      {t('common.cancel')}
                    </Button>
                  </div>
                  <details className="phone-qr">
                    <summary>
                      {t('connect.showQr')}
                      <ChevronDown aria-hidden />
                    </summary>
                    {qr}
                  </details>
                </>
              )}
              {(bad || start.failed || (auto && begun && !busy && !done)) && (
                <Button {...start.props} onClick={start.run}>
                  {t(p === 'expired' ? 'connect.new' : 'common.retry')}
                </Button>
              )}
              {start.alert}
              {cancel.alert}
              {!approved && (
                <details>
                  <summary>
                    {t('connect.trouble')}
                    <ChevronDown aria-hidden />
                  </summary>
                  <details>
                    <summary>
                      {t('connect.manual')}
                      <ChevronDown aria-hidden />
                    </summary>
                    <form
                      className="stack"
                      onSubmit={(e) => {
                        e.preventDefault()
                        manual.run()
                      }}
                    >
                      <label htmlFor="field-2">
                        {t('connect.code')}
                        <Input
                          id="field-2"
                          required
                          maxLength={4096}
                          autoComplete="off"
                          value={code}
                          onChange={(e) => set(e.target.value)}
                        />
                      </label>
                      {manual.alert}
                      <Button variant="outline" {...manual.props} disabled={busy}>
                        {t('connect.finish')}
                      </Button>
                    </form>
                  </details>
                </details>
              )}
            </div>
          )
          return (
            <Line
              vertical
              stops={[
                {
                  body: !approved && !waiting && body,
                  title: t('connect.link'),
                  detail: '',
                  icon: Link2,
                  state: p === 'requesting' ? 'current' : bad ? 'broken' : 'live',
                },
                {
                  body: waiting && body,
                  title: t('connect.approve'),
                  detail: '',
                  icon: Smartphone,
                  state: approved ? 'live' : waiting ? 'current' : 'off',
                },
                {
                  body: approved && body,
                  title: t('connect.finish'),
                  detail: '',
                  icon: Check,
                  state: done ? 'live' : approved ? 'current' : 'off',
                },
              ]}
            />
          )
        }}
      </Region>
    </>
  )
}
