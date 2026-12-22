import chatgpt from '@/assets/logos/chatgpt.svg'
import claude from '@/assets/logos/claude.svg'
import claudeCode from '@/assets/logos/claude-code.svg'
import codex from '@/assets/logos/codex.svg'
import copilot from '@/assets/logos/copilot.svg'
import cursor from '@/assets/logos/cursor.svg'
import gemini from '@/assets/logos/gemini.svg'
import geminiCli from '@/assets/logos/gemini-cli.svg'
import vscode from '@/assets/logos/vscode.svg'
import { AppsGlyph } from './glyphs'
import type { Client } from '@/lib/clients'
// Unmodified marks from thesvg.org. Use them only for guides, never beside a name an app gave itself.
const logos: Record<Client, string | undefined> = {
  chatgpt,
  claude,
  'claude-desktop': claude,
  'claude-code': claudeCode,
  codex,
  gemini,
  'gemini-cli': geminiCli,
  cursor,
  vscode,
  copilot,
  other: undefined,
}
export function AppLogo({ id }: { id: Client }) {
  const src = logos[id]
  return (
    <span className="app-logo">
      {src ? <img src={src} width="36" height="36" alt="" /> : <AppsGlyph />}
    </span>
  )
}
