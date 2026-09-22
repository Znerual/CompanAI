/**
 * Shows what a deploy would interrupt on the box, and asks whether to go on.
 *
 * A drain waits DRAIN_TIMEOUT seconds and parks whatever is still running. The timeout is a default, and the
 * default is what bites: on the box four deploys in one afternoon each landed inside a persona step that needs 25
 * to 50 minutes, and each one parked the run after 180 s with the attempt lost (issue #20). Whether to wait for a
 * step 36 minutes in, to pass a longer DRAIN_TIMEOUT, or to come back later is the person's call, so the person is
 * shown the stages and their ages before anything is copied.
 *
 * Usage: node scripts/deploy-preflight.mjs [--remote companai.lan] [--timeout 180]
 * Exit 0: nothing is running, or the person said yes. Exit 1: the person said no, or there was no one to ask.
 * A box that cannot be asked (service down, no journal token) is reported and passed: there is nothing running
 * on a service that is not up, and the deploy's own steps say so if the box is unreachable altogether.
 */
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readSync as fsReadSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const argv = process.argv.slice(2)
const flag = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback }
const REMOTE = flag('--remote', process.env.COMPANAI_REMOTE ?? 'companai.lan')
const TIMEOUT = Number(flag('--timeout', '180'))
const here = dirname(fileURLToPath(import.meta.url))

const op = (name, params) => spawnSync(process.execPath, [join(here, 'remote-op.mjs'), name, JSON.stringify(params), '--remote', REMOTE], { encoding: 'utf8' })
const lastLine = r => (r.stderr || '').trim().split('\n').pop() || 'no answer'
let stages
const asked = op('system.inflight', {})
if (asked.status === 0) {
  try { stages = JSON.parse(asked.stdout)?.stages ?? [] } catch { console.log('>> system.inflight returned something that is not JSON; going on'); process.exit(0) }
} else if (/error: 404/.test(asked.stderr || '')) {
  // A box running code from before this op exists. `runs.list` is as old as the console: it gives the executing
  // runs without their step, which is enough to know whether a drain would cut anything off.
  const runs = op('runs.list', { state: 'executing', brief: true })
  if (runs.status !== 0) { console.log(`>> could not ask ${REMOTE} what is running (${lastLine(runs)}); going on — a service that is not up has nothing to interrupt`); process.exit(0) }
  let rows = []
  try { rows = JSON.parse(runs.stdout) ?? [] } catch { rows = [] }
  stages = rows.map(r => ({ run_id: r.id, process_id: r.process_id, stage_id: r.current_stage_id ?? '?', attempt: null, stage_age_ms: Date.now() - r.updated_at, step_id: null, actor: null, step_age_ms: null }))
  if (stages.length) console.log(`>> ${REMOTE} runs code from before system.inflight; showing the executing runs from runs.list, without their steps`)
} else {
  console.log(`>> could not ask ${REMOTE} what is running (${lastLine(asked)}); going on — a service that is not up has nothing to interrupt`)
  process.exit(0)
}
if (!stages.length) { console.log(`>> nothing is executing on ${REMOTE}; the drain will be immediate`); process.exit(0) }

const mins = ms => ms === null || ms === undefined ? '-' : `${Math.floor(ms / 60_000)} min`
const width = (rows, key) => Math.max(key.length, ...rows.map(r => String(r[key]).length))
const shown = stages.map(s => ({ run: s.run_id, process: s.process_id, stage: s.attempt === null ? s.stage_id : `${s.stage_id} #${s.attempt}`, step: s.step_id ? `${s.step_id} (${s.actor ?? '?'})` : s.attempt === null ? '(not known to this box)' : '(between steps)', 'step age': mins(s.step_age_ms), 'stage age': mins(s.stage_age_ms) }))
const cols = Object.keys(shown[0])
const w = Object.fromEntries(cols.map(c => [c, width(shown, c)]))
const line = r => cols.map(c => String(r[c]).padEnd(w[c])).join('  ')
console.log(`\n>> a drain now would interrupt ${stages.length} stage${stages.length === 1 ? '' : 's'} on ${REMOTE} after ${TIMEOUT} s:\n`)
console.log('   ' + line(Object.fromEntries(cols.map(c => [c, c]))))
for (const r of shown) console.log('   ' + line(r))
console.log(`\n   A parked stage loses its attempt. Pass DRAIN_TIMEOUT=<seconds> to wait longer, FORCE=1 to skip this question.\n`)

// Read from the terminal itself, not from fd 0: touching `process.stdin` puts fd 0 into non-blocking mode, and a
// synchronous read on it then returns EAGAIN at once — the question was printed and answered "no" in the same
// instant. /dev/tty is blocking, and is the terminal whether or not make redirected stdin.
let tty
try { tty = openSync('/dev/tty', 'r') } catch { console.error('!! no terminal to ask on; not deploying. Pass FORCE=1 to deploy without asking.'); process.exit(1) }
process.stdout.write('   Drain now? [y/N] ')
const buf = Buffer.alloc(64)
let n = 0
try { n = fsReadSync(tty, buf, 0, buf.length, null) } catch { n = 0 }
closeSync(tty)
const reply = buf.toString('utf8', 0, n).trim().toLowerCase()
if (reply === 'y' || reply === 'yes') process.exit(0)
console.log('>> not deploying')
process.exit(1)

