import { existsSync } from 'node:fs'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

// Without the harness links most runtime specs fail at import with "Cannot find package '@deepseek-ai/…'". Say why.
if (!existsSync(new URL('./node_modules/@deepseek-ai/cordis/package.json', import.meta.url))) {
  console.warn('\n!! DeepSeek Harness is not linked: the runtime specs that import it will fail to load. See "Tests" in README.md.\n')
}

export default defineConfig({
  plugins: [tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['packages/*/tests/**/*.spec.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
