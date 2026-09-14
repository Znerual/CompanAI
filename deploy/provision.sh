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
ENV
  chmod 600 "$ETC/env"
  echo "created $ETC/env — put the model keys in it"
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
for step in "cd $HARNESS && corepack pnpm install --frozen-lockfile && corepack pnpm build" \
            "cd $SRV && corepack pnpm install && corepack pnpm build:ui"; do
  echo "--- $step" >> "$BUILD_LOG"
  if ! as_companai "$step" >> "$BUILD_LOG" 2>&1; then
    build_ok=0
    echo "BUILD FAILED: $step"
    tail -40 "$BUILD_LOG"
    break
  fi
done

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

say "the tailnet"
# Remote access is a Tailscale node on this box: WireGuard between peers, and a hosted control plane that holds
# keys and machine names and never sees traffic. It grants reachability and nothing else — the console still wants
# Authelia and the harness still wants its cookie (ADR 0023).
if ! command -v tailscale >/dev/null; then
  . /etc/os-release
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$VERSION_CODENAME.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/$VERSION_CODENAME.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -qq
  apt-get install -y -qq tailscale
fi
systemctl enable --now tailscaled >/dev/null
# No auth key is stored on the box. A reusable key that can add machines to the tailnet, left on the machine it
# already joined, buys an unattended rebuild and costs a credential worth stealing; joining is interactive, once.
TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
if [ -n "$TS_IP" ]; then
  echo "this box is on the tailnet at $TS_IP"
else
  echo "not joined yet. Paste deploy/tailscale/policy.hujson into the admin console first — tag:server does not"
  echo "exist until its tagOwners do, and tailscale up refuses a tag the tailnet has never heard of. Then:"
  echo "    sudo tailscale up --advertise-tags=tag:server"
  echo "and run this script again."
fi

say "companai.lan, from outside the LAN"
# The router answers companai.lan on the LAN and nowhere else, and no subnet is routed over the tailnet, so a device
# away from home cannot resolve the name that the certificate and the session cookie are both bound to. dnsmasq
# answers that one name with this box's tailnet address, and the tailnet's DNS settings are told to send it queries
# for companai.lan and nothing else (deploy/README.md). On the LAN the answer becomes the tailnet address too, for
# anything with Tailscale running: one name, one answer, everywhere.
#
# bind-dynamic rather than bind-interfaces: tailscale0 does not exist until tailscaled is up, and a resolver that
# refuses to start before the VPN does is a resolver that fails on every reboot. Binding that one interface also
# keeps port 53 clear of systemd-resolved, which owns 127.0.0.53 on this host and stays the box's own resolver.
install -d -m 0755 /etc/dnsmasq.d
{
  echo "# written by deploy/provision.sh — edit there, not here"
  echo "interface=tailscale0"
  echo "bind-dynamic"
  echo "no-resolv"
  echo "no-hosts"
  # `[ -n ... ] && echo` would be the last command in this group, so an empty TS_IP would make the group fail and
  # `set -e` would end the script here, on the first provision, before the firewall is ever written.
  if [ -n "$TS_IP" ]; then echo "address=/$HOSTNAME_FQDN/$TS_IP"; fi
} > /etc/dnsmasq.d/companai.conf
command -v dnsmasq >/dev/null || apt-get install -y -qq dnsmasq
systemctl restart dnsmasq || echo "WARNING: dnsmasq did not start — systemctl status dnsmasq"
if [ -z "$TS_IP" ]; then echo "no address record yet — rerun this script after joining the tailnet"; fi

say "firewall"
# A second way in is the moment to say who may use either. The box answered :443 to the whole LAN and nothing wrote
# that down; now it is written down. Routed traffic stays denied: this node advertises no subnets and is not an exit
# node, and turning it into one means poking a hole in exactly this policy (deploy/README.md).
#
# `|| true` on both reads is load-bearing. Under `set -euo pipefail` a failing `ip` inside a command substitution
# ends the script, and with stderr swallowed it ends it silently — after the "firewall" heading, before any rule is
# written and before anything is printed about what to do next.
# The field `dev` sits in is not fixed: `default via 10.0.0.1 dev eth0 ...` puts it fifth, `default dev ppp0 ...`
# second. Find the word, take what follows it.
LAN_IF=$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") {print $(i + 1); exit}}' || true)
LAN_NET=""
LAN_IP=""
if [ -n "$LAN_IF" ]; then
  LAN_NET=$(ip -4 route show dev "$LAN_IF" proto kernel scope link 2>/dev/null | awk '{print $1; exit}' || true)
  LAN_IP=$(ip -4 -o addr show dev "$LAN_IF" scope global 2>/dev/null | awk '{print $4; exit}' || true)
  LAN_IP="${LAN_IP%%/*}"
fi
# Whoever is running this over ssh right now. Their address is added explicitly, because provisioning from another
# subnet is normal — `make remote-provision REMOTE=user@192.0.2.30` — and the LAN rule below would not cover it.
ADMIN_IP=""
[ -n "${SSH_CLIENT:-}" ] && ADMIN_IP=$(echo "$SSH_CLIENT" | awk '{print $1}')

if [ "${COMPANAI_FIREWALL:-1}" != 1 ]; then
  echo "COMPANAI_FIREWALL=0 — the firewall is left exactly as it is"
elif [ -z "$LAN_NET" ] && [ -z "$ADMIN_IP" ] && [ -z "$TS_IP" ]; then
  # Enabling `deny incoming` with no rule that admits anybody is not a firewall, it is a drive to wherever the box
  # is plugged in. Write nothing, say so, let the operator decide.
  echo "NOT touching the firewall: no LAN subnet, no ssh client and no tailnet address could be determined,"
  echo "so every rule would admit nobody. Sort out the network, then run this again."
else
  apt-get install -y -qq ufw
  ufw --force default deny incoming >/dev/null
  ufw --force default allow outgoing >/dev/null
  ufw --force default deny routed >/dev/null
  # ssh first, always, and the admin's own address before anything that might be wrong about the subnet.
  [ -n "$ADMIN_IP" ] && ufw allow from "$ADMIN_IP" to any port 22 proto tcp >/dev/null
  # Both tailnet ranges. Tailscale gives every node a 100.64.0.0/10 address and a fd7a:115c:a1e0::/48 one, and
  # MagicDNS publishes both — ssh prefers the AAAA, so allowing only the v4 range makes the name time out.
  for net in ${LAN_NET:-} 100.64.0.0/10 fd7a:115c:a1e0::/48; do
    ufw allow from "$net" to any port 22 proto tcp >/dev/null
    ufw allow from "$net" to any port 443 proto tcp >/dev/null
    # Caddy listens on 80 only to redirect to 443. Closing it does not close a door, it swallows every bookmark
    # and every address typed without a scheme, with a timeout rather than a redirect.
    ufw allow from "$net" to any port 80 proto tcp >/dev/null
  done
  # dnsmasq answers companai.lan for tailnet peers only; the LAN has the router for that.
  ufw allow from 100.64.0.0/10 to any port 53 >/dev/null
  ufw allow from fd7a:115c:a1e0::/48 to any port 53 >/dev/null
  # WireGuard's own port. Tailscale works without it by punching outward, and falls back to a relay when that fails;
  # opening it is what lets the other side punch back, which is the difference between `direct` and `relay` in
  # `tailscale status`.
  ufw allow 41641/udp >/dev/null
  ufw --force enable >/dev/null
  ufw status verbose | sed 's/^/  /'
fi

say "done"
echo "console:  https://$HOSTNAME_FQDN/companai/"
# Not `hostname -I`: that lists every address, tailscale0's 100.x among them since tailscaled starts above, in an
# order nothing guarantees. A CGNAT address in the router's DNS is a name no LAN device can reach.
echo "next:     point $HOSTNAME_FQDN at ${LAN_IP:-the LAN address of this box} in the router's DNS, and trust Caddy's root on each device:"
echo "          docker compose -f $SRV/deploy/docker-compose.yml cp caddy:/data/caddy/pki/authorities/local/root.crt ./companai-root.crt"
echo "logs:     journalctl -u companai -f"
echo
echo "from outside the LAN, the parts that are not this machine's to do (deploy/README.md):"
echo "  1. admin console, Access controls: paste deploy/tailscale/policy.hujson (do this before joining:"
echo "     tag:server has to exist before the box can claim it)"
echo "  2. admin console, Machines, this box: turn key expiry OFF"
echo "  3. admin console, DNS: add nameserver ${TS_IP:-<the tailnet IP of this box>}, restricted to $HOSTNAME_FQDN"
echo "  4. on a phone or laptop, off the LAN: https://$HOSTNAME_FQDN/companai/"
