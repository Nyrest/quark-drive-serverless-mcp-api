import type { QuarkGateway, Envelope } from './gateway'
import type { Row } from './files'
export type ResponseBody = Envelope<Row> & { code?: number }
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
