#!/usr/bin/env bash
# Provision the always-on machine. Run as root, on the box:
#
#   sudo bash /srv/companai/deploy/provision.sh
#
# `make remote-provision` copies the two checkouts over and runs this for you. It is idempotent: every step checks
# before it acts, so running it again after a change is safe.
#
# What it does NOT do: create accounts (that is users.yml, see ADR 0022), or give the machine its name on the
# network — companai.lan has to resolve to this box for every device that opens the console, which is a DHCP
# reservation plus a DNS entry on the router.
set -euo pipefail

HOSTNAME_FQDN="${COMPANAI_HOSTNAME:-companai.lan}"
SRV=/srv/companai
HARNESS=/srv/deepseek-harness
DATA=/var/lib/companai
ETC=/etc/companai
OWNER="${SUDO_USER:-root}"

[ "$(id -u)" = 0 ] || { echo "run this as root: sudo bash $0" >&2; exit 1; }
say() { printf '\n== %s\n' "$1"; }

say "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git make rsync gnupg docker.io docker-compose-v2

say "node 24 (the repo needs >=24; Ubuntu ships 22)"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
  chmod a+r /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs
fi
corepack enable
node -v

say "the account the company runs as"
# Never root: the personas' bash tool runs under this account, and Landlock confines paths, not privilege.
id -u companai >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin companai
usermod -aG docker companai
# The person who provisions keeps being able to drive Docker without sudo.
[ "$OWNER" = root ] || usermod -aG docker "$OWNER"

say "directories"
install -d -o companai -g companai -m 0750 "$DATA"
install -d -o companai -g companai -m 0755 "$SRV" "$HARNESS"
install -d -m 0750 "$ETC"

say "environment"
if [ ! -f "$ETC/env" ]; then
  umask 077
  cat > "$ETC/env" <<ENV
# Who is at the console (ADR 0017). Without COMPANAI_IDENTITY=1 the box serves one unnamed seat.
COMPANAI_IDENTITY=1
COMPANAI_HOSTNAME=$HOSTNAME_FQDN
COMPANAI_ADMIN_GROUP=companai-admins
# Model endpoints. Fill these in; the company runs with none of them, badly.
LM_STUDIO_API_KEY=
AIT_INTERN_LLM_API_KEY=
MISTRAL_API_KEY=
OPENROUTER_API_KEY=
# Where those endpoints are. Unset, the first has no address and the second is LM Studio on this machine.
# COMPANAI_AIT_BASE_URL=http://<host>:<port>/api
# LMSTUDIO_BASE_URL=http://<host>:<port>/v1
ENV
  chmod 600 "$ETC/env"
  echo "created $ETC/env — put the model keys and addresses in it"
else
  echo "$ETC/env exists, left alone"
fi

say "the name, on this box"
# Authelia and Caddy talk to each other under the public name, so it has to resolve here too, whatever the router says.
grep -q " $HOSTNAME_FQDN\b" /etc/hosts || echo "127.0.0.1 $HOSTNAME_FQDN" >> /etc/hosts

say "secrets and the first account"
install -d -o companai -g companai -m 0700 "$SRV/deploy/local"
[ -f "$SRV/deploy/local/caddy.env" ] || install -o companai -g companai -m 0600 /dev/null "$SRV/deploy/local/caddy.env"
if [ ! -f "$SRV/deploy/local/secrets.env" ]; then
  umask 077
  { echo "AUTHELIA_SESSION_SECRET=$(openssl rand -hex 32)"
    echo "AUTHELIA_STORAGE_ENCRYPTION_KEY=$(openssl rand -hex 32)"
    echo "AUTHELIA_IDENTITY_VALIDATION_RESET_PASSWORD_JWT_SECRET=$(openssl rand -hex 32)"; } > "$SRV/deploy/local/secrets.env"
  chown companai:companai "$SRV/deploy/local/secrets.env"
  echo "generated deploy/local/secrets.env"
fi
if [ ! -f "$SRV/deploy/local/users.yml" ]; then
  umask 077
  PW=$(openssl rand -base64 18 | tr -d '+/=' | cut -c1-20)
  HASH=$(docker run --rm authelia/authelia:4 authelia crypto hash generate argon2 --password "$PW" | sed 's/^Digest: //')
  ADMIN_USER="${ADMIN:-$OWNER}"
  cat > "$SRV/deploy/local/users.yml" <<YML
users:
  $ADMIN_USER:
    disabled: false
    displayname: '$ADMIN_USER'
    password: '$HASH'
    email: '$ADMIN_USER@$HOSTNAME_FQDN'
    groups:
      - 'companai-admins'
YML
  chown companai:companai "$SRV/deploy/local/users.yml"
  chmod 600 "$SRV/deploy/local/users.yml"
  echo "FIRST ADMIN: sign in as '$ADMIN_USER' with password: $PW"
  echo "             use it once, then enrol a passkey in the portal"
fi

say "build"
# The harness checkout carries an untracked leftover from the Python-era bridge (`@companai/dsh-bridge`). It has no
# lib/, nothing loads it, and tsdown stops the whole build on it. The copy on this machine is derived, never edited,
# so removing it here is safe and keeps the box building when a development checkout happens to hold one.
rm -rf "$HARNESS/packages/companai-bridge"
# Build output whose package is gone. A package deleted or renamed upstream leaves its `lib/` behind in a
# development checkout — `git switch` does not clean what it never tracked — and rsync carries that here. tsdown
# then bundles the stale `lib/` and fails on an export its source no longer has: `packages/settings/settings-file`
# stopped a whole deploy that way, still importing `SettingsProvider` from a settings package that had dropped it.
# A workspace package always has a `package.json`; a directory here without one is output with nothing behind it.
# Removing it also stops the `cannot delete non-empty directory` warnings, which are rsync refusing to remove these
# directories because `--exclude node_modules` protects what is left inside them.
while IFS= read -r orphan; do
  [ -n "$orphan" ] || continue
  echo "   removing build output with no package: ${orphan#"$HARNESS"/}"
  rm -rf "$orphan"
done < <(find "$HARNESS/packages" "$HARNESS/native" -mindepth 1 -maxdepth 2 -type d -not -path "*/node_modules*" \
  -exec test -e '{}/lib' -o -e '{}/node_modules' ';' -exec test ! -e '{}/package.json' ';' -print 2>/dev/null)
chown -R companai:companai "$SRV" "$HARNESS"
# COREPACK_ENABLE_DOWNLOAD_PROMPT=0 is not optional here: corepack asks before fetching the pinned pnpm, and there is
# no terminal to answer it, so the first build died at that prompt and took the rest of the provisioning with it.
# The harness stamps its browser build with the source commit, read from `git rev-parse HEAD`. The checkout here is
# a copy without its .git — history belongs on the machine the code is written on — so the hash is passed in, which
# is what DSH_CLIENT_COMMIT_HASH exists for. `make remote-provision` sends the real one.
COMMIT="${DSH_CLIENT_COMMIT_HASH:-$(git -C "$HARNESS" rev-parse HEAD 2>/dev/null || echo 0000000)}"
as_companai() {
  sudo -u companai env HOME="$DATA" XDG_CACHE_HOME="$DATA/.cache" PNPM_HOME="$DATA/.pnpm" \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 DSH_CLIENT_COMMIT_HASH="$COMMIT" \
    COMPANAI_HARNESS_DIR="$HARNESS" bash -c "$1"
}
install -d -o companai -g companai -m 0700 "$DATA/.cache" "$DATA/.pnpm"
BUILD_LOG=/var/log/companai-provision-build.log
: > "$BUILD_LOG"
build_ok=1
# `--prefer-offline --config.trust-lockfile=true`: pnpm 11 re-checks every lockfile entry against the registry for
# minimumReleaseAge, and over this box's link those requests time out. The lockfiles were verified where they were
# written; the box trusts them. Same line as BOX_INSTALL in the Makefile. Deploys fetch through the developer's
# machine (scripts/registry-proxy.mjs over a reverse ssh tunnel); provisioning still reaches the registry directly.
INSTALL="corepack pnpm install --frozen-lockfile --prefer-offline --config.trust-lockfile=true"
for step in "cd $HARNESS && $INSTALL && corepack pnpm build" \
            "cd $SRV && $INSTALL && corepack pnpm build:ui"; do
  echo "--- $step" >> "$BUILD_LOG"
  if ! as_companai "$step" >> "$BUILD_LOG" 2>&1; then
    build_ok=0
    echo "BUILD FAILED: $step"
    tail -40 "$BUILD_LOG"
    break
  fi
done

say "the policy sandbox"
# `bwrap` is what a code `Exploration policy` runs inside (ADR 0037). Ubuntu 24.04 restricts unprivileged user
# namespaces, which is exactly what bwrap needs, and root is the only place that can lift it — which is why this
# lives in provisioning rather than in the check itself. The sysctl is written to /etc/sysctl.d so it survives a
# reboot; without it the box refuses code policies after the next one, silently, until somebody runs a cycle.
#
# This is a real loosening of a kernel hardening default, taken deliberately: the box's whole job is to run this
# company, and the alternative is an AppArmor profile that has to be maintained per binary. It is not done on a
# laptop, and ADR 0037 says so.
if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" != 0 ]; then
  echo "kernel.apparmor_restrict_unprivileged_userns=0" > /etc/sysctl.d/60-companai-sandbox.conf
  sysctl -q -w kernel.apparmor_restrict_unprivileged_userns=0
  echo "unprivileged user namespaces enabled (persisted in /etc/sysctl.d/60-companai-sandbox.conf)"
fi
command -v bwrap >/dev/null || apt-get install -y -qq bubblewrap
# Proved as the account that will actually run one, not as root: root can reach things companai cannot, so a check
# that passes here and fails there is the only kind worth guarding against.
sandbox_rc=0
as_companai "COMPANAI_ROOT=$SRV bash $SRV/deploy/sandbox-check.sh" || sandbox_rc=$?
case "$sandbox_rc" in
  0) : ;;
  2) echo "code policies will be refused on this box; the declarative policy is unaffected" ;;
  *) echo "SANDBOX BREACH: a probe reached something it must not. Do not run code policies here." ;;
esac

say "the clock"
# Authelia refuses to start when the clock is more than 3 s off (its NTP startup check), and Caddy then answers 502 for
# everything. Ubuntu's chrony ships NTS-only pools (NTS-KE on port 4460), and while those are configured it does not
# select the plain NTP servers DHCP hands out. A network that blocks 4460 leaves chrony with no source it will use: the
# box ran free, drifted 16.5 s, and after the reboot on 2026-10-05 Authelia crash-looped until this was set.
# `authselectmode ignore` lets the LAN's own servers count. It gives up authenticated time, which matters little on a
# box whose DHCP already names the servers it should trust.
if [ -d /etc/chrony/conf.d ]; then
  CHRONY_CONF=/etc/chrony/conf.d/companai.conf
  if [ "$(cat "$CHRONY_CONF" 2>/dev/null)" != "authselectmode ignore" ]; then
    echo "authselectmode ignore" > "$CHRONY_CONF"
    systemctl restart chrony
  fi
  for i in $(seq 1 30); do
    [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ] && break
    sleep 1
  done
  chronyc -a makestep >/dev/null 2>&1 || true
  if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then
    echo "clock synchronised ($(chronyc -n tracking | awk -F': ' '/^Reference ID/ {print $2}'))"
  else
    echo "WARNING: the clock is not synchronised; Authelia will not start once it drifts past 3 s. See: chronyc sources"
  fi
fi

say "the GPU stack"
# The NVIDIA userland and the kernel module it talks to must be the same version, and the module only changes at a
# reboot. On 2026-10-09 the desktop's Software Updater moved the userland from 595.91 to 595.99 while 595.91 stayed
# loaded: NVML refused every client ("Driver/library version mismatch") and no experiment trained for a week, until
# the box was rebooted on 2026-10-16. Holding the packages stops every updater (unattended-upgrades, update-manager,
# a plain `apt upgrade`) from moving them on its own. The kernel meta packages are held too: Ubuntu builds each new
# kernel's NVIDIA module against one exact driver version, so a new kernel without its driver boots with no GPU at all.
# This gives up automatic kernel updates. To move the stack on purpose: drain, `apt-mark unhold` the packages that
# `apt-mark showhold` lists, `apt full-upgrade`, reboot, and run this again to hold the new versions.
if command -v nvidia-smi >/dev/null 2>&1; then
  GPU_PKGS=$(dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' 'nvidia-*' 'libnvidia-*' 'xserver-xorg-video-nvidia-*' 'linux-modules-nvidia-*' 'linux-*generic-hwe-*' 2>/dev/null | awk '$1 == "ii" {print $2}')
  # shellcheck disable=SC2086
  [ -n "$GPU_PKGS" ] && apt-mark hold $GPU_PKGS >/dev/null
  echo "held $(echo "$GPU_PKGS" | wc -w) NVIDIA and kernel packages"
  if nvidia-smi >/dev/null 2>&1; then
    echo "GPU answers ($(nvidia-smi --query-gpu=driver_version --format=csv,noheader))"
  else
    echo "WARNING: nvidia-smi fails: $(nvidia-smi 2>&1 | head -1). A version mismatch clears with a reboot."
  fi
fi

say "services"
install -m 0644 "$SRV/deploy/systemd/companai.service" /etc/systemd/system/companai.service
systemctl daemon-reload
systemctl enable companai >/dev/null
(cd "$SRV" && docker compose -f deploy/docker-compose.yml up -d)
if [ "$build_ok" = 1 ]; then
  systemctl restart companai
else
  # The proxy is up either way, so signing in works and the console says what is wrong behind it.
  echo "not starting the harness: the build failed. Full output in $BUILD_LOG"
  echo "fix it, then: sudo systemctl start companai"
fi

say "signing in once is enough"
# The secret is created by the harness on its first successful boot and loaded into memory at activation. Minting
# against a file written by a process that then failed produces a cookie signed with a secret nothing is using, and
# the only symptom is the login working and the console still asking for a launch token. So: wait for the harness to
# actually answer, then mint, then check the cookie against it.
for i in $(seq 1 90); do
  curl -fsS -o /dev/null "http://127.0.0.1:3080/companai/" 2>/dev/null && break
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:3080/companai/" 2>/dev/null)" = "401" ] && break
  sleep 1
done
if COOKIE=$(node "$SRV/deploy/mint-harness-cookie.mjs" "$DATA/.credentials.yaml" "$HOSTNAME_FQDN" 3650 2>/dev/null); then
  umask 077
  echo "DSH_COOKIE=$COOKIE" > "$SRV/deploy/local/caddy.env"
  chown companai:companai "$SRV/deploy/local/caddy.env"
  (cd "$SRV" && docker compose -f deploy/docker-compose.yml up -d --force-recreate caddy)
  # Prove it: the harness must accept this cookie, or the proxy is carrying a key to a lock that has been changed.
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $HOSTNAME_FQDN" -H "Cookie: $COOKIE" "http://127.0.0.1:3080/companai/")
  if [ "$code" = "401" ]; then
    echo "WARNING: the harness rejected the cookie just minted for it (401)."
    echo "         Its signing secret is in $DATA/.credentials.yaml; run this again once it has booted cleanly."
  else
    echo "the proxy now carries the harness cookie ($code); no launch token to paste"
  fi
else
  echo "could not mint the harness cookie yet — people will need the launch token once per browser."
  echo "run this again once the harness has booted: sudo bash $SRV/deploy/provision.sh"
fi

# Reachability from outside the LAN — Tailscale, the one DNS name, the firewall. Its own script because it is the
# part you run again after joining the tailnet, and rebuilding the company to rewrite one DNS record is a poor
# trade. It grants reachability and changes nothing about who may sign in (ADR 0023).
#
# COMPANAI_SKIP_TAILSCALE=1 leaves it alone, for a box that lives on the same network as the people using it. A
# tailnet that cannot make a direct connection relays through a DERP server, and that path measured 400 ms per
# round trip against 4 ms of server work — worth avoiding when the LAN is right there.
if [ "${COMPANAI_SKIP_TAILSCALE:-0}" = 1 ]; then
  say "tailscale (skipped)"
  echo "COMPANAI_SKIP_TAILSCALE=1 — not joining the tailnet and not touching its DNS."
  echo "The console is reachable at whatever address this box has on its own network;"
  echo "$HOSTNAME_FQDN resolves only where something answers for it (the router's DNS, or /etc/hosts per device)."
else
  COMPANAI_HOSTNAME="$HOSTNAME_FQDN" bash "$SRV/deploy/tailscale/setup.sh"
fi

say "done"
echo "console:  https://$HOSTNAME_FQDN/companai/"
# Not `hostname -I`: that lists every address, tailscale0's 100.x among them once Tailscale is up, in an order
# nothing guarantees. A CGNAT address in the router's DNS is a name no LAN device can reach.
LAN_IF=$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") {print $(i + 1); exit}}' || true)
LAN_IP=$(ip -4 -o addr show dev "${LAN_IF:-lo}" scope global 2>/dev/null | awk '{print $4; exit}' || true)
echo "next:     point $HOSTNAME_FQDN at ${LAN_IP%%/*} in the router's DNS, and trust Caddy's root on each device:"
echo "          docker compose -f $SRV/deploy/docker-compose.yml cp caddy:/data/caddy/pki/authorities/local/root.crt ./companai-root.crt"
echo "logs:     journalctl -u companai -f"
echo "remote:   deploy/README.md, and sudo bash $SRV/deploy/tailscale/setup.sh to redo just that part"
