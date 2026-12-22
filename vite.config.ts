import { fileURLToPath } from 'node:url'
import { copyFileSync, mkdirSync } from 'node:fs'
import { defineConfig, runnerImport } from 'vite'
import { cloudflare } from '@cloudflare/vite-plugin'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { buildSkills } from './scripts/build-skills'
mkdirSync('.tanstack/public', { recursive: true })
copyFileSync(
  'node_modules/@scalar/api-reference/dist/browser/standalone.js',
  '.tanstack/public/scalar-1.89.0.js',
)
copyFileSync('scripts/reference.js', '.tanstack/public/reference.js')
export default defineConfig({
  publicDir: '.tanstack/public',
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  plugins: [
    cloudflare({ viteEnvironment: { name: 'ssr' } }),
    tanstackStart(),
    react(),
    tailwindcss(),
    buildSkills(),
    {
      name: 'compile-openapi',
      apply: 'build',
      applyToEnvironment: (e) => e.name === 'ssr',
      async transform(_, id) {
        if (!id.endsWith('/src/server/http/openapi.ts')) return
        const { module } = await runnerImport<typeof import('./src/server/http/openapi')>(
          './src/server/http/openapi.ts',
        )
        const docs = { en: module.openapi('en'), zh: module.openapi('zh') }
        return (
          'const schemas=' +
          JSON.stringify(docs) +
          ';export function openapi(locale){return schemas[locale]}'
        )
      },
    },
    {
      name: 'protect-client',
      applyToEnvironment: (e) => e.name === 'client',
      generateBundle(_, bundle) {
        for (const item of Object.values(bundle)) {
          if (
            item.type === 'chunk' &&
            // Server functions compile to RPC stubs here. Everything they import must stay out.
            Object.keys(item.modules).some((id) =>
              /\/src\/server\/(?!functions\/)/.test(id.replaceAll('\\', '/')),
            )
          )
            this.error('Server module in client bundle')
        }
      },
    },
  ],
})
