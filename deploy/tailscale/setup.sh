#!/usr/bin/env bash
# Everything the always-on box needs to be reachable from outside the LAN, and nothing else. Run as root, on the box:
#
#   sudo bash /srv/companai/deploy/tailscale/setup.sh
#
# `deploy/provision.sh` calls this at the end, so a full provision does all of it too. It lives on its own because
# the reachability part is the part you run again after joining the tailnet, and rebuilding the whole company to
# rewrite one DNS record is a poor trade.
#
# Idempotent, and safe to run before the tailnet exists: it installs, offers to join, and writes what it can.
#
# It grants reachability and nothing else. Authelia still authenticates the person and the harness still wants its
# cookie — see docs/adr/0023-a-tailnet-grants-reachability-not-identity.md.
set -euo pipefail

HOSTNAME_FQDN="${COMPANAI_HOSTNAME:-companai.lan}"
TS_TAGS="${TS_TAGS:-tag:server}"
POLICY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/policy.hujson"

[ "$(id -u)" = 0 ] || { echo "run this as root: sudo bash $0" >&2; exit 1; }
say() { printf '\n== %s\n' "$1"; }
export DEBIAN_FRONTEND=noninteractive

say "tailscale"
# WireGuard between peers, and a hosted control plane that holds keys and machine names and never sees traffic.
if ! command -v tailscale >/dev/null; then
  . /etc/os-release
  apt-get install -y -qq curl ca-certificates gnupg
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL "https://pkgs.tailscale.com/stable/$ID/$VERSION_CODENAME.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL "https://pkgs.tailscale.com/stable/$ID/$VERSION_CODENAME.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -qq
  apt-get install -y -qq tailscale
  echo "installed $(tailscale version | head -1)"
else
  echo "already installed: $(tailscale version | head -1)"
fi
systemctl enable --now tailscaled >/dev/null

# No auth key is stored on this box. A reusable key that can add machines to the tailnet, left on the machine it
# already joined, buys an unattended rebuild and costs a credential worth stealing. Joining is interactive, once.
TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
if [ -z "$TS_IP" ]; then
  say "joining the tailnet"
  echo "This box is not on a tailnet yet. Before it can claim $TS_TAGS, that tag has to exist:"
  echo "  1. open https://login.tailscale.com/admin/acls"
  echo "  2. paste $POLICY"
  echo "  3. save"
  echo "tailscale up refuses a tag the tailnet has never heard of, so this is not optional."
  echo
  if [ -t 0 ]; then
    read -r -p "Done that? Press enter to run 'tailscale up --advertise-tags=$TS_TAGS', or Ctrl-C to stop. "
    tailscale up --advertise-tags="$TS_TAGS"
    TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
  else
    echo "no terminal here, so run it yourself and then run this script again:"
    echo "    sudo tailscale up --advertise-tags=$TS_TAGS"
  fi
fi
[ -n "$TS_IP" ] && echo "this box is on the tailnet at $TS_IP"

say "$HOSTNAME_FQDN, from outside the LAN"
# The router answers this name on the LAN and nowhere else, and no subnet is routed over the tailnet, so a device
# away from home cannot resolve the name that the certificate and the session cookie are both bound to. dnsmasq
# answers that one name with this box's tailnet address, and the tailnet's DNS settings are told to send it queries
# for that name and nothing else. On the LAN the answer becomes the tailnet address too, for anything with Tailscale
# running: one name, one answer, everywhere.
#
# Its own instance, its own unit, and deliberately NOT a file in /etc/dnsmasq.d. Debian's packaged dnsmasq loads
# every file in that directory into one shared process, and Ubuntu ships /etc/dnsmasq.d/ubuntu-fan there with
# `bind-interfaces` in it — which is mutually exclusive with the `bind-dynamic` this needs, so the service died with
# "cannot set --bind-interfaces and --bind-dynamic" and answered nothing. A second instance cannot be argued with by
# a package, and it can be ordered after tailscaled, which the packaged unit is not.
#
# bind-dynamic rather than bind-interfaces: tailscale0 does not exist until tailscaled is up, and a resolver that
# refuses to start before the VPN does is a resolver that fails on every reboot. Binding that one interface also
# keeps port 53 clear of systemd-resolved, which owns 127.0.0.53 on this host and stays the box's own resolver.
apt-get install -y -qq dnsmasq-base
# An earlier version of this script dropped a file in the shared directory and installed the packaged service.
# Both have to go, or two processes fight over tailscale0:53.
rm -f /etc/dnsmasq.d/companai.conf
if systemctl list-unit-files dnsmasq.service >/dev/null 2>&1 && systemctl cat dnsmasq.service >/dev/null 2>&1; then
  systemctl disable --now dnsmasq >/dev/null 2>&1 || true
  echo "the packaged dnsmasq.service is stopped and disabled; this box uses companai-dns.service instead"
fi
{
  echo "# written by deploy/tailscale/setup.sh — edit there, not here"
  echo "interface=tailscale0"
  echo "bind-dynamic"
  echo "no-resolv"
  echo "no-hosts"
  echo "no-poll"
  # `[ -n ... ] && echo` would be the last command in this group, so an empty TS_IP would make the group fail and
  # `set -e` would end the script here, before the firewall is ever written.
  if [ -n "$TS_IP" ]; then echo "address=/$HOSTNAME_FQDN/$TS_IP"; fi
} > /etc/dnsmasq-companai.conf
cat > /etc/systemd/system/companai-dns.service <<'UNIT'
# Answers one name for tailnet peers, and nothing else. Written by deploy/tailscale/setup.sh.
[Unit]
Description=companai.lan, for tailnet peers
Documentation=file:///srv/companai/deploy/README.md
After=network-online.target tailscaled.service
Wants=tailscaled.service

[Service]
ExecStart=/usr/sbin/dnsmasq --keep-in-foreground --conf-file=/etc/dnsmasq-companai.conf --pid-file=
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable companai-dns >/dev/null
systemctl restart companai-dns || echo "WARNING: companai-dns did not start — systemctl status companai-dns"
if [ -n "$TS_IP" ]; then
  echo "answering $HOSTNAME_FQDN with $TS_IP, on tailscale0 only"
  # Prove it rather than claim it: a resolver that starts and answers nothing looks identical from here.
  command -v dig >/dev/null && dig +short +time=2 +tries=1 "@$TS_IP" "$HOSTNAME_FQDN" | sed 's/^/  dig says: /'
else
  echo "no address record yet — run this again once the box has joined"
fi

say "firewall"
# A second way in is the moment to say who may use either. The box answered :443 to the whole LAN and nothing wrote
# that down; now it is written down. Routed traffic stays denied: this node advertises no subnets and is not an exit
# node, and turning it into one means poking a hole in exactly this policy (deploy/README.md).
#
# `|| true` on the reads is load-bearing. Under `set -euo pipefail` a failing `ip` inside a command substitution
# ends the script, and with stderr swallowed it ends it silently, before a single rule is written.
#
# The field `dev` sits in is not fixed: `default via 10.0.0.1 dev eth0 ...` puts it fifth, `default dev ppp0 ...`
# second. Find the word, take what follows it.
LAN_IF=$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "dev") {print $(i + 1); exit}}' || true)
LAN_NET=""
if [ -n "$LAN_IF" ]; then
  LAN_NET=$(ip -4 route show dev "$LAN_IF" proto kernel scope link 2>/dev/null | awk '{print $1; exit}' || true)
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
  # dnsmasq answers this one name for tailnet peers only; the LAN has the router for that.
  ufw allow from 100.64.0.0/10 to any port 53 >/dev/null
  ufw allow from fd7a:115c:a1e0::/48 to any port 53 >/dev/null
  # WireGuard's own port. Tailscale works without it by punching outward, and falls back to a relay when that fails;
  # opening it is what lets the other side punch back, which is the difference between `direct` and `relay` in
  # `tailscale status`.
  ufw allow 41641/udp >/dev/null
  ufw --force enable >/dev/null
  ufw status verbose | sed 's/^/  /'
fi

say "what is left, in the admin console"
if [ -n "$TS_IP" ]; then
  echo "  1. Machines, this box: turn key expiry OFF (a tagged server that logs itself out fails unwatched)"
  echo "  2. DNS: add nameserver $TS_IP, restricted to $HOSTNAME_FQDN — that name, not the whole .lan"
  echo "  3. install Tailscale on your laptop and phone, join the same tailnet"
  echo "  4. off the LAN: https://$HOSTNAME_FQDN/companai/"
  echo
  echo "then check the path is direct rather than relayed: tailscale status"
else
  echo "  join the tailnet, then run this script again:"
  echo "    sudo tailscale up --advertise-tags=$TS_TAGS"
fi
