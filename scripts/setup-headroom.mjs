#!/usr/bin/env node
/**
 * setup-headroom.mjs — idempotent Headroom integration for a blank clone.
 *
 * - Verifies `headroom` binary (installs via `uv tool` if missing and `uv` is available).
 * - Ensures a persistent proxy deployment exists (reused by `headroom wrap`).
 * - Injects the `headroom` provider + MCP registration into the global
 *   opencode config so both `opencode` and `headroom wrap opencode` benefit.
 * - Keeps the project `opencode.json` (committed) as the portable layer;
 *   global injection is additive and never overwrites user providers.
 *
 * Usage:
 *   node scripts/setup-headroom.mjs              # auto setup, best-effort
 *   node scripts/setup-headroom.mjs --check      # verify only, non-mutating
 *   node scripts/setup-headroom.mjs --force      # re-apply even if healthy
 *   HEADROOM_PORT=8787 HEADROOM_BACKEND=anthropic node scripts/setup-headroom.mjs
 *
 * Called from `make headroom` and `pnpm postinstall` (best-effort).
 * Never fails the overall install — prints guidance instead.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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

function ensurePersistentDeployment(bin) {
  const scope = process.env.HEADROOM_SCOPE ?? 'user';
  const providersMode = process.env.HEADROOM_PROVIDERS ?? 'auto';

  if (!isForce && installStatus(bin)) {
    try {
      const manifestPath = join(homedir(), '.headroom', 'deploy', 'default', 'manifest.json');
      if (existsSync(manifestPath)) {
        const data = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const targets = data.targets ?? [];
        const manifestScope = data.scope ?? 'user';
        vlog(`existing deployment: scope=${manifestScope} targets=${targets.join(',')} port=${data.port}`);
        // If existing deployment already covers opencode (or auto) and scope matches, just ensure it is running
        const coversOpencode = targets.includes('opencode') || providersMode === 'auto';
        if (coversOpencode && !isCheck) {
          const start = run(bin, ['install', 'start'], { encoding: 'utf-8' });
          vlog(`install start: ${start.status} ${start.stdout?.slice(0, 200)} ${start.stderr?.slice(0, 200)}`);
          // Give proxy a moment and verify health
          const healthy = checkHealth(bin);
          if (healthy) {
            vlog('proxy healthy after start');
            return true;
          }
          warn('proxy not healthy after start — will re-apply');
        } else if (coversOpencode) {
          return true;
        }
        if (!coversOpencode) {
          log(`persistent deployment exists but missing opencode (targets: ${targets.join(', ')}) — re-applying …`);
        }
      }
    } catch (e) {
      vlog(`manifest read failed: ${e.message}`);
    }
  }
  if (isCheck) {
    warn('no healthy persistent deployment found — run `node scripts/setup-headroom.mjs` to create one');
    return false;
  }

  // Fresh install: default to user scope + auto detection (least invasive, matches `headroom deploy`).
  // Opencode provider injection is handled separately via `headroom wrap opencode --prepare-only`,
  // so user scope is sufficient. If HEADROOM_SCOPE=provider is set, use provider scope for direct
  // opencode.json mutation (see https://headroom-docs.vercel.app/docs/opencode#persistent-installs).
  let applyArgs;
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
    ];
  } else {
    // User scope (default): auto-detect tools, injects shell env for claude/etc., proxy always on
    applyArgs = [
      'install', 'apply',
      '--scope', scope,
      '--providers', providersMode,
      '--port', String(port),
      '--backend', backend,
    ];
    // When providers=auto, no --target needed; when manual, ensure opencode is included
    if (providersMode === 'manual') {
      applyArgs.push('--target', 'opencode');
      if (hasBinary('claude')) applyArgs.push('--target', 'claude');
    }
  }
  log(`creating persistent deployment: ${['headroom', ...applyArgs].join(' ')}`);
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

function ensureOpencodeProviderInjection(bin) {
  // `headroom wrap opencode --prepare-only` is the idempotent way to ensure
  // global opencode.json has the headroom provider + MCP without launching.
  // It snapshots the original to .headroom-backup for `headroom unwrap`.
  const opencodeBin = hasBinary('opencode') ? 'opencode' : null;
  if (!opencodeBin) {
    vlog('opencode not found — skipping wrap prepare (install opencode: https://opencode.ai)');
    return true;
  }
  if (isCheck) {
    const configPath = join(homedir(), '.config', 'opencode', 'opencode.json');
    if (existsSync(configPath)) {
      try {
        const content = readFileSync(configPath, 'utf-8');
        if (content.includes('"headroom"') && content.includes('127.0.0.1:8787')) {
          vlog('opencode.json already contains headroom provider');
          return true;
        }
        warn('opencode.json missing headroom provider — run setup without --check to inject');
        return false;
      } catch {
        return false;
      }
    }
    warn('opencode.json not found — will be created on first wrap/apply');
    return false;
  }

  log('injecting headroom provider into opencode config (prepare-only) …');
  // --prepare-only writes provider + mcp, does not launch or require proxy running
  const res = run(bin, ['wrap', 'opencode', '--prepare-only', '--port', String(port)], { stdio: 'inherit' });
  if (res.status !== 0) {
    warn(`\`headroom wrap opencode --prepare-only\` failed (exit ${res.status})`);
    // Non-fatal: project opencode.json already provides the provider for this repo.
    warn('Project ./opencode.json still provides headroom inside this repo; global opencode routing may be incomplete.');
    return false;
  }
  log('opencode provider injection done.');
  return true;
}

async function main() {
  log(`Headroom setup${isCheck ? ' (check)' : ''} — port=${port} backend=${backend}${isVerbose ? ' verbose' : ''}`);

  // 0. Verify project opencode.json exists (should be committed)
  const projectConfig = join(root, 'opencode.json');
  if (!existsSync(projectConfig)) {
    warn(`project ${projectConfig} missing — expected to be committed (provides headroom provider for this repo)`);
  } else {
    vlog(`project opencode.json found`);
  }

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

  // 2. Provider injection for opencode global config (idempotent, creates backup)
  // Do this even if deployment failed, because wrap's ephemeral proxy still benefits.
  ensureOpencodeProviderInjection(bin);

  // 3. Health check
  if (hadDeployment) {
    const healthy = checkHealth(bin);
    if (healthy) log('Headroom is healthy (proxy reachable, opencode routed).');
    else warn('Headroom installed but doctor reports failures — run `headroom doctor` for details.');
  }

  log('Done. Use:');
  log('  headroom wrap opencode              # recommended: proxy + opencode with compression');
  log('  headroom doctor                     # health check');
  log('  headroom unwrap opencode            # remove Headroom from opencode.json');
  if (isCheck && !hadDeployment) process.exit(1);
}

main().catch(e => {
  console.error(`[headroom-setup] fatal: ${e.stack ?? e.message}`);
  process.exit(isCheck ? 1 : 0);
});
