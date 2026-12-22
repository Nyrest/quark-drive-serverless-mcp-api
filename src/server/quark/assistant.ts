import type { QuarkGateway } from './gateway'

export type Ask = { intent: 'summary' | 'qa'; query: string; fids: string[] }
export interface Answer {
  task_id?: string
  finish?: number
  finish_reason?: string
  title?: string
  text_block?: { title?: string; sub_title?: string; text?: string; reasoning_text?: string }
  skill_progress_events?: { content?: string; msg_time?: number }[]
  [key: string]: unknown
}
export function assistantApi(quark: QuarkGateway, accountKey: string) {
  function post(path: string, body: Record<string, unknown>) {
    return quark.request<Answer>({
      accountKey,
      method: 'POST',
      path: `/open/v1/assistant/ask${path}`,
      body,
      transportRetry: false,
    })
  }
  return {
    ask: ({ intent, query, fids }: Ask) =>
      post('', { intent, query, fid_list: fids, wait_for_refresh: true }),
    pull: (task_id: string, time: number) =>
      post('/pull_result', {
        task_id,
        get_process_msg: true,
        ...(time ? { process_msg_last_time: time } : {}),
      }),
  }
}
