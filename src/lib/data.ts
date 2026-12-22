import { queryOptions } from '@tanstack/react-query'
import { connectionHealth, getAccountInfo } from '@/server/functions/connection'
import { getApps } from '@/server/functions/apps'
export function resource<T>(key: string, read: () => Promise<T>, interval: number | false = false) {
  return queryOptions({
    queryKey: [key],
    queryFn: () => read(),
    retry: false,
    staleTime: 5000,
    refetchInterval: interval,
  })
}
export const health = resource('health', connectionHealth, 15000)
export const apps = resource('apps', getApps, 30000)
export function account(generation: number) {
  return resource(`account-${generation}`, getAccountInfo)
}
export const guidance = 'quark-skipped'

export function needsReconnect(phase?: string) {
  return phase === 'reauthorize' || phase === 'expired'
}
