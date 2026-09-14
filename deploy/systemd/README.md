# The always-on machine

One unit and two containers. The harness is native, because the personas' bash tool runs under a Landlock sandbox
binary built for this host (`scripts/sandbox.sh`) that a container would complicate for no gain; Caddy and Authelia
are containers, because neither ships with Ubuntu and their configuration is the same file here and in development.

```
/srv/companai            the checkout (git clone + make setup + pnpm build:ui)
/var/lib/companai        DSH_HOME — companai.sqlite, artefacts/, traces/, settings.yaml, .credentials.yaml
/etc/authelia            configuration.yml, users.yml (0600)
/etc/dnsmasq-companai.conf  one A record, answered on tailscale0 only (companai-dns.service)
```

Tailscale is native too, installed by `deploy/tailscale/setup.sh`, which `provision.sh` calls and which is also the
thing to run on its own when only remote access changes. It gives the box a second way in from outside the LAN and
changes nothing about who may use the console: see `deploy/README.md` and
`docs/adr/0023-a-tailnet-grants-reachability-not-identity.md`.

## Install

`deploy/provision.sh` does all of it, idempotently — packages, Node 24, the `companai` account, the directories,
`/etc/companai/env`, the Authelia secrets, the first admin account, the build, the unit and the containers:

```bash
make remote-provision REMOTE=user@host    # from a development machine
sudo bash /srv/companai/deploy/provision.sh    # or on the box itself
```

Give the machine a DHCP reservation and the name `companai.lan` in the router's DNS, then install Caddy's root
certificate on each device that will open the console.

## Two doors, on purpose

Authelia lets a person in; the harness then still wants its own cookie, which is minted only by opening the launch
URL it prints at boot (ADR 0017). That is felt once per browser — the cookie survives restarts because its signing
secret lives in `.credentials.yaml` — so onboarding a new device means an admin fetching the current URL:

```bash
sudo journalctl -u companai | grep -o 'http[^ ]*token=[^ ]*' | tail -1
```

## Backups

The database, the artefacts and the trace shards are the company. Back them up together, and keep the mode on the
credential file: `.credentials.yaml` refuses to load if it is readable beyond its owner.

```bash
sudo systemctl stop companai   # or use sqlite3 .backup against the live file
sudo rsync -a --chmod=D700,F600 /var/lib/companai/ /backup/companai/
sudo systemctl start companai
```
