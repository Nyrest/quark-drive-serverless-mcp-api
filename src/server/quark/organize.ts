import type { QuarkGateway, Envelope } from './gateway'
import type { Row } from './files'
export type ResponseBody = Envelope<Row> & {
  code?: number
  msg?: string
  hint?: string
}
export function diagnostic(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  return /https?:|[\r\n]|bearer\s|qdm_|authorization|x-pan-|(?:token|signature|auth_key|password|passcode|pwd|cookie|expires|secret|ticket|session|credential)\s*[:=]/i.test(
    value,
  )
    ? '[redacted]'
    : value.slice(0, 512)
}
export function details(res: ResponseBody, api_path?: string) {
  return {
    source: business(res) === undefined ? 'local' : 'server',
    api_path,
    req_id: diagnostic(res.req_id ?? res.reqId),
    msg: diagnostic(res.error_info || res.msg || res.agent_msg || res.errorInfo),
    hint: diagnostic(res.hint ?? res.data?.hint),
  }
}
export function business(response: ResponseBody) {
  return response.errno ?? response.code ?? (response.status === 0 ? 0 : undefined)
}
export const routes = {
  CREATE: '/open/v1/dir/batch',
  MOVE: '/open/v1/file/move',
  query: '/open/v1/task/query',
  summary: '/open/v1/file/batch/result',
}
export async function send(
  q: QuarkGateway,
  accountKey: string,
  route: keyof typeof routes,
  body: Row,
): Promise<ResponseBody> {
  return (
    await q.request<Row>({
      method: 'POST',
      path: routes[route],
      queryMode: 'organize',
      body,
      accountKey,
      transportRetry: route === 'query' || route === 'summary',
    })
  ).body
}
export async function info(
  q: QuarkGateway,
  accountKey: string,
  fid: string,
): Promise<ResponseBody> {
  return (
    await q.request<Row>({
      method: 'GET',
      path: '/open/v1/file/info',
      query: { fid, fetch_full_path: 1 },
      accountKey,
    })
  ).body
}
