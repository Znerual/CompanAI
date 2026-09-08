# Collaboration: how the personas of a project work together

Personas do most of their work alone, inside the step they own. What they may not do alone is talk to whoever they
like: every project has a **message topology**, and a message travels only along a channel both parties share.
The topology is proposed at project start, changes only through a gated request, and every message, delivery, vote
and worker is an audit event. This document is the *how*; `ARCHITECTURE.md` §12 places it in the plugin.

## 1. Topology

A topology is a versioned set of channels for one project (`Topology`, `packages/domain/src/collaboration.ts`):

| kind | meaning | directed messages |
|------|---------|-------------------|
| `pair` | two personas that hand work over (e.g. scientific → engineering) | yes |
| `group` | a working team | yes, to any member |
| `report` | a specialist's line to management | yes |
| `broadcast` | announcements to everyone, including the human | only to/from the human; otherwise post by channel id |

Members are persona instance ids (`role:project:character`) or `human`. A member from another project is allowed
(`cross_project: true`) but is the exception, for similar projects whose knowledge should flow in.

**Initialisation is a process.** When a project gets its first run, that run enters `waiting_project_start` and the
company process **`project-start`** (`processes/company/project-start.yaml`) runs on its own: stage `staff_team`
(management instantiates the personas the project's processes need with `companai_staff_team`), stage
`design_topology` (management submits channels with `companai_propose_topology`; two invariants are completed
automatically - a report line per specialist and one channel with the human), gate `chairman` decided by the
chairman as jury, effect `apply_topology`. The approved topology becomes active (`topology/initialized`, source
`project_start`, `run_id` of the start run) and the waiting runs are released (`process/released`). The brief of the
start run contains a deterministic hub-and-spoke suggestion management may edit.

**Default topology.** From its first persona on, every project carries a default topology (source `default`, created by
`system`, event `topology/default`): a report line per specialist to management, a working group of the specialists,
all hands with the human — the same hub-and-spoke set the start brief suggests. `Collaboration.ensureTopology` creates
and grows it (a new persona gets its lines on the next step, meeting or console view; an unchanged team keeps its
version) and it is replaced, never edited, by the first decided version. It exists so that a Leitprojekt (which skips
project-start) and a project still being planned in a meeting can already message and show up in the communication
graph. It is not a decision: `approved()` ignores it, project runs still wait for project-start, and the first decided
version is the one that reads as `topology/initialized`.

**Late joiners.** A persona created after the topology was decided (a role a later process needs, e.g. the software
engineer for an implementation step) would sit in no channel and could reach nobody, not even the colleague who assigned
its task. `ensureTopology` gives it the default lines as a new version (source `joined`, event `topology/changed`): a
report line to the hub, a seat in the working group and in every broadcast. The next decided version replaces it.

## 2. Messaging

Step agents get three tools:

- `companai_send_message(to, kind, text, artefact_ids?, in_reply_to?)` — kinds `info`, `finding`, `request`,
  `answer`, `handoff`. The engine picks the channel (pair first, then the smallest shared group). No shared channel →
  the call fails with the list of reachable colleagues, and `message/blocked` is recorded.
- `companai_read_messages(unread_only?, limit?)` — poll for answers while colleagues work in parallel.
- `companai_request_topology_change(rationale, channels)` — see §3.

Delivery is explicit and audited: every step prompt carries an **inbox digest** (the unread messages for that persona
plus the colleagues it can reach in the current topology version) and the messages are marked `read_by` with a
`message/delivered` event (`via: prompt` or `via: tool`). A persona can therefore never claim it did not see a
message, and the human can trace who knew what when.

The human takes part through the console (project page → Collaboration): message anyone reachable from the human's
channels, filter the log per channel, follow artefact links.

## 3. Changing the topology is a process

`topology-change` (`processes/company/topology-change.yaml`) is started by a worker from inside a step
(`companai_request_topology_change`), by management, or by the human (project page), with the requested channel list
and a rationale. Stage `assess` (owner **budget**): cost view (more channels = more context per step) and fit; budget
submits the channel set it recommends with `companai_propose_topology`. Gate `peer_review` with reviewers
**management + budget**, `decided_by: jury`: both vote as jurors, unanimous approval settles the gate in a reviewer's
name, any rejection closes it, disagreement (or author = reviewer) leaves it to the human in the inbox. Effect
`apply_topology` activates the new version (`source: topology_change`). The human can also set a topology directly
(`source: human`).

Events: `topology/change-requested`, `topology/proposed`, `jury/vote`, `decision/approved|rejected`,
`process/effect-applied`, `topology/changed`.

## 3b. Scheduling: who works when

- One persona does one thing at a time: its steps and its message replies serialise on a per-persona lock
  (`Scheduler.actorLock`); different personas run in parallel, bounded by `agents.maxParallel`.
- A `request` or `handoff` message — or any message the human addresses to a persona — **schedules the addressee**:
  a `message-reply` job runs a short one-shot agent for that persona with the thread, its memory and the project
  context. It **replies** (`companai_send_message` in the thread), **declines** (the requester gets
  "Declined: reason") or **defers** to its next step (the message is in its inbox anyway). Events:
  `schedule/reply-queued`, `message/answered|declined|deferred`, `schedule/reply-failed`.
- `info` and `finding` messages are not scheduled; they are read at the next step (inbox digest).
- The requester may block on the answer with `companai_await_reply(message_id)` (bounded) or carry on and read
  replies later. Unanswered requests are re-scheduled after a restart. Config `collaboration.autoReply`, `replyTimeoutMs`
  (default 300 s: a grilling round asks for several design decisions and a local 27B model thinks for minutes). A reply
  that spent the whole budget on reading without a sentence out gets one wrap-up turn with tools closed (90 s), as in
  meetings; the outcome event carries `wrapped_up_after`. `companai_await_reply` waits 300 s by default (max 900).

## 4. Task splitting: owners and short workers

The step owner does the work. To avoid flooding its own context it may spawn **short, specialised workers**:
`companai_spawn_worker(title, brief, expected)` starts a one-shot agent with the *same persona*, a narrow brief and a
fresh context; it can read and publish artefacts (attributed to the owner's step) and returns a summary.
The worker inherits its persona's role tools (plus any extras the step passes), so a software engineer worker writes
code and uses skills while e.g. a management worker synthesises with read-only tools — check `worker/spawned`
(`allow_tools`) for what a given worker held. Meeting workers work the same way (`allowTools: role.tools`).
`companai_await_worker(job_id)` blocks the owner's tool call until the worker is done (bounded). Workers appear as
jobs of kind `step-worker` with `worker/spawned`, `worker/done` / `worker/failed` events carrying brief, summary,
artefact ids, cost and the worker's harness session id.

Cooperation between personas is by message (findings, requests, hand-overs along the topology), not by delegating
whole steps: the process definition still says who owns what.

## 5. Records and audit

| record | table | events |
|--------|-------|--------|
| `Topology` | `topologies` | `topology/initialized`, `topology/changed` (with the producing run) |
| `Message` | `messages` | `message/sent`, `message/blocked`, `message/delivered` |
| runs of `project-start` / `topology-change` | `runs` | `project/start-scheduled`, `project/staffed`, `topology/proposed`, `topology/change-requested`, `process/effect-applied` |
| worker `Job` (`kind: step-worker`) | `jobs` | `worker/spawned`, `worker/done`, `worker/failed` |

API: `collab.topology` (active version, history, the project-start and topology-change runs), `collab.start_project`,
`collab.set`, `collab.messages`, `collab.send`, `collab.request_change` (starts the process), `collab.workers`. Gates
waiting for the human appear in the inbox like any other proposal.
