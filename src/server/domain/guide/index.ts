import { z } from 'zod'
import { AppError } from '../../../shared/errors'
import { published } from '../../mcp/skills-data'
import { defineOperation, type OpContext, type OperationDef } from '../../registry/operation'

export async function serviceOrigin({ db, env }: OpContext) {
  const saved = await db
    .prepare('SELECT origin FROM installation WHERE id=1')
    .first<string>('origin')
  return saved ?? env.TRUSTED_ORIGIN
}

// Reaches agents whose apps do not support the Skills extension.
function setup(origin: string, sha256: string) {
  const download = `${origin}/skill/quark-drive.zip`
  return {
    download,
    sha256,
    install: `python -c "import hashlib,io,urllib.request as u,zipfile;d=u.urlopen(u.Request('${download}',headers={'User-Agent':'quark-drive'})).read();assert hashlib.sha256(d).hexdigest()=='${sha256}';zipfile.ZipFile(io.BytesIO(d)).extractall('.')"`,
    connect: `python quark-drive/scripts/quark_drive.py connect --url ${origin}`,
    next: 'Run install, then connect. Pass the printed code to quark_transfers_change with action pair_script. Then run quark_drive.py upload PATH or download FILE_ID. Needs Python 3.10+ (python3 on some systems) and network access to this service.',
  }
}
export const operations: OperationDef[] = [
  defineOperation({
    id: 'guide.get',
    summary: 'Read the Quark Drive skill and get its local transfer script',
    description:
      'Read the Quark Drive skill and get its local transfer script. Call this first if the quark-drive skill is not installed, and before any upload or download. Without path it returns SKILL.md, install commands and the file list. With path it returns that file.',
    zh: {
      summary: '读取夸克网盘技能并获取本地传输脚本',
      description:
        '未安装 quark-drive 技能时，或上传、下载前，请先调用。不填 path 返回 SKILL.md、安装命令和文件列表，填写 path 返回对应文件。',
    },
    scope: 'drive.read',
    effect: 'read',
    idempotent: true,
    publicOutput: true,
    rest: { method: 'GET', path: '/guide' },
    mcp: { tool: 'quark_guide', action: 'get' },
    skill: [],
    input: z.strictObject({
      path: z.string().max(100).optional().describe('A path from files, such as SKILL.md.'),
    }),
    output: z.object({
      path: z.string(),
      text: z.string(),
      setup: z
        .object({
          download: z.string(),
          sha256: z.string(),
          install: z.string(),
          connect: z.string(),
          next: z.string(),
        })
        .optional(),
      files: z.array(z.object({ path: z.string(), size: z.number().int() })).optional(),
    }),
    async run(ctx, { path }) {
      const { files, etag } = published
      const name = path ?? 'SKILL.md'
      if (!Object.hasOwn(files, name)) throw new AppError('not_found')
      const text = files[name]
      if (path) return { data: { path: name, text } }
      const origin = await serviceOrigin(ctx)
      return {
        data: {
          path: name,
          text,
          setup: origin ? setup(origin, etag.replaceAll('"', '')) : undefined,
          files: Object.entries(files).map(([path, text]) => ({
            path,
            size: new TextEncoder().encode(text).length,
          })),
        },
      }
    },
  }),
]
