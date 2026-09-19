# A policy the company wrote runs with nothing it could reach

An `Exploration policy` may be written as something the company executes rather than as a row of numbers, in one of two languages, and it runs in a child process that has no filesystem, no network, no subprocesses and a clock it cannot outlast. The isolation is two layers that fail differently: `bwrap --unshare-all` around the process, and Node's own permission model inside it. Where the outer layer will not start the company refuses to run code policies rather than falling back to the inner one, because a sandbox that degrades quietly is a sandbox nobody can reason about, and the declarative policy is always still in force.

This is the decision ADR 0036 deferred. The declarative policy shipped there — `fan_out`, `max_depth`, `repair_limit`, an abandon rule and a budget — covers the waste a tree can show today, and it needs no sandbox at all because a number cannot do anything. Dream-RSI's result rests on rewriting executable code, and the knobs run out before the idea does.

The threat is not the model turning hostile. It is that a policy is written from a `Search tree`, and a tree carries text the company did not author: a `Move` a persona wrote, a `diagnosis`, and — the one that matters — the `text` of an error `Signal`, copied verbatim from an evaluator's output because ADR 0036 requires it be copied verbatim. A training run's stack trace can contain whatever was in the data it was reading. So the path from an attacker-influenced byte to a program the company executes is short and entirely legitimate at every step, and that is the shape of thing to put a wall around rather than to reason about case by case.

## Two languages, because they are unsafe in different amounts

**CEL** — the Common Expression Language — has no loops, no recursion and no I/O, and in `cel-js`, the implementation this company uses, no comprehension macros either: `[1,2,3].filter(x, x > 1)` is a parse error there. So an expression is a predicate over facts the host computed and handed in, it cannot fail to terminate, and it cannot name a file or a socket because the language has no way to name one. Most policies should be this, and the cost is that whatever a policy wants to know has to be in the context — which is why the context carries the sibling median, best and worst rather than the siblings.

**JavaScript** — a function body over that same context, returning a boolean. It can loop forever, allocate until the machine complains and reach for a socket, and it exists because a knob and a predicate will eventually both be the wrong shape for something worth trying. It is the reason the rest of this document is not theoretical.

Both are asked the same question in the same way — a batch of contexts in, a list of booleans out — so a policy can move from one language to the other without anything downstream noticing, and `compareReplays` scores both exactly as it scores a declarative policy.

## What the context holds, and what it deliberately does not

A policy is given one candidate's facts, its siblings' reduced to numbers, and the objective. It is not given the search's running best. A decision that depends on what had been found by that moment depends on the order the walk happened to take, and two replays of the same policy over the same tree would then differ for a reason that is not the policy. The declarative `below_best` rule keeps that behaviour where it is wanted; code judges a candidate against itself and its siblings, which is what makes the whole batch answerable in one call before the walk begins.

## Measured, on the box, not asserted

A child started as `bwrap --unshare-all --die-with-parent --new-session`, with `/usr`, `/lib`, `/lib64` and `/bin` bound read-only, `/proc`, `/dev` and a tmpfs `/tmp`, running `node --permission`:

| attempt | result |
|---|---|
| read `/etc/passwd` | `ERR_ACCESS_DENIED` |
| write `/tmp/x` | `ERR_ACCESS_DENIED` |
| spawn `/bin/echo` | `ERR_ACCESS_DENIED` |
| connect `1.1.1.1:53` | `ENETUNREACH` |
| list the user's home | the directory does not exist inside |
| JSON on stdin and stdout | works |

Three things the first round of probes found, all fixed in the runner rather than in the wall. The child inherited the parent's environment, so a policy could read credentials that have no business being seen by a decision about fan-out; the environment is now emptied before any policy source is compiled. A policy naming `process`, `fetch` or `require` got the real thing, and `process.exit` let it end the run in a way that looked like a sandbox failure; those four are shadowed as parameters, so naming one yields `undefined`. And a policy that threw asynchronously took the child down after its answer was already on the pipe, which handed the parent two JSON documents and read as a broken sandbox; the runner now answers exactly once and exits `2` if anything is still running afterwards, which the parent reports as a policy that kept working after it answered — refused, because a decision made by something still running is not a decision to act on.

None of those three were the boundary. The boundary held in every probe; they were about what a policy can *see* and how its failures are *described*, and both matter for whether the next person can tell a bad policy from a broken machine.

## The box, and only the box

Executable policies run on the always-on box and nowhere else, by decision. Ubuntu's `kernel.apparmor_restrict_unprivileged_userns` is `1` on the laptop, so unprivileged `bwrap` there fails at `setting up uid map: Permission denied` before anything else is reached. Loosening that sysctl on a personal machine, or writing it an AppArmor profile, buys the ability to run nightly work on a laptop that is usually shut. So the refusal is the laptop's permanent path rather than a temporary one, and the code carries it as a first-class outcome: a machine that cannot start the sandbox says what failed, refuses code policies, and keeps running the declarative one. The tests are written the same way — the refusal is asserted where the sandbox is absent rather than skipped.

## Limits, and what happens at each

Ten seconds of wall clock, 128 MB of heap, 4 MB of output, one child per replay rather than one per candidate. Every breach ends the same way: the policy is refused, nothing is retried, and nothing is partially trusted. A policy that timed out once times out again on the same input, and a policy that answered for some candidates answered for a search that does not exist.

Determinism is checked rather than enforced. Freezing `Date` and `Math.random` inside the sandbox is possible and not worth the surface it adds; instead the runner is asked the same question twice and the answers are hashed, which costs a second walk of a table and catches what matters — a policy whose decisions are not a function of the tree cannot be compared against the incumbent, because whatever made it look better was not the policy. The source is hashed too, and a policy whose text does not match the hash it was stored under is refused before it runs.

## Blast radius, and consequences

A policy decides how a budget is spent. It cannot publish an `Artefact`, decide a `Gate`, write to a workspace or call a model. The worst an escaped policy could do through its own output is waste GPU time, and `budget` bounds that. The sandbox exists for what a program can do beside its output, not for what its output can do.

`dream-cycle` needs no new stage: `companai_replay_policy` and `companai_propose_policy` take `language` and `source` beside the knobs, and a code policy goes through the same shadow round and the same jury as any other. Proposing one on a machine that cannot run one is refused at the proposal rather than at the gate. And the declarative policy is not deprecated by any of this: most of what the trees have shown so far is a threshold, and a threshold written as a number stays readable by a person in a way a program does not.
