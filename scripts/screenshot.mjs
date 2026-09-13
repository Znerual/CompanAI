// Headless screenshot of the running console for self-verification.
//   node scripts/screenshot.mjs [hash-route] [out.png]
// Uses the harness's playwright and the system Chrome; the launch token is read from dsh_home/dsh.log, or from
// $DSH_LOG, so a console booted with its own DSH_HOME can be shot without touching the real one.
import { readFileSync } from 'node:fs'
import { globSync } from 'node:fs'
const root = new URL('..', import.meta.url).pathname
const pw = globSync(root + '../deepseek-harness/node_modules/.pnpm/playwright@*/node_modules/playwright/index.mjs').pop()
if (!pw) { console.error('playwright not found in ../deepseek-harness/node_modules'); process.exit(1) }
const { chromium } = await import(pw)
const log = readFileSync((process.env.DSH_LOG ?? (root + 'dsh_home/dsh.log')), 'latin1')
const m = [...log.matchAll(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/g)].pop()
if (!m) { console.error('no launch URL in dsh_home/dsh.log'); process.exit(1) }
const [, port, token] = m
const route = process.argv[2] ?? '/'
const out = process.argv[3] ?? 'screenshot.png'
const b = await chromium.launch({ channel: 'chrome', headless: true })
const p = await b.newPage({ viewport: { width: 1600, height: 900 } })
p.on('pageerror', e => console.log('pageerror:', e.message))
await p.goto(`http://127.0.0.1:${port}/?token=${token}`)
await p.waitForTimeout(800)
await p.goto(`http://127.0.0.1:${port}/companai/#${route}`)
await p.waitForTimeout(1500)
await p.screenshot({ path: out, fullPage: true })
console.log(out)
await b.close()
