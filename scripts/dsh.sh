#!/usr/bin/env bash
# Launch DeepSeek Harness (sibling checkout) with the CompanAI dev overlay mounted from source.
#   pnpm dsh                      # web UI on http://127.0.0.1:3080 (console at /companai/)
#   pnpm dsh --dump-config        # show the composed plugin tree
#   pnpm dsh -- --port 3090 --no-open
# Env (or ./.env): LM_STUDIO_API_KEY, AIT_INTERN_LLM_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY, COMPANAI_PRIMARY_PROVIDER/MODEL, COMPANAI_FALLBACK_*, COMPANAI_LARGE_*, COMPANAI_EMBEDDINGS_*
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HARNESS="${COMPANAI_HARNESS_DIR:-$ROOT/../deepseek-harness}"
export COMPANAI_ROOT="$ROOT"
# Resolve @companai/* workspace packages from source (no build step in the dev loop).
export NODE_OPTIONS="${NODE_OPTIONS:-} --conditions=companai-source"
export DSH_HOME="${DSH_HOME:-$ROOT/dsh_home}"
mkdir -p "$DSH_HOME"
if [ -f "$ROOT/.env" ]; then set -a; . "$ROOT/.env"; set +a; fi
# LM Studio token: LM_STUDIO_API_KEY (canonical, as in ~/.bashrc). Accept LMSTUDIO_API_KEY too; fall back to the ~/.bashrc export line
# because non-interactive shells do not source .bashrc.
if [ -z "${LM_STUDIO_API_KEY:-}" ] && [ -n "${LMSTUDIO_API_KEY:-}" ]; then export LM_STUDIO_API_KEY="$LMSTUDIO_API_KEY"; fi
if [ -z "${LM_STUDIO_API_KEY:-}" ] && [ -f "$HOME/.bashrc" ]; then eval "$(grep -E '^export LM_STUDIO_API_KEY=' "$HOME/.bashrc" | tail -1)" || true; fi
# Same for the other keys: an `export AIT_INTERN_LLM_API_KEY=` (the internal hosting that serves every tier's first
# Candidate, and the endpoint `Scoring` asks for logprobs), `export MISTRAL_API_KEY=` (large tier) or
# `export OPENROUTER_API_KEY=` (Sonar web search) line in ~/.bashrc is picked up.
for k in AIT_INTERN_LLM_API_KEY MISTRAL_API_KEY OPENROUTER_API_KEY; do
  if [ -z "$(eval echo "\${$k:-}")" ] && [ -f "$HOME/.bashrc" ]; then eval "$(grep -E "^export $k=" "$HOME/.bashrc" | tail -1)" || true; fi
done
[ -n "${AIT_INTERN_LLM_API_KEY:-}" ] || echo "warning: AIT_INTERN_LLM_API_KEY not set — ait-internal serves the first Candidate of every tier, so most turns fall through to the next one" >&2
[ -n "${COMPANAI_AIT_BASE_URL:-}" ] || echo "warning: COMPANAI_AIT_BASE_URL not set — the ait-internal route has no address, so turns fall through to the next Candidate" >&2
[ -n "${LM_STUDIO_API_KEY:-}" ] || echo "warning: LM_STUDIO_API_KEY not set — the lmstudio route will fail; only the large tier (Mistral) has a route, so most runs fail" >&2
# pnpm verifies node_modules against the lockfile before running a script, and without a terminal it aborts rather
# than fixing anything. Installing is `make setup`'s job; launching is this script's.
export npm_config_verify_deps_before_run="${npm_config_verify_deps_before_run:-false}"
cd "$HARNESS"
# COMPANAI_PATCH names an extra overlay applied after the dev one, last write wins per row. `make stack` points it at
# deploy/companai.lan.patch.yml, which turns identity on and admits the LAN name through the connection origin fence.
EXTRA=()
if [ -n "${COMPANAI_PATCH:-}" ]; then EXTRA=(--patch "$COMPANAI_PATCH"); fi
exec pnpm dsh --profile web --patch "$ROOT/companai.dev.patch.yml" "${EXTRA[@]}" "$@"
