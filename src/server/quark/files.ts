import { AppError, errors } from '../../shared/errors'
import { requireData } from './envelope'
import type { QuarkGateway } from './gateway'
export type Row = Record<string, unknown>
export async function fileRequest<T>(action: string, recovery: string, run: () => Promise<T>) {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'upstream') throw error
    const message = error.message
    throw new AppError(
      'upstream',
      message !== 'Quark rejected the request.' && message !== errors.upstream[1]
        ? message
        : action,
      { ...error.options, recovery },
    )
  }
}
export function filesApi(q: QuarkGateway, accountKey: string) {
  const post = (path: string, body: Row, transportRetry = false) =>
    q.request<Row>({ method: 'POST', path, body, accountKey, queryMode: 'file', transportRetry })
  return {
    list: (parent_fid: string, size: number, query_cursor?: Row) =>
      post(
        '/open/v1/file/list',
        { parent_fid, sort: 'updated_at:desc', size, ...(query_cursor && { query_cursor }) },
        true,
      ),
    search: (
      keyword: string,
      size: number,
      search_type: string,
      page: number,
      parent_fid?: string,
      search_id?: string,
    ) =>
      post(
        '/agent/v1/file/search',
        {
          keyword,
          size,
          search_type,
          page,
          ...(parent_fid && { parent_fid }),
          use_search_id: true,
          ...(search_id && { search_id }),
        },
        true,
      ),
    info: async (fid: string) =>
      fileRequest(
        'Could not read file details.',
        'Check the file ID and access to its folder.',
        async () =>
          requireData(
            await q.request<Row>({
              method: 'GET',
              path: '/open/v1/file/info',
              accountKey,
              query: { fid, fetch_full_path: 1 },
            }),
          ),
      ),
    create: async (dir_path: string, pdir_fid?: string) =>
      fileRequest(
        'Could not create the folder.',
        'Check the folder name and parent folder.',
        async () =>
          requireData(await post('/open/v1/dir', { dir_path, ...(pdir_fid && { pdir_fid }) })),
      ),
    move: async (fid_list: string[], to_pdir_fid: string) =>
      fileRequest(
        'Could not move the files.',
        'Check the source files and destination folder before retrying.',
        async () =>
          requireData(await post('/open/v1/file/move', { fid_list, to_pdir_fid, action_type: 1 })),
      ),
    poll: async (task_id: string) =>
      requireData(
        await q.request<Row>({
          method: 'GET',
          path: '/open/v1/file/query_task',
          accountKey,
          query: { task_id },
        }),
      ),
  }
}
