#!/usr/bin/env bash
# Make sure the harness has a usable process sandbox for the personas' bash tool.
# Linux chain is bwrap, then the Landlock launcher. On Ubuntu 24.04+ bwrap is blocked for unprivileged users
# (kernel.apparmor_restrict_unprivileged_userns=1), so the Landlock launcher is what actually runs; it is a
# git-ignored static musl binary that is not built by the harness' `pnpm run build`. Build it here with
# musl-gcc when present, otherwise with zig as a musl C compiler. Without it every confined bash call fails
# closed with SANDBOX_UNAVAILABLE and the worker cannot even `ls`.
set -euo pipefail
HARNESS="${COMPANAI_HARNESS_DIR:-$(cd "$(dirname "$0")/.." && pwd)/../deepseek-harness}"
LL="$HARNESS/native/landlock-run"
[ "$(uname -s)" = Linux ] || exit 0
arch=$(node -p process.arch)
pkg="$LL/packages/linux-$arch"
bin="$pkg/bin/landlock-run"
src="$LL/packages/entry/src/main.c"
[ -f "$src" ] || { echo ">> sandbox: landlock-run source missing at $src"; exit 0; }
if [ ! -x "$bin" ] || [ "$src" -nt "$bin" ]; then
  mkdir -p "$(dirname "$bin")"
  flags=(-std=c11 -Os -Wall -Wextra -static -s -o "$bin" "$src")
  if command -v musl-gcc >/dev/null; then echo ">> sandbox: building landlock-run with musl-gcc"; musl-gcc "${flags[@]}"
  elif command -v zig >/dev/null; then echo ">> sandbox: building landlock-run with zig cc (musl)"; zig cc -target "$(uname -m)-linux-musl" "${flags[@]}"
  elif command -v gcc >/dev/null; then echo ">> sandbox: building landlock-run with gcc -static (no musl toolchain found)"; gcc "${flags[@]}"
  else echo ">> sandbox: no C compiler found (apt install musl-tools) — bash tool will fail closed"; exit 0; fi
fi
probe=$(cd "$HARNESS/packages/sandbox/sandbox-local" && node -e "const m=require('@deepseek-ai/node-addon-landlock-run');console.log(m.probe(m.launcherPath(),{timeoutMs:5000}))")
echo ">> sandbox: landlock-run probe = $probe"
if bwrap --ro-bind / / --unshare-user /bin/true 2>/dev/null; then echo ">> sandbox: bwrap usable"
else echo ">> sandbox: bwrap not usable (AppArmor userns restriction) — Landlock is used"; fi
[ "$probe" != unusable ]
