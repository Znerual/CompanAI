#!/usr/bin/env bash
# Boot dsh web with CompanAI, authenticate with the launch token, expose `api <op> <json>` helper. Source or run.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-3092}"
LOG="${LOG:-$ROOT/dsh_home/smoke.log}"
JAR="${JAR:-$ROOT/dsh_home/smoke.cookies}"
mkdir -p "$ROOT/dsh_home"; rm -f "$JAR"
( bash "$ROOT/scripts/dsh.sh" -- --no-open --port "$PORT" > "$LOG" 2>&1 & echo $! > "$ROOT/dsh_home/smoke.pid" )
for i in $(seq 1 90); do
  if grep -q "dsh web: http" "$LOG" 2>/dev/null; then break; fi
  if grep -qi "plugin tree failed\|host preparation failed" "$LOG" 2>/dev/null; then echo "BOOT FAILED"; tail -40 "$LOG"; exit 1; fi
  sleep 1
done
URL=$(grep -o "http://127.0.0.1:$PORT/?token=[A-Za-z0-9_-]*" "$LOG" | head -1)
[ -n "$URL" ] || { echo "no launch URL"; tail -40 "$LOG"; exit 1; }
curl -s -o /dev/null -c "$JAR" -b "$JAR" -L "$URL"
api() { curl -s -b "$JAR" -H 'content-type: application/json' -X POST "http://127.0.0.1:$PORT/companai/api/$1" -d "${2:-{\}}"; echo; }
export -f api; export JAR PORT
echo "BOOTED $URL"
