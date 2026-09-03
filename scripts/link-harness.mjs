#!/usr/bin/env node
// Symlink the DeepSeek Harness packages we compile against into node_modules.
// We deliberately do NOT declare them as pnpm deps: pnpm would try to resolve
// their `workspace:` dependency graph from npm. At runtime under `dsh` the
// same real paths are reached via $DSH_HOME/profiles/node_modules, so a single
// module instance of every harness package is shared either way.
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const harnessDir = resolve(root, process.env.COMPANAI_HARNESS_DIR ?? pkg.companai.harnessDir)
if (!existsSync(resolve(harnessDir, 'package.json'))) {
  console.error(`[link-harness] harness checkout not found at ${harnessDir} (set COMPANAI_HARNESS_DIR)`)
  process.exit(0)
}
let linked = 0
for (const [name, rel] of Object.entries(pkg.companai.harnessLinks)) {
  const target = resolve(harnessDir, rel)
  const dest = resolve(root, 'node_modules', name)
  if (!existsSync(resolve(target, 'package.json'))) { console.warn(`[link-harness] missing ${target}`); continue }
  mkdirSync(dirname(dest), { recursive: true })
  try {
    if (lstatSync(dest).isSymbolicLink() && resolve(dirname(dest), readlinkSync(dest)) === target) continue
    rmSync(dest, { recursive: true, force: true })
  } catch { /* not present */ }
  symlinkSync(target, dest, 'dir')
  linked++
}
console.log(`[link-harness] ${linked} link(s) created/updated → ${harnessDir}`)
