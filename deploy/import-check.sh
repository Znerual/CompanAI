#!/usr/bin/env bash
# Proves, on the box and before the service is restarted, that the CompanAI code about to run can be imported
# against the harness that is installed there.
#
# The two are deployed separately and the plugin runs from source, so nothing before the restart ever loaded the
# code: a CompanAI commit that imported an export the box's harness did not have yet booted into
#   SyntaxError: The requested module '@deepseek-ai/dsh-system-prompt' does not provide an export named ...
# and systemd restarted that boot 18 times in four minutes. Loading the runtime's entry module here costs one tsx
# compile and fails the deploy while the old service is still up and serving.
#
# Runs from the harness checkout so `tsx` and the `@deepseek-ai/*` packages resolve the way scripts/dsh.sh
# resolves them; `--conditions=companai-source` is the same switch dsh.sh sets. Importing `index.ts` evaluates
# module bodies only — the plugin does nothing until the harness calls `apply`.
#
# Usage: import-check.sh [companai-root] [harness-dir]      exit 0 importable, 1 not
set -euo pipefail
SRV=${1:-/srv/companai}
HARNESS=${2:-/srv/deepseek-harness}
cd "$HARNESS"
export COMPANAI_ROOT="$SRV"
if node --import tsx/esm --conditions=companai-source -e "await import('$SRV/packages/runtime/src/index.ts')"; then
  echo ">> import check passed: the runtime loads against the harness on this box"
else
  echo "!! import check failed: the CompanAI code cannot load against the harness on this box; the running service was left alone" >&2
  exit 1
fi
