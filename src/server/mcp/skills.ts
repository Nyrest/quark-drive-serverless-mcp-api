import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills'
import { published } from './skills-data'

export function skillsExtension() {
  const { entry, files } = published
  const resources = Object.entries(files).map(([path, text]) => ({
    uri: entry.uri.slice(0, -'SKILL.md'.length) + path,
    ...(path === 'SKILL.md'
      ? { name: entry.frontmatter.name, description: entry.frontmatter.description }
      : { name: path }),
    mimeType: path.endsWith('.py') ? 'text/x-python' : 'text/markdown',
    text,
  }))
  const byUri = new Map(resources.map(({ uri, text, mimeType }) => [uri, { text, mimeType }]))
  return new SkillsExtension({
    strict: true,
    source: {
      list: async () => ({ skills: [entry] }),
      get: async (uri) => (uri === entry.uri ? entry : undefined),
      read: async (uri) => byUri.get(uri),
      listResources: async () => resources.map(({ text: _, ...resource }) => resource),
    },
  })
}
