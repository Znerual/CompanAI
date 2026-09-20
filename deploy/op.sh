#!/usr/bin/env bash
# Calls one console operation from the box itself, over loopback, as `policy:deploy` (ADR 0029).
#
# The two gates are the ones scripts/remote-op.mjs describes: the harness's launch-token cookie, read from the
# journal, and CompanAI's operator identity, sent as headers. This file is the box-side half of that script and is
# also what a deploy runs inside its own ssh session, so that draining happens after the sudo password has been
# typed rather than before it: a drain waits for in-flight work, up to minutes, and a prompt that only appears after
# that wait is a prompt somebody has to sit and watch for.
#
# Usage: op.sh <op> [params-base64] [port]
# Params travel base64'd because they cross a shell on the way here and `{"reason":"costs $500"}` would otherwise
# arrive as `costs 00`. Prints the API's JSON answer; exit 1 if the API refused or could not be reached.
set -e
op=$1
params_b64=${2:-e30=}   # `{}`
port=${3:-3080}
[ -n "$op" ] || { echo 'usage: op.sh <op> [params-base64] [port]' >&2; exit 1; }
t=$(journalctl -u companai --no-pager -n 5000 | grep -ao 'token=[A-Za-z0-9_-]*' | tail -1)
if [ -z "$t" ]; then echo '!! no launch token in the journal; is the unit running?' >&2; exit 1; fi
jar=$(mktemp); body=$(mktemp)
trap 'rm -f "$jar" "$body"' EXIT
printf %s "$params_b64" | base64 -d > "$body"
curl -sS -o /dev/null -c "$jar" -b "$jar" -L "http://127.0.0.1:${port}/?$t"
# `--fail-with-body` keeps curl's exit status honest while still printing what the server said.
curl -sS --fail-with-body -b "$jar" \
  -H 'content-type: application/json' \
  -H 'remote-user: policy:deploy' \
  -H 'remote-groups: companai-admins' \
  -X POST "http://127.0.0.1:${port}/companai/api/$op" \
  -d @"$body"
