export const errors = {
  outcome_unknown: [
    409,
    'The change was sent, but its result is unknown.',
    'Check your drive before trying again.',
  ],
  transfer_changed: [
    409,
    'The file changed or could not be verified.',
    'Discard the partial download and start this file again.',
  ],
  transfer_cancelled: [
    409,
    'Download cancelled.',
    'Keep the original file and start a new download if needed.',
  ],
  transfer_finishing: [
    409,
    'Saving download.',
    'The download is being saved and can no longer be cancelled.',
  ],
  not_connected: [409, 'No Quark account is connected.', 'Connect Quark Drive from the dashboard.'],
  account_changed: [
    409,
    'The connected Quark account changed.',
    'Reconnect the original Quark account to continue this job, or remove the record.',
  ],
  destination_required: [
    409,
    'Choose a destination folder.',
    'Quark has no default upload folder for this service. Ask which folder to use, then upload again with its ID (--parent-fid). Use 0 only if the user chooses the top level.',
  ],
  upload_challenge_expired: [409, 'Upload challenge expired.', 'Request a new upload challenge.'],
  invalid_input: [400, 'Check the request fields.', 'Correct the input and try again.'],
  unauthorized: [
    401,
    'Access token required.',
    'Connect the app or supply a valid personal token.',
  ],
  forbidden: [403, 'Permission denied.', 'Check the permissions for this connection.'],
  not_found: [404, 'Resource not found.', 'Check the address or identifier.'],
  conflict: [
    409,
    'This request is already running or the key was reused.',
    'Check the original operation before retrying.',
  ],
  confirmation_changed: [409, 'The details changed.', 'Review the new preview and confirm again.'],
  job_not_resumable: [
    409,
    'This job cannot be resumed.',
    'Check the job and your drive before taking further action.',
  ],
  confirmation_required: [
    409,
    'Approval required.',
    'Show the summary and wait for approval before submitting the confirmation ID.',
  ],
  disconnected: [409, 'Quark Drive is disconnected.', 'Connect Quark Drive from the dashboard.'],
  reconnect: [409, 'Quark access expired.', 'Reconnect from the dashboard.'],
  storage_host_unapproved: [
    403,
    'Storage host unavailable.',
    'Review the storage host in Advanced.',
  ],
  too_large: [
    413,
    'Size limit exceeded.',
    'Request a smaller page or use the appropriate transfer client.',
  ],
  rate_limited: [429, 'Quark limited requests.', 'Wait before retrying.'],
  upstream: [
    502,
    'Quark could not complete the request.',
    'Check the connection and upstream code.',
  ],
  signature_rejected: [
    502,
    'Quark rejected the app signature.',
    'Enable app updates and check for a new version in Advanced.',
  ],
  not_implemented: [501, 'This feature is unavailable.', 'Check for a service update.'],
  internal: [500, 'The service could not finish.', 'Check the operation status before retrying.'],
} as const
export type ErrorCode = keyof typeof errors
export interface Preview {
  confirmationId: string
  summary: string
  expiresAt: number
}
export interface Notice {
  kind: string
  text: string
  url?: string
}
export interface ErrorOptions {
  issues?: { path: string; message: string }[]
  notice?: Notice
  recovery?: string
  retryable?: boolean
  retryAfterMs?: number
  upstream?: { code: number; message: string; requestId?: string }
  existing?: { kind: 'job' | 'transfer'; id: string }
  preview?: Preview
}
export class AppError extends Error {
  constructor(
    public code: ErrorCode,
    message: string = errors[code][1],
    public options: ErrorOptions = {},
  ) {
    super(message)
  }
  get status() {
    return errors[this.code][0]
  }
  body(requestId: string) {
    return {
      error: {
        code: this.code,
        message: this.message,
        recovery: errors[this.code][2],
        retryable: false,
        ...this.options,
        requestId,
      },
    }
  }
}
export function asAppError(value: unknown) {
  if (value instanceof AppError) return value
  // Names and field paths only. Messages can contain account data.
  const { name, issues } = (value ?? {}) as { name?: string; issues?: unknown }
  console.error(
    'Unexpected error',
    name,
    Array.isArray(issues) ? issues.slice(0, 5).map((i) => [i?.code, i?.path?.join('.')]) : '',
  )
  return new AppError('internal')
}
