/**
 * Calls one console operation on the always-on box, from a terminal rather than from a browser.
 *
 * The console authenticates through the proxy, so there is no way to reach the API over the network without a
 * browser session. There is a way on the box itself: the harness listens on loopback and believes the identity
 * headers it is given, which is the seat ADR 0029 writes down. Everything here runs over ssh and never leaves the
 * box's own loopback interface, and it acts as `policy:deploy` rather than as a person — a repair a script made is
 * not a thing anybody decided.
 *
 * Two gates have to be passed, and they are different gates. The harness wants its launch-token cookie, which is
 * printed in the journal at startup. CompanAI wants an operator, which is the `remote-user` header. Missing either
 * one produces a refusal that sounds like the other, so both are done here in one place.
 *
 * Usage:
 *   node scripts/remote-op.mjs <op> [json-params] [--remote companai.lan] [--quiet]
 *   node scripts/remote-op.mjs system.drain '{"timeout_ms":120000}'
 *   node scripts/remote-op.mjs traces.adopt
 *
 * Exit codes: 0 the operation succeeded, 1 it failed or could not be reached.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1]?.startsWith('--') && argv[i - 1] !== '--quiet'))
const op = positional[0]
const params = positional[1] ?? '{}'
const REMOTE = flag('--remote', process.env.COMPANAI_REMOTE ?? 'companai.lan')
const PORT = flag('--port', '3080')
const QUIET = argv.includes('--quiet')

if (!op) {
  console.error('usage: node scripts/remote-op.mjs <op> [json-params] [--remote host] [--quiet]')
  process.exit(1)
}
// The op crosses the remote login shell as a bare word (op.sh takes it as $1), so it must be one: an op name is
// letters, digits and underscores joined by dots, and anything else is refused here rather than run there.
if (!/^[a-z0-9_]+(\.[a-z0-9_]+)*$/i.test(op)) {
  console.error(`!! not an op name: ${op}`)
  process.exit(1)
}
try {
  JSON.parse(params)
} catch {
  console.error(`!! params are not JSON: ${params}`)
  process.exit(1)
}

// One ssh, one shell, so the cookie jar lives and dies on the box and no token is printed on this machine.
// The box-side half is deploy/op.sh, fed to `bash -s` over stdin so the copy that runs is always this checkout's
// and never a stale one in companai-stage. The op and the params cross a shell on the way, so the params travel
// base64'd and op.sh decodes them there: interpolated instead, `{"reason":"costs $500"}` arrives as `costs 00`,
// because JSON.stringify escapes quotes and the remote shell then expands `$5` inside them.
const here = dirname(fileURLToPath(import.meta.url))
const script = readFileSync(join(here, '..', 'deploy', 'op.sh'), 'utf8')
const b64 = v => Buffer.from(v, 'utf8').toString('base64')

let body
try {
  // 64 MiB, because the default is 1 MiB and `runs.list` on a busy company blows straight through it — the failure
  // reads as `spawnSync ssh ENOBUFS`, which says nothing about the answer having been too large.
  body = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', REMOTE, `bash -s -- ${op} ${b64(params)} ${PORT}`], { input: script, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
} catch (error) {
  console.error(`!! could not reach ${REMOTE}: ${error.stderr?.toString().trim() || error.message}`)
  process.exit(1)
}

let parsed
try {
  parsed = JSON.parse(body)
} catch {
  console.error(`!! ${op} returned something that is not JSON:\n${body.slice(0, 500)}`)
  process.exit(1)
}
if (!parsed.ok) {
  console.error(`!! ${op} failed: ${parsed.error?.code ?? '?'} ${parsed.error?.message ?? JSON.stringify(parsed)}`)
  process.exit(1)
}
// `process.exitCode`, never `process.exit(0)`: stdout to a pipe is written asynchronously, and exiting outright
// truncates whatever has not flushed — which for `runs.list` on a busy company is most of the answer.
if (!QUIET) console.log(JSON.stringify(parsed.value, null, 2))
process.exitCode = 0
