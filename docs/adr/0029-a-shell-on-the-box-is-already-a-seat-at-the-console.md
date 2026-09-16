# A shell on the box is already a seat at the console, so operational work says so instead of pretending otherwise

The console authenticates through the proxy: Caddy sends the browser to Authelia, and what reaches the harness is a
request carrying `remote-user` and `remote-groups`, which `Operators` turns into a seat and a level (ADR 0017,
`packages/runtime/src/operators.ts`, `packages/runtime/src/config.ts:312-315`). A request without those headers is
refused — "no identity on this request: reach the console through the authenticating proxy" — and that is right for
anything arriving over the network.

It is not, however, a boundary against someone with a shell on the box. The harness listens on `127.0.0.1:3080` and
believes the headers it is given; the proxy is what puts them there, not what makes them true. Anyone who can
`ssh companai.lan` can set `remote-user` themselves on a loopback request, and no configuration available to us
changes that — it is the same shape as ADR 0023's finding that a tailnet grants reachability and not identity. The
box's own trust model is therefore: whoever holds a shell there holds an admin seat, whether or not anything says so.

This decision is to say so, and to use it deliberately rather than to route around it.

Operational repairs on the box are made as `policy:deploy`, over loopback, with `remote-user: policy:deploy` and
`remote-groups: companai-admins`. Not as `ruzickal`: a repair run by a script is not a thing a person did, and the
audit trail should not claim it was. `Label provenance` already draws exactly this line for gate decisions — a gate
the company decided in a person's absence is the company's own opinion — and an operation the company performed on
itself deserves the same honesty. Every `runs.resume` and `traces.adopt` done this way is recorded against
`policy:deploy`, so "who resumed these twenty-five runs" has an answer that is true.

Two things this does not license. It is not a general bypass: work that a person is meant to decide — approving a
gate, rating an artefact, answering a question put to the human — goes through the console as that person, because
the point of those operations is whose judgement they carry, and a loopback seat carries nobody's. And it is not a
reason to weaken the network path: the proxy stays the only way in from anywhere that is not the box itself.

What follows from it is a smaller surface to guard than it first appears. The thing protecting the company is not
the header check; it is who can get a shell on that machine. That is `authorized_keys` on one account, on a host
reachable over the LAN and the tailnet. If that ever stops being a short list of people, the header check will not
save anything, and the answer will be to fix the shell access rather than to add a second lock to a door that is
already open from the inside.
