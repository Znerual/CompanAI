# Reaching the company from outside the LAN

The always-on box serves the console at `https://companai.lan/companai/`, on a name the router resolves and a
certificate signed by Caddy's own authority. Both of those stop at the front door of the house. This directory is
what makes the same name, the same certificate and the same login work from a train.

It is a Tailscale node on the box: WireGuard between peers, and a hosted control plane that holds device keys and
machine names and never carries traffic. **It grants reachability and nothing else.** Authelia still authenticates
the person, the harness still wants its cookie, and the harness still binds loopback. A VPN widens the set of
things that can reach the port; it narrows nothing about what can forge an identity header once it has. See
`docs/adr/0023-a-tailnet-grants-reachability-not-identity.md`.

| file | what it is |
|---|---|
| `setup.sh` | the machine's half: installs Tailscale, joins, writes the DNS record, writes the firewall. Idempotent |
| `policy.hujson` | the tailnet access policy. Nothing on the box reads it — it is pasted into the admin console |
| `README.md` | this file |

`deploy/provision.sh` calls `setup.sh`, so a full provision covers all of it. It lives on its own because
reachability is the part you run again after joining, and rebuilding the whole company to rewrite one DNS record is
a poor trade.

## What ends up on the box

```
tailscaled                       the node. Tagged tag:server, key expiry off
/etc/dnsmasq-companai.conf       one A record: companai.lan -> the box's tailnet address
companai-dns.service             a dnsmasq of our own, bound to tailscale0, ordered after tailscaled
ufw                              deny incoming, deny routed; 22/80/443 from the LAN and the tailnet, 53 from the tailnet
```

Nothing else changes. Caddy, Authelia, the harness and the systemd unit are exactly as they were.

## Setting it up from scratch

The order matters, and not for cosmetic reasons — see the hurdles below.

1. **Paste the policy first.** Admin console → **Access controls → Policies → JSON editor** (the raw file, not the
   "General access rules" visual editor, which cannot take a pasted file). Replace everything with
   `policy.hujson`, save. This is what defines `tag:server`, and `tailscale up` refuses a tag the tailnet has never
   heard of.
2. **Run the script on the box**, as root:

   ```bash
   make remote-tailscale REMOTE=user@host          # from a development machine: rsyncs, then runs it there
   sudo bash /srv/companai/deploy/tailscale/setup.sh   # or on the box itself
   ```

   It installs Tailscale, stops and asks before joining, prints the URL Tailscale wants you to open, waits, then
   writes the resolver and the firewall and digs the record it just wrote.
3. **Turn key expiry off.** Admin console → **Machines** → the box → disable key expiry. A tagged always-on server
   whose key expires after 180 days fails while nobody is watching.
4. **Add the DNS override.** Admin console → **DNS** → Nameservers → add the box's tailnet address
   (`tailscale ip -4` on the box), and **restrict it to** `companai.lan`. That name, not the whole `.lan` TLD: the
   router owns names in `.lan` that this box cannot answer.
5. **Join the devices.** Install Tailscale on the laptop and the phone, sign in to the same tailnet. Install
   Caddy's root certificate on each (`make stack-trust`, or copy `companai-root.crt` off the box) or the browser
   will warn.

## Using it

Turn Tailscale on. Open `https://companai.lan/companai/`. Sign in to Authelia. That is the whole workflow: the name,
the certificate and the session are the same ones as at home, which is the entire point of not moving to a
tailnet-issued name.

Operating the box from outside is the same as from inside, with a tailnet target:

```bash
make remote-deploy REMOTE=user@l3dss2111        # MagicDNS name, or the 100.x address
make remote-status REMOTE=user@l3dss2111
```

### Checking it actually works

On the box:

```bash
tailscale status                           # the box, tagged
systemctl is-active companai-dns           # active
dig +short @$(tailscale ip -4) companai.lan   # the box's own tailnet address
sudo ufw status verbose
```

From a laptop, with Tailscale on and **off** the home LAN (a phone hotspot is the honest test):

```bash
tailscale status                           # says direct or relay, both fine
dig +short companai.lan                    # 100.x — if it says a 10.x or 192.168.x address, see below
curl -sI https://companai.lan/companai/ | head -1   # HTTP/2 302, the redirect to Authelia
```

## What is deliberately not switched on

- **No subnet routes.** The tailnet reaches this machine and nothing else on the LAN.
- **Not an exit node.** Nothing routes its general internet traffic through the house. It would make the box a
  router, which means IP forwarding and lifting the `deny routed` rule. `deploy/README.md` has the commands for the
  day it is wanted.
- **Not Tailscale SSH.** The host's own `sshd` answers. On a single box, the way in to fix a broken VPN daemon must
  not be the VPN daemon.
- **Port 3080 is nowhere in the policy.** The harness binds loopback and only Caddy talks to it. Anything that
  reaches it directly can set `Remote-User` and be any Operator, including an admin (ADR 0017). If you ever find
  yourself adding 3080 to `policy.hujson`, stop.

## Hurdles, and what they looked like

Every one of these cost real time. They are written down because each fails in a way that does not name its cause.

**`tailscale: command not found`.** The install lived inside `provision.sh`, but the documented order said to run
`tailscale up` first. The client did not exist yet. That is why `setup.sh` exists as its own script and installs
before it joins.

**`/srv/companai/deploy/tailscale/setup.sh: No such file or directory`.** `/srv/companai` on the box is an rsync
copy made by an earlier deploy, not a checkout. A new file in the repository is not there until something pushes it
— `make remote-tailscale`, or `scp`.

**`bash: syntax error near unexpected token 'newline'`.** From pasting a placeholder verbatim:
`make remote-tailscale REMOTE=<user>@<box>`. The shell reads `<` as a redirect. Substitute real values.

**"Where do I paste the policy?"** The admin console opens on the visual rule editor, which has no paste target.
The file goes in **Access controls → Policies → JSON editor**.

**`requested tags are invalid or not permitted`.** `tag:server` does not exist until something declares who may own
it. The policy has to be saved before the box is joined, which is why it is step 1 and not step 3.

**`Failed to restart dnsmasq.service: Unit dnsmasq.service not found`** — while the script had just said the record
was written. The install check was `command -v dnsmasq`, and `dnsmasq-base` ships `/usr/sbin/dnsmasq` with no unit
and gets pulled in by libvirt or NetworkManager. The binary was there; the service was not. The check now asks
`dpkg` about the package that owns the unit.

**`dnsmasq: cannot set --bind-interfaces and --bind-dynamic`.** Debian's packaged dnsmasq loads *every* file in
`/etc/dnsmasq.d` into one process, and Ubuntu ships `/etc/dnsmasq.d/ubuntu-fan` there with `bind-interfaces` in it.
We need `bind-dynamic`, because `tailscale0` does not exist until `tailscaled` is up and a resolver that refuses to
start before the VPN is a resolver that fails on every reboot. The two flags are mutually exclusive, so the shared
instance died. The fix is to stop sharing: `/etc/dnsmasq-companai.conf`, `companai-dns.service`, `dnsmasq-base` for
the binary alone, and the packaged service disabled. `ubuntu-fan` is untouched.

**A resolver that starts and answers nothing looks exactly like one that works.** `systemctl is-active` says
`active` either way. The script now digs the record it just wrote and prints the answer.

**`companai.lan` resolving to the LAN address while away.** A line in `/etc/hosts` — left over from running the
stack locally — beats every nameserver on the machine, tailnet DNS included. Remove it from any device that also
uses the tailnet, or the name resolves to an address that is only reachable at home.

**`:443` from another subnet stopped answering.** Deliberate: the firewall admits the box's own LAN subnet and the
tailnet. A workstation on a different VLAN was reaching it before and is not on either list. Reach it over the
tailnet, which is what the tailnet is for.

**The firewall is the thing most able to end the session that is configuring it.** `setup.sh` allows the ssh client's
own address on 22 before enabling anything, adds both tailnet ranges (`100.64.0.0/10` *and*
`fd7a:115c:a1e0::/48` — MagicDNS publishes an AAAA and ssh prefers it), keeps port 80 open because Caddy listens
there only to redirect and closing it turns every scheme-less bookmark into a timeout, and refuses to enable a
policy that would admit nobody at all. `COMPANAI_FIREWALL=0` skips the whole thing.

**Editing `setup.sh` itself:** a single quote inside `${VAR:-a default with an apostrophe}` is parsed as a quote even
inside double quotes, and swallows the rest of the file — `bash -n` reports it as an unexpected EOF hundreds of
lines later. Backticks in a double-quoted `echo` are command substitution, not decoration. Under `set -euo
pipefail`, a `[ -n "$X" ] && echo` as the last line of a `{ }` group makes the whole group fail when `X` is empty,
and takes the script with it.

## If it stops working

| symptom | first thing to check |
|---|---|
| name resolves to a `10.x`/`192.168.x` address away from home | `/etc/hosts` on that device; then the DNS override in the admin console |
| name does not resolve at all | `systemctl status companai-dns` on the box, then `dig @<box tailnet ip> companai.lan` |
| certificate warning | Caddy's root is not installed on that device |
| login page, then "reopen the URL printed by dsh web" | the proxy's harness cookie, not the VPN — `deploy/README.md`, ADR 0017 |
| everything slow | `tailscale status` says `relay`; `tailscale netcheck` says why. A UDP 41641 forward on the router fixes it |
| console unreachable, ssh fine | the harness, not the network: `systemctl status companai` |
| nothing reachable, and the box is up | key expiry. `tailscale status` on the box will say it is logged out |
