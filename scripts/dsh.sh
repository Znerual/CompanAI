#!/usr/bin/env bash
# Launch DeepSeek Harness (sibling checkout) with the CompanAI dev overlay mounted from source.
#   pnpm dsh                      # web UI on http://127.0.0.1:3080 (console at /companai/)
#   pnpm dsh --dump-config        # show the composed plugin tree
#   pnpm dsh -- --port 3090 --no-open
# Env (or ./.env): LM_STUDIO_API_KEY, OPENROUTER_API_KEY, MISTRAL_API_KEY, COMPANAI_PRIMARY_PROVIDER/MODEL, COMPANAI_FALLBACK_*, COMPANAI_LARGE_*, COMPANAI_EMBEDDINGS_*
# Headroom (tool-result compression proxy in front of every provider): COMPANAI_HEADROOM_ENABLED=0 bypasses it;
# COMPANAI_HEADROOM_PROXY_URL overrides it (default http://127.0.0.1:8787/v1). Proxy down → automatic bypass + warning. See README "Headroom".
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
# Same for the hosted keys: an `export MISTRAL_API_KEY=` (large tier) / `export OPENROUTER_API_KEY=` (Sonar web search) line in ~/.bashrc is picked up.
for k in MISTRAL_API_KEY OPENROUTER_API_KEY; do
  if [ -z "$(eval echo "\${$k:-}")" ] && [ -f "$HOME/.bashrc" ]; then eval "$(grep -E "^export $k=" "$HOME/.bashrc" | tail -1)" || true; fi
done
[ -n "${LM_STUDIO_API_KEY:-}" ] || echo "warning: LM_STUDIO_API_KEY not set — the lmstudio route will fail; only the large tier (Mistral) has a route, so most runs fail" >&2
# Headroom proxy: all llm-pi-ai providers route through it unless COMPANAI_HEADROOM_ENABLED=0.
# Down → try to restart the persistent deployment; still down → launch WITHOUT the proxy (direct upstreams) and say so
# loudly. Never launch pointed at a dead proxy: every persona call would fail, including the free LM Studio route.
if [ "${COMPANAI_HEADROOM_ENABLED:-1}" != "0" ]; then
  _hr_url="${COMPANAI_HEADROOM_PROXY_URL:-http://127.0.0.1:8787/v1}"
  _hr_health="$(printf '%s' "$_hr_url" | sed -E 's#(https?://[^/]+).*#\1#')/health"
  _hr_up() { curl -s --max-time 3 "$_hr_health" >/dev/null 2>&1; }
  if ! _hr_up; then
    echo "!! HEADROOM DOWN: $_hr_health not reachable — restarting the persistent deployment (headroom install start)…" >&2
    (command -v headroom >/dev/null 2>&1 && headroom install start >/dev/null 2>&1) || true
    for _i in 1 2 3 4 5 6 7 8 9 10; do _hr_up && break; sleep 1; done
  fi
  if _hr_up; then
    echo "headroom proxy up at $_hr_url (tool-result compression only; COMPANAI_HEADROOM_ENABLED=0 bypasses)" >&2
  else
    echo "!! HEADROOM STILL DOWN — launching WITHOUT the proxy: personas talk to LM Studio/Mistral directly, no context compression." >&2
    echo "!! Fix: node scripts/setup-headroom.mjs   (then make restart). Check: headroom install status / headroom doctor." >&2
    export COMPANAI_HEADROOM_ENABLED=0
  fi
  unset _hr_url _hr_health _i; unset -f _hr_up
fi
cd "$HARNESS"
exec pnpm dsh --profile web --patch "$ROOT/companai.dev.patch.yml" "$@"
