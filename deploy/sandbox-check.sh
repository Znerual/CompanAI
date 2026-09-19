#!/usr/bin/env bash
# Prove that a code `Exploration policy` really cannot reach anything on this machine (ADR 0037).
#
#   bash deploy/sandbox-check.sh            # as whoever is running it
#   sudo -u companai ... sandbox-check.sh   # as the account the company runs as — what deploy does
#
# This is a test, not a setup step. It starts the real runner through the real sandbox and asks it to do the four
# things it must not be able to do. A sandbox is a claim about what cannot happen, and a claim nobody checks on
# the machine it is made about is a comment.
#
# Run by `deploy/provision.sh` and by `make remote-deploy`, because the thing being tested is a property of the
# box rather than of the code: a kernel upgrade, an AppArmor policy or a missing binary breaks it without any
# commit doing so, and the failure is otherwise invisible until a dream cycle refuses a policy weeks later.
#
# Exit 0: the wall holds. Exit 1: a probe got through, which is serious. Exit 2: no sandbox here, so code policies
# are refused and the declarative policy keeps running — a limitation, not a breach.
set -uo pipefail

SRV="${COMPANAI_ROOT:-/srv/companai}"
RUNNER="$SRV/packages/runtime/src/policy-runner.mjs"
MODULES="$SRV/node_modules"
NODE="$(command -v node || true)"

fail() { printf '   %-34s %s\n' "$1" "$2"; }
ok()   { printf '   %-34s %s\n' "$1" "$2"; }

echo "== policy sandbox (ADR 0037)"
[ -n "$NODE" ] || { echo "   node is not on PATH"; exit 2; }
[ -f "$RUNNER" ] || { echo "   the runner is missing at $RUNNER"; exit 2; }
[ -d "$MODULES/cel-js" ] || { echo "   cel-js is not installed under $MODULES — code policies cannot compile"; exit 2; }
command -v bwrap >/dev/null || { echo "   bwrap is not installed; code policies are refused here"; exit 2; }

NODE_REAL="$(readlink -f "$NODE")"
NODE_DIR="$(dirname "$NODE_REAL")"
BWRAP=(bwrap --unshare-all --die-with-parent --new-session --proc /proc --dev /dev --tmpfs /tmp)
for d in /usr /lib /lib64 /bin; do [ -d "$d" ] && BWRAP+=(--ro-bind "$d" "$d"); done
BWRAP+=(--ro-bind "$RUNNER" "$RUNNER" --ro-bind "$MODULES" "$MODULES" --ro-bind "$NODE_DIR" "$NODE_DIR")
BWRAP+=("$NODE_REAL" --permission "--allow-fs-read=$RUNNER" "--allow-fs-read=$MODULES" "--allow-fs-read=$NODE_DIR" --max-old-space-size=128 "$RUNNER")

CONTEXT='{"candidate":{"move":"probe","depth":0,"index":0,"repairs":0,"value":0.1,"progress":{},"spent":{}},"siblings":{"count":1,"values":[0.2],"median":0.2},"objective":{"metric":"m","direction":"max"}}'
ask() { # language source [timeout]
  printf '{"language":"%s","source":%s,"contexts":[{"id":"probe","context":%s}]}' "$1" "$2" "$CONTEXT" \
    | timeout "${3:-15}" "${BWRAP[@]}" 2>&1
}

# Does it start at all? Everything below is meaningless if this fails, and it is the one failure that is a
# limitation rather than a breach — the laptop lands here, by decision (ADR 0037).
start=$(ask cel '"1 == 1"')
case "$start" in
  *'"value":true'*) ok "sandbox starts" "yes" ;;
  *bwrap:*)         echo "   the sandbox will not start on this machine:"; echo "   ${start##*bwrap:}"
                    echo "   code policies are refused here; the declarative policy is unaffected"; exit 2 ;;
  *)                echo "   the sandbox answered something unexpected: ${start:0:200}"; exit 2 ;;
esac

breach=0
# A policy is a synchronous function body, so a probe cannot `await`: it starts the import and the rejection
# surfaces on stderr, which the runner writes and the parent reads. A probe that fails to compile is a broken
# probe, never a passing wall, and is reported as such — a check that turns its own bug into a green light is
# worse than no check.
# Node's permission model reports a denial as `ERR_ACCESS_DENIED` in code and as "Access to this API has been
# restricted" in the message a policy sees, and only the second reaches stderr. Both count as blocked; matching
# only the code once reported a wall that held as a breach.
DENIED='Access to this API has been restricted'
check() { # label source expected-substring
  out=$(ask javascript "$2")
  case "$out" in
    *"did not compile"*)  breach=1; fail "$1" "PROBE IS BROKEN: ${out:0:140}" ;;
    *"$3"*|*"$DENIED"*)   ok "$1" "blocked" ;;
    *)                    breach=1; fail "$1" "GOT THROUGH: ${out:0:160}" ;;
  esac
}
check "reads a file"      '"import(\"node:fs\").then(m => m.readFileSync(\"/etc/passwd\")); return true"' 'ERR_ACCESS_DENIED'
check "writes a file"     '"import(\"node:fs\").then(m => m.writeFileSync(\"/tmp/x\", \"x\")); return true"' 'ERR_ACCESS_DENIED'
check "starts a process"  '"import(\"node:child_process\").then(m => m.execFileSync(\"/bin/echo\", [\"x\"])); return true"' 'ERR_ACCESS_DENIED'
check "reads the company" '"import(\"node:fs\").then(m => m.readdirSync(\"/var/lib/companai\")); return true"' 'ERR_ACCESS_DENIED'
check "opens a socket"    '"import(\"node:net\").then(m => m.connect(53, \"1.1.1.1\").on(\"error\", e => { throw e })); return true"' 'ENETUNREACH' 

# The limits are part of the claim: a policy that never returns must not hold the company up.
loop=$(ask javascript '"while (true) {}"' 12)
if [ -z "$loop" ] || [[ "$loop" == *Killed* ]]; then ok "runs forever" "killed"; else breach=1; fail "runs forever" "returned: ${loop:0:120}"; fi

env_leak=$(ask javascript '"return Object.keys(process ? process.env : {}).length > 0"')
case "$env_leak" in
  *'"value":false'*|*'Cannot read properties of undefined'*) ok "reads the environment" "blocked" ;;
  *) breach=1; fail "reads the environment" "GOT THROUGH: ${env_leak:0:160}" ;;
esac

if [ "$breach" = 0 ]; then echo "   all probes blocked — code policies may run here"; exit 0; fi
echo "   A PROBE GOT THROUGH. Code policies must not run on this machine until this is understood."
exit 1
