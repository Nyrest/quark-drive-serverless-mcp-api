import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { accountInfo, infoSchema, upgradeLink } from '../../quark/account'
import { identity } from '../../quark/auth'
import { unwrap } from '../../quark/gateway'
import { defineOperation } from '../../registry/operation'

const telemetry = { omitted: 'CLI tracing only' }
const skillOptions = {
  '--verbose': { omitted: 'CLI debugging only' },
  '--session-input': telemetry,
  '--raw-query': telemetry,
  '--session-id': telemetry,
  '--skill-updated': { omitted: 'Local package update notice only' },
}
function read(
  action: string,
  suffix: string,
  summary: string,
  description: string,
  zhSummary: string,
  zhDescription: string,
) {
  return {
    id: `account.${action}`,
    summary,
    description,
    zh: { summary: zhSummary, description: zhDescription },
    scope: 'drive.read' as const,
    effect: 'read' as const,
    idempotent: true,
    rest: { method: 'GET' as const, path: `/account${suffix}` },
    mcp: { tool: 'quark_account' as const, action },
    input: z.strictObject({}),
    skillOptions,
  }
}
const tier = z.object({
  tier: z.enum(['ordinary', 'SVIP', 'SVIP+']),
  basicFiles: z.boolean(),
  batchRename: z.boolean(),
  keywordSearch: z.boolean(),
  intelligentSearch: z.boolean(),
  intelligentAlbum: z.boolean(),
  monthlyAiUses: z.number().nullable(),
  filesPerUse: z.number(),
})
export const benefits = {
  source: 'static' as const,
  tiers: (['ordinary', 'SVIP', 'SVIP+'] as const).map((tier) => ({
    tier,
    basicFiles: true,
    batchRename: true,
    keywordSearch: true,
    intelligentSearch: tier === 'SVIP+',
    intelligentAlbum: tier === 'SVIP+',
    monthlyAiUses: tier === 'SVIP+' ? null : 3,
    filesPerUse: 100,
  })),
}
export const operations = [
  defineOperation({
    ...read(
      'status',
      '/status',
      'Connection status',
      'Check the connection and service identity.',
      '连接状态',
      '检查连接状态和服务名称。',
    ),
    skill: ['auth.resolveAgent'],
    output: z.object({
      phase: z.enum(['disconnected', 'waiting', 'connected', 'expired', 'failed', 'reauthorize']),
      generation: z.number().int(),
      expiresAt: z.number().nullable(),
      nextRefreshAt: z.number().nullable(),
      lastSuccessAt: z.number().nullable(),
      lastError: z.string().nullish(),
      upstreamCode: z.number().nullish(),
      agentId: z.string(),
    }),
    async run(ctx) {
      return { data: { ...(await ctx.quark.status()), agentId: identity.agent_id } }
    },
  }),
  defineOperation({
    ...read(
      'info',
      '',
      'Account information',
      'Read the nickname, storage usage and membership. Quark supplies raw capacity and membership expiry values.',
      '账号信息',
      '查看昵称、存储空间和会员信息。容量和会员到期时间保留夸克返回的原始值。',
    ),
    skill: ['account.info'],
    output: infoSchema,
    async run(ctx) {
      return { data: await accountInfo(ctx.quark) }
    },
  }),
  defineOperation({
    ...read(
      'benefits',
      '/benefits',
      'Membership benefits',
      'Compare the published tiers. A null monthly limit means unlimited frequency. Quark enforces live quotas.',
      '会员权益',
      '对比公开的会员权益。每月次数为空表示不限次数，实际额度以夸克为准。',
    ),
    skill: [],
    output: z.object({ source: z.literal('static'), tiers: z.array(tier) }),
    async run() {
      return { data: benefits }
    },
  }),
  defineOperation({
    ...read(
      'upgrade_link',
      '/upgrade-link',
      'Upgrade link',
      'Get a fresh link. Complete the purchase in Quark.',
      '升级链接',
      '获取新链接，在夸克中自行完成购买。',
    ),
    skill: ['account.subscribeVip'],
    output: z.object({ skill_vip_url: z.string() }),
    async run(ctx) {
      return { data: await upgradeLink(ctx.quark) }
    },
  }),
  defineOperation({
    ...read(
      'connect',
      '/connect',
      'Connect Quark Drive',
      'Open the dashboard to connect. Enter codes only there.',
      '连接夸克网盘',
      '打开控制台进行连接。仅在控制台中输入授权码。',
    ),
    skill: ['auth.login'],
    skillOptions: { ...skillOptions, '--token': { omitted: 'Manual exchange is dashboard-only' } },
    output: z.object({ url: z.string() }),
    async run(ctx) {
      const origin = await ctx.db
        .prepare('SELECT origin FROM installation WHERE id=1')
        .first<string>('origin')
      if (!origin) throw new AppError('unauthorized')
      return { data: { url: new URL('/connect', origin).href } }
    },
  }),
  defineOperation({
    ...read(
      'unbind_guide',
      '/unbind-guide',
      'Unbind in Quark',
      'Open or scan the link in Quark Drive and review all grants for this device before confirming. This action only creates a link.',
      '在夸克中解除授权',
      '用夸克网盘打开或扫描链接，确认前请检查该设备的所有授权。这里只生成链接。',
    ),
    skill: ['auth.unauthorize'],
    output: z.object({ revokeUrl: z.string(), requiresAppConfirmation: z.literal(true) }),
    async run(ctx) {
      return {
        data: {
          revokeUrl: unwrap(await ctx.env.ACCOUNT.getByName('account').guide()),
          requiresAppConfirmation: true as const,
        },
      }
    },
  }),
  defineOperation({
    id: 'account.decommission',
    summary: 'Remove Quark access',
    description:
      'Use the generation from status. Show the preview and wait for explicit approval. Check both revocation and local removal before uninstalling.',
    zh: {
      summary: '移除夸克授权',
      description:
        '使用连接状态中的版本号。显示预览并等待用户明确确认。卸载前请确认授权和本地凭据均已移除。',
    },
    effect: 'destructive',
    scope: 'account.manage',
    confirm: 'token',
    idempotent: false,
    rest: { method: 'POST', path: '/account/decommission' },
    mcp: { tool: 'quark_account_disconnect', action: 'decommission' },
    skill: ['auth.logout'],
    skillOptions,
    input: z.strictObject({ generation: z.number().int().positive() }),
    output: z.object({
      revoked: z.boolean(),
      removed: z.boolean(),
      upstreamCode: z.number().optional(),
      error: z.string().optional(),
    }),
    async preview(ctx, input) {
      if ((await ctx.quark.status()).generation !== input.generation) throw new AppError('conflict')
      return 'Revoke Quark access for this device and remove saved access on success. Cloud files stay in place. / 撤销此设备的夸克授权，成功后移除本地凭据。云端文件将保留。'
    },
    async run(ctx, input) {
      return {
        data: unwrap(await ctx.env.ACCOUNT.getByName('account').disconnect(true, input.generation)),
      }
    },
  }),
]
