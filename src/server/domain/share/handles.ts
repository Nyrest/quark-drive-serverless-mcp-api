import { AppError } from '../../../shared/errors'
import { seal, unseal } from '../../crypto'
import { owner } from '../../registry/principal'
import type { OpContext } from '../../registry/operation'
import type { Item } from '../../quark/share'
import type { UpdatePage } from './pages'

interface Source {
  id: string
  passcode?: string
}
export function parseShare(url: string, passcode?: string): Source {
  if (/^[a-zA-Z0-9]+$/.test(url)) return { id: url, passcode }
  const m =
    /^https:\/\/pan\.quark\.cn(?::443)?\/s\/([a-z\d]+)\/?(?:\?[^#\s\\]*)?(?:#[^\s\\]*)?$/i.exec(url)
  if (!m || url.trim() !== url) throw new AppError('invalid_input')
  const pwd = new URL(url).searchParams.getAll('pwd')
  if (pwd.length > 1) throw new AppError('invalid_input')
  return { id: m[1], passcode: passcode ?? (pwd[0] || undefined) }
}
export const link = (id: string) => `https://pan.quark.cn/s/${id}`
export interface Handle extends Source {
  folder?: string
  matches?: [string, string][]
  selectedUpdates?: boolean
  snapshot?: { data: UpdatePage; nextCursor?: string }
}
export async function issue(
  ctx: OpContext,
  key: string,
  source: Source,
  items: Item[],
  folder?: string,
  selectedUpdates = false,
  snapshot?: Handle['snapshot'],
) {
  const handle = crypto.randomUUID()
  const principal = owner(ctx.principal)
  const expiresAt = ctx.now() + 900000
  const matches = items.flatMap<[string, string]>((i) =>
    i.fid && i.share_fid_token ? [[i.fid, i.share_fid_token]] : [],
  )
  const data: Handle = {
    id: source.id,
    passcode: source.passcode,
    folder,
    matches,
    selectedUpdates,
    snapshot,
  }
  const payload = await seal(
    ctx.env.BETTER_AUTH_SECRET,
    'share-handle',
    JSON.stringify([handle, principal, key, expiresAt]),
    JSON.stringify(data),
  )
  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM share_handles WHERE expires_at<=?').bind(ctx.now()),
    ctx.db
      .prepare('INSERT INTO share_handles VALUES(?,?,?,?,?)')
      .bind(handle, principal, key, expiresAt, payload),
  ])
  return { handle, expiresAt }
}
export async function resolve(
  ctx: OpContext,
  key: string,
  input: { handle?: string; url?: string; passcode?: string },
): Promise<Handle> {
  if (input.url && !input.handle) return parseShare(input.url, input.passcode)
  if (!input.handle || input.url) throw new AppError('invalid_input')
  const principal = owner(ctx.principal)
  const row = await ctx.db
    .prepare(
      'SELECT payload,expires_at FROM share_handles WHERE id=? AND principal=? AND account_key=? AND expires_at>?',
    )
    .bind(input.handle, principal, key, ctx.now())
    .first<{ payload: string; expires_at: number }>()
  try {
    if (row) {
      const data: Handle = JSON.parse(
        await unseal(
          ctx.env.BETTER_AUTH_SECRET,
          'share-handle',
          JSON.stringify([input.handle, principal, key, row.expires_at]),
          row.payload,
        ),
      )
      return { ...data, passcode: input.passcode ?? data.passcode }
    }
  } catch {}
  throw new AppError('not_found', 'Share handle expired or invalid. 分享凭据已过期或无效。', {
    recovery: 'Open the share again. 请重新打开分享。',
  })
}
