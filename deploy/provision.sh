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
chown -R companai:companai "$SRV" "$HARNESS"
sudo -u companai env HOME="$DATA" COMPANAI_HARNESS_DIR="$HARNESS" bash -lc "cd $HARNESS && corepack pnpm install --frozen-lockfile && corepack pnpm build" || \
  echo "harness build reported a problem — check it before starting the service"
sudo -u companai env HOME="$DATA" COMPANAI_HARNESS_DIR="$HARNESS" bash -lc "cd $SRV && corepack pnpm install && corepack pnpm build:ui"

say "services"
install -m 0644 "$SRV/deploy/systemd/companai.service" /etc/systemd/system/companai.service
systemctl daemon-reload
systemctl enable companai >/dev/null
(cd "$SRV" && docker compose -f deploy/docker-compose.yml up -d)
systemctl restart companai

say "done"
echo "console:  https://$HOSTNAME_FQDN/companai/"
echo "next:     point $HOSTNAME_FQDN at $(hostname -I | awk '{print $1}') in the router's DNS, and trust Caddy's root on each device:"
echo "          docker compose -f $SRV/deploy/docker-compose.yml cp caddy:/data/caddy/pki/authorities/local/root.crt ./companai-root.crt"
echo "logs:     journalctl -u companai -f"
