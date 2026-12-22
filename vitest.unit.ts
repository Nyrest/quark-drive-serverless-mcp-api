import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { buildSkills } from './scripts/build-skills'
export default defineConfig({
  cacheDir: '.wrangler/vitest-unit',
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // The persistent module cache misses changes to files that buildSkills reads.
  test: { include: ['tests/unit/**/*.test.ts'], maxWorkers: 2, fsModuleCache: false },
  plugins: [buildSkills()],
})
