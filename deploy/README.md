# Deploying CompanAI on the LAN

CompanAI has no authentication of its own and the harness it runs in carries none either. Both sit behind Caddy and
Authelia on the same machine, which authenticate the person and pass the name they authenticated in a request header.
See `docs/adr/0017-authentication-sits-in-front-of-the-harness.md` for why, and
`docs/adr/0018-an-operator-id-is-the-companys-own.md` for what CompanAI stores about a person.

| file | what it is |
|---|---|
| `provision.sh` | installs everything on the always-on machine. Run as root there, or via `make remote-provision` |
| `docker-compose.yml` | Caddy and Authelia, on host networking so the Caddyfile is the same here and there |
| `Caddyfile` | TLS with Caddy's internal CA, `forward_auth` to Authelia, proxy to the harness on loopback |
| `authelia/configuration.yml` | file-backed users, passkey login as the first factor; secrets come from the environment |
| `authelia/users.yml.example` | the roster; `companai-admins` is what makes an Operator an Admin |
| `companai.lan.patch.yml` | not a patch — the three environment variables that turn identity on, and why |
| `systemd/` | the unit for the harness, plus backups |
| `tailscale/README.md` | reaching the console from outside the LAN: how it is set up, how to use it, what went wrong on the way |
| `tailscale/setup.sh` | remote access on its own: Tailscale, the DNS record for the name, the firewall |
| `tailscale/policy.hujson` | the tailnet access policy, kept here to be reviewed and pasted; nothing on the box reads it |

The harness runs natively under systemd and only the proxy pair is containerised: the personas' bash tool is confined
by a Landlock binary built for the host (`scripts/sandbox.sh`), which a container would complicate for no gain.

**The one thing that must stay true:** nothing but the proxy may reach the harness. Anything that can talk to
`127.0.0.1:3080` directly can set `Remote-User` and be any Operator, including an admin. So the harness binds
loopback, and the proxy runs beside it rather than on another box.

## From this machine

The Makefile names no machine of its own. Copy `local.mk.example` to `local.mk` (ignored by git) once and set
`REMOTE` (ssh destination of the box) and `HOSTNAME` (the name the console is served under, the one in `Caddyfile`);
the targets below then need no arguments. A variable passed on the command line overrides the file.

```bash
make stack                      # the whole thing locally, login included, at https://companai.lan/companai/
make stack-trust                # install Caddy's root so the browser stops warning
make remote-provision                     # install it all on the always-on box
make remote-deploy                        # push the current tree there and restart
make remote-start | remote-stop | remote-status | remote-logs
```

`make stack` needs `companai.lan` to resolve here: `echo '127.0.0.1 companai.lan' | sudo tee -a /etc/hosts`. On the
LAN it needs a DHCP reservation for the box and a DNS entry on the router, so every device resolves the same name —
the certificate and the session cookie are both bound to it.

Identity is off by default (`COMPANAI_IDENTITY` unset), which is what a plain `make start` runs: one unnamed seat, the
legacy actor `human` on every record, and no admin distinction.

## From outside the LAN

`deploy/tailscale/README.md` is the full account — setup, daily use, verification, and every failure met on the way
there. The short version:

Remote access is a Tailscale node on the box: WireGuard between peers, a hosted control plane that holds device keys
and machine names and never sees traffic. It grants reachability and nothing else — Authelia still authenticates the
person and the harness still wants its cookie, for the reasons in
`docs/adr/0023-a-tailnet-grants-reachability-not-identity.md`.

The name is answered by a dnsmasq of our own — `/etc/dnsmasq-companai.conf` and `companai-dns.service`, bound to
`tailscale0` alone — and deliberately not by a file in `/etc/dnsmasq.d`. Debian's packaged dnsmasq loads that whole
directory into one process, and Ubuntu ships `ubuntu-fan` in it with `bind-interfaces`, which cannot coexist with
the `bind-dynamic` that lets a resolver start before the VPN interface exists.

`deploy/tailscale/setup.sh` does the machine's half — install Tailscale, join, write the DNS record, write the
firewall — and `provision.sh` calls it, so a full provision covers it too. Run it on its own from here:

```bash
make remote-tailscale REMOTE=user@host          # or, on the box itself:
sudo bash /srv/companai/deploy/tailscale/setup.sh
```

One thing has to happen before it, in Tailscale's admin console, because `tag:server` does not exist until
something says who may own it and `tailscale up` refuses a tag the tailnet has never heard of:

1. **Access controls** → paste `deploy/tailscale/policy.hujson`. This defines `tag:server`. Without it a new tailnet
   accepts everything from everything, which is fine for a laptop and not for the machine holding the company.

The script then installs, asks before joining, prints the URL Tailscale wants you to open, and writes the rest. Two
settings are left, and it prints them again with the real address filled in:

2. **Machines** → this box → turn **key expiry off**. A tagged always-on server whose key expires after 180 days
   fails while nobody is watching.
3. **DNS** → add a nameserver with the box's tailnet address (`tailscale ip -4`), **restricted to** `companai.lan`.
   That, and not the whole `.lan` TLD: the router owns names in `.lan` that this box cannot answer.

Then install Tailscale on the laptop and the phone and join the same tailnet.

After that `https://companai.lan/companai/` opens from anywhere the device has Tailscale on, with the certificate and
the cookie it already trusts. On the LAN the name now resolves to the tailnet address for anything running Tailscale,
which is the same door over a slightly longer path; devices without Tailscale keep getting the LAN address from the
router.

`REMOTE` is a free variable, so deploying from outside is the same command with a different target:

```bash
make remote-deploy REMOTE=user@companai-box.<tailnet>.ts.net
```

### What is deliberately not switched on

- **No subnet routes.** The box advertises none, so the tailnet reaches this machine and nothing else on the LAN.
- **Not an exit node.** Nothing routes its general internet traffic through the house. Turning it on is three
  commands and a firewall change, and it is off because `ufw` here denies routed traffic by default and an exit node
  is the one thing that needs that denial lifted:

  ```bash
  echo 'net.ipv4.ip_forward=1'            | sudo tee /etc/sysctl.d/99-tailscale.conf
  echo 'net.ipv6.conf.all.forwarding=1'   | sudo tee -a /etc/sysctl.d/99-tailscale.conf
  sudo sysctl -p /etc/sysctl.d/99-tailscale.conf
  # `tailscale set` needs an `up` after it to take effect; this is what Tailscale's own documentation says to run.
  sudo tailscale set --advertise-exit-node
  sudo tailscale up
  # then approve "Use as exit node" on that machine in the admin console, and allow forwarding in ufw
  ```

  On a client: `sudo tailscale set --exit-node=<box tailnet IP> --exit-node-allow-lan-access=true`, and
  `--exit-node=` to stop. Your home upload bandwidth becomes that device's download ceiling.
- **Not Tailscale SSH.** The host's own `sshd` answers, reachable from the LAN subnet and from the tailnet ranges by
  firewall rule. The way in to fix a broken VPN daemon must not be the VPN daemon.

### The firewall

`deploy/tailscale/setup.sh` writes a `ufw` policy: deny incoming, deny routed, allow `22`, `80` and `443` from the LAN subnet and
from both tailnet ranges (`100.64.0.0/10` and `fd7a:115c:a1e0::/48` — MagicDNS publishes an AAAA too, and ssh
prefers it), allow `53` from the tailnet only (that is `dnsmasq`, answering `companai.lan` and refusing everything
else), allow `41641/udp` so the other end of a connection can punch back. Port 80 is open because Caddy listens
there only to redirect to https: closing it turns every bookmark without a scheme into a timeout rather than a
redirect. The address of whoever is running the script over ssh is allowed on 22 explicitly, because provisioning
from a different subnet is normal. If none of those sources can be determined the firewall is left alone rather than
enabled with no rule that admits anybody. Set `COMPANAI_FIREWALL=0` to skip it entirely.

If `tailscale status` says `relay` rather than `direct`, traffic is going through a DERP relay: still encrypted
end to end, but slower. `tailscale netcheck` says why. Nothing is broken; a port forward to `41641/udp` on the
router is the fix if it bothers you.
