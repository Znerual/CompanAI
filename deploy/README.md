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

The harness runs natively under systemd and only the proxy pair is containerised: the personas' bash tool is confined
by a Landlock binary built for the host (`scripts/sandbox.sh`), which a container would complicate for no gain.

**The one thing that must stay true:** nothing but the proxy may reach the harness. Anything that can talk to
`127.0.0.1:3080` directly can set `Remote-User` and be any Operator, including an admin. So the harness binds
loopback, and the proxy runs beside it rather than on another box.

## From this machine

```bash
make stack                      # the whole thing locally, login included, at https://companai.lan/companai/
make stack-trust                # install Caddy's root so the browser stops warning
make remote-provision REMOTE=user@host    # install it all on the always-on box
make remote-deploy REMOTE=user@host       # push the current tree there and restart
make remote-start | remote-stop | remote-status | remote-logs
```

`make stack` needs `companai.lan` to resolve here: `echo '127.0.0.1 companai.lan' | sudo tee -a /etc/hosts`. On the
LAN it needs a DHCP reservation for the box and a DNS entry on the router, so every device resolves the same name —
the certificate and the session cookie are both bound to it.

Identity is off by default (`COMPANAI_IDENTITY` unset), which is what a plain `make start` runs: one unnamed seat, the
legacy actor `human` on every record, and no admin distinction.
