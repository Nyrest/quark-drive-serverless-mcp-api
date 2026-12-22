import { createHash } from 'node:crypto'
import type { FetcherFn } from '../../../src/server/quark/hosts'
export const dummy = { clientId: 'test-client', signKey: 'x'.repeat(32), version: '1.2.3' }
export function fakeQuark(...script: Response[]) {
  const calls: { url: URL; headers: Headers; body: unknown }[] = []
  const send: FetcherFn = async (url, init) => {
    const headers = new Headers(init.headers)
    if (url.hostname === 'open-api-drive.quark.cn') {
      const tm = headers.get('x-pan-tm')
      const expected = createHash('sha256')
        .update(`${init.method}&${url.pathname}&${tm}&${dummy.signKey}`)
        .digest('hex')
      if (
        !tm ||
        headers.get('x-pan-token') !== expected ||
        headers.get('x-pan-client-id') !== dummy.clientId
      )
        throw Error('Unexpected signature')
    } else if (!['drive-pc.quark.cn', 'api-album.quark.cn'].includes(url.hostname))
      throw Error('Unexpected destination')
    calls.push({ url, headers, body: init.body })
    const next = script.shift()
    if (!next) throw Error('Unexpected request')
    return next
  }
  return { calls, send }
}
