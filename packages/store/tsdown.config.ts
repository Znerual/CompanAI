import { defineConfig } from 'tsdown'
export default defineConfig({ entry: ['src/index.ts'], outDir: 'lib', format: ['esm'], platform: 'node', target: 'es2024', dts: false, clean: false, fixedExtension: false, deps: { neverBundle: [/^@deepseek-ai\//, /^@companai\//, 'zod', 'yaml', 'node:sqlite'] } })
