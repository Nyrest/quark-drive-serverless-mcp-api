import type { QuarkGateway } from './gateway'
import type { Row } from './files'
export type Action =
  | { kind: 'start'; query: string }
  | { kind: 'poll'; task_id: string; cursor: number }
  | { kind: 'confirm'; task_id: string; mode: 'copy' | 'move' }
export async function albumRequest(q: QuarkGateway, accountKey: string, a: Action) {
  const path = `/open/v1/assistant/file_organize${a.kind === 'start' ? '' : a.kind === 'poll' ? '/pull_result' : '/confirm'}`
  const body =
    a.kind === 'start'
      ? { query: a.query, support_confirm: '1' }
      : a.kind === 'poll'
        ? {
            get_process_msg: true,
            ...(a.cursor ? { process_msg_last_time: a.cursor } : {}),
            task_id: a.task_id,
          }
        : { task_id: a.task_id, organize_way: a.mode }
  return (await q.request<Row>({ path, method: 'POST', body, accountKey, transportRetry: false }))
    .body
}
