# Deploying CompanAI on the LAN

CompanAI has no authentication of its own and the harness it runs in carries none either. Both sit behind Caddy and
Authelia on the same machine, which authenticate the person and pass the name they authenticated in a request
header. See `docs/adr/0017-authentication-sits-in-front-of-the-harness.md` for why, and
`docs/adr/0018-an-operator-id-is-the-companys-own.md` for what CompanAI stores about a person.

| file | what it is |
|---|---|
| `companai.lan.patch.yml` | the only change to the running harness: `trustedHosts`, and CompanAI's `identity` block |
| `Caddyfile` | TLS with Caddy's internal CA, `forward_auth` to Authelia, proxy to the harness on loopback |
| `authelia/configuration.yml` | file-backed users, passkey login as the first factor |
| `authelia/users.yml.example` | the roster; `companai-admins` is what makes an Operator an Admin |
| `systemd/` | units, install steps, and backups |

**The one thing that must stay true:** nothing but the proxy may reach the harness. Anything that can talk to
`127.0.0.1:3080` directly can set `Remote-User` and be any Operator, including an admin. So the harness binds
loopback, and the proxy runs beside it rather than on another box.

Identity is off by default (`identity.enabled: false`), which is what a dev checkout runs: one unnamed seat, the
legacy actor `human` on every record, and no admin distinction.
