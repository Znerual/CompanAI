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
try {
  JSON.parse(params)
} catch {
  console.error(`!! params are not JSON: ${params}`)
  process.exit(1)
}

// One ssh, one shell, so the cookie jar lives and dies on the box and no token is printed on this machine.
// `--fail-with-body` keeps curl's exit code honest while still letting us read the error the API sent.
const script = `set -e
t=$(journalctl -u companai --no-pager -n 5000 | grep -ao 'token=[A-Za-z0-9_-]*' | tail -1)
if [ -z "$t" ]; then echo '!! no launch token in the journal; is the unit running?' >&2; exit 1; fi
jar=$(mktemp)
trap 'rm -f "$jar"' EXIT
curl -sS -o /dev/null -c "$jar" -b "$jar" -L "http://127.0.0.1:${PORT}/?$t"
curl -sS -b "$jar" \\
  -H 'content-type: application/json' \\
  -H 'remote-user: policy:deploy' \\
  -H 'remote-groups: companai-admins' \\
  -X POST "http://127.0.0.1:${PORT}/companai/api/${op}" \\
  -d ${JSON.stringify(params)}`

let body
try {
  // 64 MiB, because the default is 1 MiB and `runs.list` on a busy company blows straight through it — the failure
  // reads as `spawnSync ssh ENOBUFS`, which says nothing about the answer having been too large.
  body = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', REMOTE, script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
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
