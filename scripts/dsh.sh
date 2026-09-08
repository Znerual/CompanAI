#!/usr/bin/env bash
# Launch DeepSeek Harness (sibling checkout) with the CompanAI dev overlay mounted from source.
#   pnpm dsh                      # web UI on http://127.0.0.1:3080 (console at /companai/)
#   pnpm dsh --dump-config        # show the composed plugin tree
#   pnpm dsh -- --port 3090 --no-open
# Env (or ./.env): LM_STUDIO_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY, COMPANAI_PRIMARY_PROVIDER/MODEL, COMPANAI_FALLBACK_*, COMPANAI_LARGE_*, COMPANAI_EMBEDDINGS_*
# Headroom (dsh + persona LLM compression): COMPANAI_HEADROOM_ENABLED=0 bypasses the proxy;
# COMPANAI_HEADROOM_PROXY_URL overrides it (default http://127.0.0.1:8787/v1). See README "Headroom".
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
# Same for the hosted routes: an `export MISTRAL_API_KEY=` / `export OPENROUTER_API_KEY=` line in ~/.bashrc is picked up.
for k in MISTRAL_API_KEY OPENROUTER_API_KEY; do
  if [ -z "$(eval echo "\${$k:-}")" ] && [ -f "$HOME/.bashrc" ]; then eval "$(grep -E "^export $k=" "$HOME/.bashrc" | tail -1)" || true; fi
done
[ -n "${LM_STUDIO_API_KEY:-}" ] || echo "warning: LM_STUDIO_API_KEY not set — the lmstudio route will fail and runs fall back to OpenRouter" >&2
# Headroom proxy check: all llm-pi-ai providers route through it unless COMPANAI_HEADROOM_ENABLED=0.
# Best-effort — never blocks launch; `node scripts/setup-headroom.mjs` (re)creates the deployment.
if [ "${COMPANAI_HEADROOM_ENABLED:-1}" != "0" ]; then
  _hr_url="${COMPANAI_HEADROOM_PROXY_URL:-http://127.0.0.1:8787/v1}"
  _hr_health="$(printf '%s' "$_hr_url" | sed -E 's#(https?://[^/]+).*#\1#')/health"
  if ! curl -s --max-time 5 "$_hr_health" >/dev/null 2>&1; then
    echo "headroom proxy not reachable at $_hr_health — trying \`headroom install start\` (or run \`node scripts/setup-headroom.mjs\`)…" >&2
    (command -v headroom >/dev/null 2>&1 && headroom install start >/dev/null 2>&1) || true
    sleep 2
    curl -s --max-time 5 "$_hr_health" >/dev/null 2>&1 \
      || echo "warning: headroom proxy still down — dsh/persona LLM calls will fail; bypass with COMPANAI_HEADROOM_ENABLED=0 or fix with \`node scripts/setup-headroom.mjs\`" >&2
  fi
  unset _hr_url _hr_health
fi
cd "$HARNESS"
exec pnpm dsh --profile web --patch "$ROOT/companai.dev.patch.yml" "$@"
