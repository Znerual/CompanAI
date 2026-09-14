# A tailnet grants reachability, and the login in front of the harness stays exactly as it is

Reaching the console from outside the house is a Tailscale node on the always-on box: a WireGuard mesh with a hosted
control plane that holds device keys and machine names and never carries traffic. It is installed by
`deploy/tailscale/setup.sh`, which `deploy/provision.sh` calls and which is also what to run when only reachability
changes, the box is tagged `tag:server` so its key belongs to the
tailnet rather than to whoever last signed in on it, and a tailnet policy (`deploy/tailscale/policy.hujson`) admits
members to four ports: 443 for the console, 80 for the redirect that reaches it, 22 for ssh, and 53 for the one
DNS name. Nothing about authentication
changes. Authelia still authenticates the person, the harness still wants its cookie, and the harness still binds
loopback (ADR 0017).

That last sentence is the decision, because the tempting alternative is the opposite one. A tailnet is an
authenticated network: every peer proved possession of a device key to get an address, the admin console lists who
owns which machine, and a policy can name a user rather than a subnet. It is genuinely evidence about who is
calling, and treating it as sufficient — dropping the portal, or letting the proxy read identity from the peer
instead of from Authelia — would remove a login and a container. It is rejected because ADR 0017 does not rest on
the network being private. It rests on nothing but the proxy being able to set `Remote-User`. A VPN widens the set
of things that can reach the port; it does not narrow the set of things that can forge a header once they have. A
compromised phone with a valid tailnet key would be an admin, and the tailnet would faithfully record which device
did it. So the VPN answers "can this packet arrive", and Authelia keeps answering "who is this", and the two
questions stay separate.

Three consequences are worth writing down because each was a live alternative. The name stays `companai.lan` on
Caddy's internal certificate rather than moving to a tailnet name with a public certificate: the certificate and the
session cookie are both bound to the name, so a second name is a second cookie, and the devices that open the
console already trust the internal root. Resolving that name away from the LAN is `dnsmasq` bound to `tailscale0`
alone, answering that one name, registered in the tailnet's DNS settings as a nameserver restricted to
`companai.lan` — not the whole `.lan` TLD, which the router owns and serves names in that this box has never heard
of. And ssh stays the host's own `sshd`, reachable from the LAN and the tailnet by firewall rule, rather than
Tailscale SSH: on a single box, the way in to fix a broken VPN daemon must not be the VPN daemon.

The box advertises no subnet routes and is not an exit node. Both were considered and both were declined for the
same reason: they turn the machine into a router, which means IP forwarding and a hole in the `ufw` policy that
otherwise denies routed traffic outright, in exchange for reaching hosts nobody has asked for and for an internet
path nobody needs. `deploy/README.md` records the handful of commands that would enable an exit node, so that the
day it is wanted it is five minutes and not a rediscovery.
