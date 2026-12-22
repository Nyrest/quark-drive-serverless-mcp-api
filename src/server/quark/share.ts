import { AppError } from '../../shared/errors'
import { request } from './client'
import { bundled } from './bundled.server'
import type { FetcherFn } from './hosts'
import type { RequestSpec, QuarkGateway, Fields } from './gateway'
export const guestKey = 'share-guest'
export function guestRead(spec: RequestSpec, deviceId: string, send?: FetcherFn) {
  const allowed =
    spec.method === 'GET'
      ? spec.path === '/open/v1/share/page_detail'
      : ['/open/v1/share/detail', '/open/v1/share/search'].includes(spec.path)
  if (!allowed) throw new AppError('not_connected')
  // Use the normal remaps and redaction without account rotation or app key updates.
  return request(
    spec,
    {
      current: async () => ({
        userId: 'guest',
        accessToken: 'guest_placeholder',
        deviceId,
        expiresAt: null,
      }),
      update: async () => {},
      rotate: async () => {},
    },
    {
      resolve: async () => bundled,
      recordAuth: async () => {},
      reject: async () => {},
    },
    send,
  )
}

export interface Item {
  fid?: string
  file_name?: string
  file_type?: number | string
  share_fid_token?: string
  size?: number
  category?: number | string
  format_type?: string
  created_at?: number
  updated_at?: number
}
export interface Share {
  title?: string
  file_num?: number
  pwd_id?: string
  share_url?: string
  passcode?: string
  updated_at?: number | string
}
export interface Listing {
  list?: Item[]
  share?: Share
  total?: number
}
interface Detail {
  token_info?: { title?: string; stoken?: string; pwd_id?: string }
  detail_info?: Listing
}
export interface Save {
  pwd_id: string
  stoken: string
  to_pdir_fid?: string
  to_pdir_path?: string
  fid_list?: string[]
  fid_token_list?: string[]
  save_all?: true
  mode?: 'inc'
}
export interface Task {
  task_id?: string
  task_type?: number
  status?: number
  fail_code?: number
  fail_msg?: string
  msg?: string
  save_as?: { to_pdir_fid?: string; to_pdir_name?: string }
  [key: string]: unknown
}
export function shareApi(quark: QuarkGateway, accountKey: string) {
  function post<T>(path: string, body: object, transportRetry = true) {
    return quark.request<T>({
      path,
      method: 'POST',
      body: { ...body },
      queryMode: 'share',
      transportRetry,
      accountKey,
    })
  }
  function get<T>(path: string, query: Fields) {
    return quark.request<T>({ path, method: 'GET', query, transportRetry: true, accountKey })
  }
  const prefix = '/open/v1/share/'
  return {
    create: (body: {
      fid_list: string[]
      title?: string
      url_type?: number
      expired_type?: number
    }) => post<Share>('/agent/v1/share/create', body, false),
    detail: (pwd_id: string, passcode?: string, size = 50, save = false) =>
      post<Detail>(`${prefix}detail`, {
        pwd_id,
        ...(passcode ? { passcode } : {}),
        page: 1,
        size,
        ...(save ? { force: 0 } : { fetch_total: 1, fetch_share: 1 }),
      }),
    page: (pwd_id: string, stoken: string, pdir_fid: string, _page: number, _size: number) =>
      get<Listing>(`${prefix}page_detail`, {
        pwd_id,
        stoken,
        pdir_fid,
        _page,
        _size,
        _fetch_total: 1,
        _fetch_share: 1,
      }),
    search: (pwd_id: string, stoken: string, keyword: string, page: number, size: number) =>
      post<{ file_list?: Item[]; total?: number }>(`${prefix}search`, {
        data: {
          pwd_id,
          stoken,
          search_type: '',
          filters: [
            { key: 'q', value: [keyword], channel: 'submit', channel_type: 'input', context: '' },
          ],
          sort_by: 'rel',
          page,
          size,
          search_version: '1',
        },
      }),
    updates: (page: number, page_size: number) =>
      post<{ share_list?: Share[]; total?: number }>(`${prefix}update_list`, { page, page_size }),
    bootstrap: (pwd_id: string) =>
      post<Detail>(`${prefix}detail`, { pwd_id, page: 1, size: 1, fetch_total: 0, fetch_share: 0 }),
    saved: (pwd_id: string) =>
      post<{ pwd_id?: string; stoken?: string }>(`${prefix}saved/stoken`, { pwd_id }),
    changes: (pwd_id: string, stoken: string, page: number) =>
      post<{ share_inc_update?: Listing; msg?: string; share_url?: string }>(
        `${prefix}inc_update_files`,
        { pwd_id, stoken, page_size: 5, page },
      ),
    dir: (pwd_id: string) =>
      post<{
        pdir_fid?: string
        pdir_name?: string
        old_pdir_name?: string
        strategy?: string | number
      }>(`${prefix}save_as_dir`, { pwd_id }),
    info: (fid: string) =>
      get<{ full_path?: { file_name?: string }[]; filename?: string }>('/open/v1/file/info', {
        fid,
        fetch_full_path: 1,
      }),
    save: (body: Save) => post<Task>(`${prefix}saveas`, body, false),
    poll: (task_id: string) => post<Task>('/open/v1/task/query', { task_id }),
  }
}
export type Api = ReturnType<typeof shareApi>
