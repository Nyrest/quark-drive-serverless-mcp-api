import type { Client } from './clients'
import type { MessageKey } from '@/i18n'
type Step = [MessageKey, string?]
type Guide = { steps: Step[]; recovery: Step; install?: string }
export function guides(url: string): Record<Client, Guide> {
  const config = (value: object) =>
    JSON.stringify({ mcpServers: { 'quark-drive': value } }, null, 2)
  const claude: Guide = {
    steps: [['apps.claude1'], ['apps.claude2', url], ['apps.approve']],
    recovery: ['apps.claude3'],
  }
  return {
    chatgpt: {
      steps: [['apps.chat1'], ['apps.chat2', url], ['apps.create']],
      recovery: ['apps.chat3'],
    },
    claude,
    'claude-desktop': claude,
    'claude-code': {
      steps: [
        ['apps.run', `claude mcp add --transport http quark-drive ${url}`],
        ['apps.auth', '/mcp'],
      ],
      recovery: ['apps.code3', 'claude mcp list'],
    },
    codex: {
      steps: [
        ['apps.run', `codex mcp add quark-drive --url ${url}`],
        ['apps.auth', 'codex mcp login quark-drive'],
      ],
      recovery: ['apps.codex3', 'codex mcp list'],
    },
    gemini: {
      steps: [['apps.gem1'], ['apps.gem2', url], ['apps.approve']],
      recovery: ['apps.gem3'],
    },
    'gemini-cli': {
      steps: [
        ['apps.gcli1', config({ httpUrl: url })],
        ['apps.auth', '/mcp auth quark-drive'],
      ],
      recovery: ['apps.gcli3', '/mcp'],
    },
    cursor: {
      steps: [['apps.cursor1', config({ url })], ['apps.approve']],
      install: `cursor://anysphere.cursor-deeplink/mcp/install?name=quark-drive&config=${encodeURIComponent(btoa(JSON.stringify({ url })))}`,
      recovery: ['apps.cursor3'],
    },
    vscode: {
      steps: [['apps.vs1', url], ['apps.approve']],
      install: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'quark-drive', type: 'http', url }))}`,
      recovery: ['apps.vs3'],
    },
    copilot: {
      steps: [
        ['apps.copilot1', '/mcp add'],
        ['apps.copilot2', url],
      ],
      recovery: ['apps.copilot3', '/mcp'],
    },
    other: { steps: [['apps.other1', url], ['apps.approve']], recovery: ['apps.other3'] },
  }
}
export const bearerSettings = (url: string) =>
  JSON.stringify(
    {
      mcpServers: {
        'quark-drive': { httpUrl: url, headers: { Authorization: 'Bearer $QUARK_DRIVE_TOKEN' } },
      },
    },
    null,
    2,
  )
