export const clients = {
  chatgpt: ['ChatGPT', 'web'],
  claude: ['Claude', 'web'],
  'claude-desktop': ['Claude Desktop', 'web'],
  'claude-code': ['Claude Code', 'cli'],
  codex: ['Codex', 'cli'],
  gemini: ['Gemini', 'web'],
  'gemini-cli': ['Gemini CLI', 'config'],
  cursor: ['Cursor', 'install'],
  vscode: ['VS Code', 'install'],
  copilot: ['GitHub Copilot CLI', 'cli'],
  other: ['', 'web'],
} as const
export type Client = keyof typeof clients
