#!/usr/bin/env node
/**
 * setup-headroom.mjs — idempotent Headroom integration for a blank clone.
 *
 * Primary: dsh + CompanAI personas. The persistent proxy must accept the dsh
 * upstreams (LMStudio LAN, OpenRouter, Mistral) as per-request
 * `x-headroom-base-url` targets, so this script sets HEADROOM_ALLOWED_BASE_URLS
 * on the deployment (the proxy's SSRF guard rejects private hosts otherwise).
 * `companai.dev.patch.yml` routes every llm-pi-ai provider through the proxy.
 *
 * Proxy posture (set as deployment env, checked on every run): telemetry OFF, savings profile `general` +
 * HEADROOM_COMPRESS_USER_MESSAGES=0 so only tool results are compressed — persona/system prompts, step briefs
 * and juror evidence (user messages) pass through byte-exact. Mode `cache` (delta-only, no prefix-cache bust).
 *
 * OpenCode is NOT touched: this script never edits ~/.config/opencode. The committed project `opencode.json` only
 * registers the Headroom MCP server; `headroom wrap opencode` is a manual, per-user choice.
 *
 * - Verifies `headroom` binary (installs via `uv tool` if missing and `uv` is available).
 * - Ensures a persistent proxy deployment exists (reused by dsh patch routing + `headroom wrap`).
 *
 * Usage:
 *   node scripts/setup-headroom.mjs              # auto setup, best-effort
 *   node scripts/setup-headroom.mjs --check      # verify only, non-mutating
 *   node scripts/setup-headroom.mjs --force      # re-apply even if healthy
 *   HEADROOM_PORT=8787 HEADROOM_BACKEND=anthropic node scripts/setup-headroom.mjs
 *
 * Called from `make setup` (`make headroom`) only — NOT from `pnpm postinstall` (installs a Python tool, a user
 * service and edits ~/.config/opencode: too much for `pnpm install`).
 * Never fails the overall install — prints guidance instead.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const isCheck = args.includes('--check');
const isForce = args.includes('--force');
const isVerbose = args.includes('--verbose') || process.env.HEADROOM_SETUP_VERBOSE === '1';
const port = parseInt(process.env.HEADROOM_PORT ?? '8787', 10);
const backend = process.env.HEADROOM_BACKEND ?? 'anthropic';

function log(msg) {
  console.log(`[headroom-setup] ${msg}`);
}
function warn(msg) {
  console.warn(`[headroom-setup] WARN: ${msg}`);
}
function vlog(msg) {
  if (isVerbose) console.log(`[headroom-setup] ${msg}`);
}
function run(cmd, runArgs, opts = {}) {
  const res = spawnSync(cmd, runArgs, { encoding: 'utf-8', ...opts });
  return res;
}
function hasBinary(name) {
  const res = run('which', [name]);
  return res.status === 0;
}
function headroomBin() {
  const res = run('which', ['headroom']);
  if (res.status === 0) return res.stdout.trim();
  // uv tool installs to ~/.local/bin/headroom
  const uvPath = join(homedir(), '.local', 'bin', 'headroom');
  if (existsSync(uvPath)) return uvPath;
  return null;
}

function ensureHeadroomBinary() {
  let bin = headroomBin();
  if (bin) {
    vlog(`found headroom at ${bin}`);
    return bin;
  }
  if (isCheck) {
    warn('headroom not found (expected at ~/.local/bin/headroom or PATH)');
    return null;
  }
  // Try to install via uv if available
  if (hasBinary('uv')) {
    log('headroom not found — installing via `uv tool install headroom-ai` …');
    const res = run('uv', ['tool', 'install', 'headroom-ai'], { stdio: 'inherit' });
    if (res.status === 0) {
      bin = headroomBin();
      if (bin) {
        log(`installed headroom at ${bin}`);
        return bin;
      }
    }
    warn('`uv tool install headroom-ai` finished but headroom still not on PATH');
  } else if (hasBinary('pipx')) {
    log('headroom not found — installing via `pipx install headroom-ai` …');
    const res = run('pipx', ['install', 'headroom-ai'], { stdio: 'inherit' });
    if (res.status === 0) {
      bin = headroomBin();
      if (bin) return bin;
    }
  } else {
    warn('headroom not found and neither `uv` nor `pipx` is available.');
    warn('Install manually: `uv tool install headroom-ai` (https://github.com/headroomlabs-ai/headroom)');
    warn('Or `pip install headroom-ai` then rerun `node scripts/setup-headroom.mjs`');
  }
  // As a last resort, try pip
  if (!bin && hasBinary('pip')) {
    log('trying `pip install headroom-ai --user` …');
    const res = run('pip', ['install', 'headroom-ai', '--user'], { stdio: 'inherit' });
    if (res.status === 0) bin = headroomBin();
  }
  if (!bin) {
    warn('headroom binary still not found — skipping persistent setup (run `headroom wrap opencode` manually after installing).');
  }
  return bin;
}

function headroomVersion(bin) {
  const res = run(bin, ['--version'], { encoding: 'utf-8' });
  if (res.status === 0) return res.stdout.trim();
  return null;
}

function checkHealth(bin) {
  const res = run(bin, ['doctor'], { encoding: 'utf-8' });
  if (res.stdout) vlog(res.stdout.slice(0, 800));
  if (res.status === 0) return true;
  // doctor exits 1 for warnings, 2 for failures. Consider 0/1 as "okay, proxy working"
  if (res.status === 1) return true;
  return false;
}

function installStatus(bin) {
  const res = run(bin, ['install', 'status'], { encoding: 'utf-8' });
  vlog(`install status exit ${res.status}: ${res.stdout?.slice(0, 500)}`);
  // If status succeeds, a deployment exists
  return res.status === 0;
}

/** Read .env (repo root) without executing it — setup runs before dsh.sh sources it. */
function readDotEnv() {
  const out = {};
  try {
    const p = join(root, '.env');
    if (!existsSync(p)) return out;
    for (const line of readFileSync(p, 'utf-8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(t);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      // strip trailing inline comment for unquoted values
      if (!m[2].trim().startsWith('"') && !m[2].trim().startsWith("'")) v = v.split('#')[0].trim();
      out[m[1]] = v;
    }
  } catch { /* ignore */ }
  return out;
}

const dotEnv = readDotEnv();
function envVal(name, fallback = '') {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  const d = dotEnv[name];
  if (d !== undefined && d !== '') return d;
  return fallback;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.hostname) return u.hostname.toLowerCase();
  } catch { /* ignore */ }
  return null;
}

/**
 * Hosts the Headroom proxy must accept as per-request `x-headroom-base-url` upstreams.
 * dsh routes lmstudio/openrouter/mistral through the proxy; LMStudio is a private LAN IP
 * which headroom's SSRF guard rejects unless allowlisted via HEADROOM_ALLOWED_BASE_URLS.
 * When that env is set, ONLY allowlisted hosts pass — so public upstreams must be listed too.
 */
function requiredUpstreamHosts() {
  const hosts = new Set(['api.openai.com', 'api.anthropic.com']);
  const urls = [
    envVal('LMSTUDIO_BASE_URL', 'http://192.0.2.10:11242/v1'),
    envVal('COMPANAI_OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1'),
    envVal('COMPANAI_MISTRAL_BASE_URL', 'https://api.mistral.ai/v1'),
  ];
  for (const u of urls) {
    const h = hostOf(u);
    if (h) hosts.add(h);
  }
  return [...hosts].sort();
}

/**
 * Deployment env the proxy must run with. Only tool results get compressed: user messages (step briefs, juror
 * evidence, meeting turns) and system prompts (personas) are protected. Telemetry is forced off.
 * `HEADROOM_SAVINGS_PROFILE` wins over `HEADROOM_COMPRESS_USER_MESSAGES` inside headroom (the profile is applied
 * on top of the env), so the profile must itself be one with compress_user=false (`general`); the explicit flag
 * is belt and braces for older runtimes without profiles.
 */
const PROXY_POSTURE = Object.freeze({
  HEADROOM_TELEMETRY: 'off',
  HEADROOM_MODE: 'cache',
  HEADROOM_SAVINGS_PROFILE: 'general',
  HEADROOM_COMPRESS_USER_MESSAGES: '0',
  HEADROOM_COMPRESS_SYSTEM_MESSAGES: '0',
});

function manifestPostureDrift(manifest) {
  const env = manifest?.base_env ?? {};
  return Object.entries(PROXY_POSTURE).filter(([k, v]) => String(env[k] ?? '') !== v).map(([k, v]) => `${k}=${v} (is: ${env[k] ?? 'unset'})`);
}

/** Live proxy config from GET /health — what is actually in force, not what the manifest says. */
async function liveProxyConfig() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

function livePostureProblems(health) {
  const cfg = health?.config ?? {};
  const problems = [];
  if (cfg.compress_user_messages === true) problems.push('compress_user_messages=true (user messages / step briefs would be rewritten)');
  if (cfg.compress_system_messages === true) problems.push('compress_system_messages=true (persona prompts would be rewritten)');
  const tel = health?.telemetry ?? health?.config?.telemetry;
  if (tel === true || tel === 'on') problems.push('telemetry on');
  return problems;
}

function manifestAllowedHosts(manifest) {
  const raw = manifest?.base_env?.HEADROOM_ALLOWED_BASE_URLS ?? '';
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean).sort();
}

function ensurePersistentDeployment(bin) {
  const scope = process.env.HEADROOM_SCOPE ?? 'user';
  const providersMode = process.env.HEADROOM_PROVIDERS ?? 'auto';
  const wantHosts = requiredUpstreamHosts();
  const wantAllowed = wantHosts.join(',');

  const readManifest = () => {
    try {
      const manifestPath = join(homedir(), '.headroom', 'deploy', 'default', 'manifest.json');
      if (!existsSync(manifestPath)) return null;
      return JSON.parse(readFileSync(manifestPath, 'utf-8'));
    } catch (e) {
      vlog(`manifest read failed: ${e.message}`);
      return null;
    }
  };

  if (!isForce && installStatus(bin)) {
    const data = readManifest();
    if (data) {
      const targets = data.targets ?? [];
      vlog(`existing deployment: scope=${data.scope ?? 'user'} targets=${targets.join(',')} port=${data.port} allowed=${data.base_env?.HEADROOM_ALLOWED_BASE_URLS ?? '(none)'}`);
      const hasHosts = wantHosts.every(h => manifestAllowedHosts(data).includes(h));
      const drift = manifestPostureDrift(data);
      if (!hasHosts) {
        log(`persistent deployment missing HEADROOM_ALLOWED_BASE_URLS for dsh upstreams (want: ${wantAllowed}) — re-applying …`);
      } else if (drift.length) {
        log(`persistent deployment posture drift: ${drift.join(', ')} — re-applying …`);
      } else if (!isCheck) {
        const start = run(bin, ['install', 'start'], { encoding: 'utf-8' });
        vlog(`install start: ${start.status} ${start.stdout?.slice(0, 200)} ${start.stderr?.slice(0, 200)}`);
        const healthy = checkHealth(bin);
        if (healthy) {
          vlog('proxy healthy after start');
          return true;
        }
        warn('proxy not healthy after start — will re-apply');
      } else {
        return true;
      }
    }
  }
  if (isCheck) {
    const data = readManifest();
    if (data) {
      const missing = wantHosts.filter(h => !manifestAllowedHosts(data).includes(h));
      if (missing.length) warn(`HEADROOM_ALLOWED_BASE_URLS missing dsh upstreams: ${missing.join(',')} — run setup without --check to fix`);
      else vlog(`HEADROOM_ALLOWED_BASE_URLS covers dsh upstreams: ${wantAllowed}`);
      const drift = manifestPostureDrift(data);
      if (drift.length) warn(`deployment posture drift: ${drift.join(', ')} — run setup without --check to fix`);
    } else {
      warn('no healthy persistent deployment found — run `node scripts/setup-headroom.mjs` to create one');
    }
    return false;
  }

  // Fresh install: default to user scope + auto detection (least invasive, matches `headroom deploy`).
  // Opencode provider injection is handled separately via `headroom wrap opencode --prepare-only`,
  // so user scope is sufficient. If HEADROOM_SCOPE=provider is set, use provider scope for direct
  // opencode.json mutation (see https://headroom-docs.vercel.app/docs/opencode#persistent-installs).
  // In both cases the proxy needs HEADROOM_ALLOWED_BASE_URLS so dsh's x-headroom-base-url
  // upstreams (incl. private LMStudio LAN) are accepted.
  let applyArgs;
  const extraEnv = ['--env', `HEADROOM_ALLOWED_BASE_URLS=${wantAllowed}`, ...Object.entries(PROXY_POSTURE).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--no-telemetry', '--mode', PROXY_POSTURE.HEADROOM_MODE];
  if (scope === 'provider') {
    const hasClaude = hasBinary('claude');
    const hasCodex = hasBinary('codex');
    const targets = ['opencode'];
    if (hasClaude) targets.push('claude');
    if (hasCodex) targets.push('codex');
    applyArgs = [
      'install', 'apply',
      '--scope', 'provider',
      '--providers', 'manual',
      ...targets.flatMap(t => ['--target', t]),
      '--port', String(port),
      '--backend', backend,
      ...extraEnv,
    ];
  } else {
    // User scope (default): auto-detect tools, injects shell env for claude/etc., proxy always on
    applyArgs = [
      'install', 'apply',
      '--scope', scope,
      '--providers', providersMode,
      '--port', String(port),
      '--backend', backend,
      ...extraEnv,
    ];
    // When providers=auto, no --target needed; when manual, ensure opencode is included
    if (providersMode === 'manual') {
      applyArgs.push('--target', 'opencode');
      if (hasBinary('claude')) applyArgs.push('--target', 'claude');
    }
  }
  stopStrayDeployments(bin);
  log(`creating persistent deployment: ${['headroom', ...applyArgs].join(' ')}`);
  log(`dsh upstreams allowlisted: ${wantAllowed}`);
  const res = run(bin, applyArgs, { stdio: 'inherit' });
  if (res.status !== 0) {
    warn(`\`headroom install apply\` failed (exit ${res.status}).`);
    warn('You can still use `headroom wrap opencode` which starts an ephemeral proxy.');
    warn('Provider-scope docs: https://headroom-docs.vercel.app/docs/opencode#persistent-installs');
    return false;
  }
  // Ensure service is actually running
  const startRes = run(bin, ['install', 'start'], { encoding: 'utf-8' });
  vlog(`post-apply start: ${startRes.status}`);
  log('persistent deployment ready.');
  return true;
}

/**
 * Other headroom deployment profiles (e.g. `headroom init` creates `init-user`, telemetry ON, mode token) hold the
 * same port and make the `default` service exit 3 on start. Stop them so the posture we apply is the one in force.
 */
function stopStrayDeployments(bin) {
  const deployDir = join(homedir(), '.headroom', 'deploy');
  if (!existsSync(deployDir)) return;
  for (const profile of readdirSync(deployDir)) {
    if (profile === 'default') continue;
    log(`stopping stray headroom deployment profile "${profile}" (holds the proxy port with its own posture)`);
    const res = run(bin, ['install', 'stop', '--profile', profile], { encoding: 'utf-8' });
    vlog(`install stop ${profile}: ${res.status} ${res.stdout?.slice(0, 200)} ${res.stderr?.slice(0, 200)}`);
  }
}

async function main() {
  log(`Headroom setup${isCheck ? ' (check)' : ''} — port=${port} backend=${backend}${isVerbose ? ' verbose' : ''}`);

  const bin = ensureHeadroomBinary();
  if (!bin) {
    if (isCheck) process.exit(1);
    // Don't fail postinstall — warn and exit 0
    warn('Skipping Headroom persistent setup (binary missing). Install headroom to enable compression:');
    warn('  uv tool install headroom-ai && node scripts/setup-headroom.mjs');
    process.exit(0);
  }

  const ver = headroomVersion(bin);
  if (ver) log(`headroom ${ver} at ${bin}`);

  // 1. Persistent deployment (systemd/launchd/cron) so proxy survives reboots and `headroom wrap` reuses it
  const hadDeployment = ensurePersistentDeployment(bin);

  // 3. Health check
  if (hadDeployment) {
    const healthy = checkHealth(bin);
    if (healthy) log(`Headroom is healthy (proxy reachable; dsh upstreams allowlisted: ${requiredUpstreamHosts().join(',')}).`);
    else warn('Headroom installed but doctor reports failures — run `headroom doctor` for details.');
  }
  const live = await liveProxyConfig();
  if (live) {
    const problems = livePostureProblems(live);
    if (problems.length) warn(`live proxy posture wrong: ${problems.join('; ')} — another headroom process may hold port ${port}; \`headroom install status\`, stop it, rerun setup`);
    else log(`live proxy posture ok: tool results only (compress_user=${live.config?.compress_user_messages}, compress_system=${live.config?.compress_system_messages}), mode=${live.config?.mode ?? live.deployment?.preset ?? '?'}, telemetry off`);
    if (isCheck && problems.length) process.exit(1);
  }

  log('Done. dsh + personas route via the proxy (see companai.dev.patch.yml); bypass with COMPANAI_HEADROOM_ENABLED=0 (automatic when the proxy is down at launch).');
  log('  headroom doctor                     # health check');
  log('  headroom install status             # persistent deployment (must be profile "default", telemetry off)');
  if (isCheck && !hadDeployment) process.exit(1);
}

main().catch(e => {
  console.error(`[headroom-setup] fatal: ${e.stack ?? e.message}`);
  process.exit(isCheck ? 1 : 0);
});
