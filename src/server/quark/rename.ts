import type { Row } from './files'
import type { QuarkGateway } from './gateway'
export interface Item {
  fid: string
  old_name: string
  new_name: string
}
export async function renameRequest(
  q: QuarkGateway,
  accountKey: string,
  batch_id: string,
  taskId: string | undefined,
  items?: Item[],
) {
  const body = taskId
    ? { task_id: taskId }
    : items
      ? {
          batch_id,
          operation: 'RENAME',
          rename_list: items.map(({ fid, old_name, new_name }) => ({
            fid,
            file_name: new_name,
            origin_file_name: old_name,
          })),
        }
      : { batch_id, operation: 'REVERT' }
  return (
    await q.request<Row>({
      method: 'POST',
      path: taskId ? '/open/v1/task/query' : '/open/v1/file/rename/batch',
      body,
      accountKey,
      transportRetry: !!taskId,
    })
  ).body
}
