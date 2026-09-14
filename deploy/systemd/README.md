# The always-on machine

Three units, all native rather than containerised: the personas' bash tool runs under a Landlock sandbox binary
(`scripts/sandbox.sh`) that a container would complicate for no gain here.

```
/srv/companai            the checkout (git clone + make setup + pnpm build:ui)
/var/lib/companai        DSH_HOME — companai.sqlite, artefacts/, traces/, settings.yaml, .credentials.yaml
/etc/authelia            configuration.yml, users.yml (0600)
```

## Install

```bash
sudo useradd --system --home-dir /var/lib/companai --shell /usr/sbin/nologin companai
sudo install -d -o companai -g companai -m 700 /var/lib/companai
sudo chown -R companai:companai /srv/companai
sudo cp deploy/systemd/companai.service /etc/systemd/system/
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo install -d -m 700 /etc/authelia /var/lib/authelia
sudo cp deploy/authelia/configuration.yml /etc/authelia/
sudo cp deploy/authelia/users.yml.example /etc/authelia/users.yml && sudo chmod 600 /etc/authelia/users.yml
sudo systemctl daemon-reload
sudo systemctl enable --now companai caddy authelia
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
