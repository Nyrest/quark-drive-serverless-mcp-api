import { applyD1Migrations } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { beforeAll, expect, test } from 'vitest'
import { sha256 } from '../../src/server/crypto'
import { published } from '../../src/server/mcp/skills-data'

const origin = 'https://example.org'
const token = `qdm_${'s'.repeat(43)}`
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const now = Date.now()
  await env.DB.prepare(
    'INSERT INTO personal_tokens(id,name,digest,last_four,scopes,created_at,expires_at) VALUES(?,?,?,?,?,?,?)',
  )
    .bind('skills', 'fixture', await sha256(token), 'ssss', '["drive.read"]', now, now + 600000)
    .run()
})
test('public archive has the manifest build bytes, validators and secure headers', async () => {
  const url = `${origin}/skill/quark-drive.zip`
  const r = await exports.default.fetch(url)
  expect(r.status).toBe(200)
  expect(r.headers.get('cache-control')).toBe('public, max-age=300')
  expect(r.headers.get('etag')).toBe(published.etag)
  expect(r.headers.get('x-content-type-options')).toBe('nosniff')
  expect(Buffer.from(await r.arrayBuffer()).toString('base64')).toBe(published.zip)
  const head = await exports.default.fetch(url, { method: 'HEAD' })
  expect(head.status).toBe(200)
  expect(await head.text()).toBe('')
  expect(
    (await exports.default.fetch(url, { headers: { 'If-None-Match': published.etag } })).status,
  ).toBe(304)
  const blocked = await exports.default.fetch(url, { method: 'POST' })
  expect(blocked.status).toBe(405)
  expect(blocked.headers.get('allow')).toBe('GET, HEAD')
})
test.each(['2026-07-28', '2025-11-25'])(
  'Skill resources match the complete manifest on %s',
  async (version) => {
    const modern = version === '2026-07-28'
    async function rpc(method: string, uri?: string) {
      const params = {
        ...(uri ? { uri } : {}),
        ...(modern
          ? {
              _meta: {
                'io.modelcontextprotocol/protocolVersion': version,
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            }
          : {}),
      }
      const r = await exports.default.fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(modern ? { 'MCP-Protocol-Version': version, 'MCP-Method': method } : {}),
          ...(uri && method === 'resources/read' ? { 'MCP-Name': uri } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params }),
      })
      const text = await r.text()
      expect(r.status).toBe(200)
      return JSON.parse(
        text
          .split('\n')
          .find((s) => s.startsWith('data:'))
          ?.slice(5) ?? text,
      )
    }
    const { entry, files } = published
    if (modern) {
      expect((await rpc('server/discover')).result.capabilities).toMatchObject({
        resources: {},
        extensions: { 'io.modelcontextprotocol/skills': {} },
      })
      expect((await rpc('skills/list')).result.skills).toEqual([entry])
      expect((await rpc('skills/get', entry.uri)).result.skill).toEqual(entry)
      expect((await rpc('skills/get', `${entry.uri}x`)).error.code).toBe(-32602)
    }
    const list = await rpc('resources/list')
    expect(list.result.resources).toHaveLength(Object.keys(files).length)
    for (const [path, text] of Object.entries(files)) {
      const uri = `skill://quark-drive/${path}`
      expect(list.result.resources).toContainEqual(expect.objectContaining({ uri }))
      const read = await rpc('resources/read', uri)
      expect(read.result.contents).toMatchObject([{ uri, text }])
      if (modern)
        expect(read.result).toMatchObject({
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
        })
    }
    expect((await rpc('resources/read', 'skill://quark-drive/../private')).error).toBeDefined()
  },
  30000,
)
