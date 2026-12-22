import { AppError } from '../../shared/errors'
export type FetcherFn = (url: URL, init: RequestInit) => Promise<Response>
export function quarkHost(host: string) {
  return host === 'quark.cn' || host.endsWith('.quark.cn')
}
// Quark keeps large uploads in its own Aliyun OSS buckets. These requests carry only a
// signature for one part. Downloads carry account headers, so they never use this rule.
export function uploadHost(host: string) {
  return /^ccp-[a-z0-9-]+-\d+\.oss-[a-z0-9-]+\.aliyuncs\.com$/.test(host)
}
export async function allowedUrl(url: URL, db?: D1Database, upload = false) {
  const host = url.hostname
  if (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    !host.startsWith('[') &&
    !/^[0-9.]+$/.test(host) &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)
  ) {
    if (
      quarkHost(host) ||
      (upload && uploadHost(host)) ||
      (await db?.prepare('SELECT host FROM approved_hosts WHERE host=?').bind(host).first())
    )
      return
  }
  throw new AppError('storage_host_unapproved', host)
}
export async function restrictedFetch(
  url: URL,
  init: RequestInit = {},
  db?: D1Database,
  send: FetcherFn = fetch,
  upload = false,
) {
  const headers = new Headers(init.headers)
  for (let hop = 0; hop <= 4; hop++) {
    await allowedUrl(url, db, upload)
    const response = await send(url, { ...init, headers: new Headers(headers), redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location || init.body) break
    const next = new URL(location, url)
    if (next.origin !== url.origin) {
      const keep = ['accept', 'accept-encoding']
      if (headers.has('range') && headers.has('if-range')) keep.push('range', 'if-range')
      for (const k of [...headers.keys()]) if (!keep.includes(k)) headers.delete(k)
    }
    url = next
  }
  throw new AppError('upstream')
}
export async function bounded(response: Response | Request, limit: number) {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel()
      throw new AppError('too_large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}
