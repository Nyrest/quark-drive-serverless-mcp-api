import { defineConfig } from 'vitest/config'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { buildSkills } from './scripts/build-skills'
export default defineConfig({
  cacheDir: '.wrangler/vitest-worker',
  // The persistent module cache misses changes to files that buildSkills reads.
  test: { include: ['tests/worker/**/*.test.ts'], maxWorkers: 2, fsModuleCache: false },
  plugins: [
    buildSkills(),
    cloudflareTest({
      wrangler: { configPath: './dist/server/wrangler.json' },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: crypto.randomUUID(),
          TEST_MIGRATIONS: await readD1Migrations('migrations'),
        },
      },
    }),
  ],
})
