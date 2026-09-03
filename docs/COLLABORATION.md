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

**Initialisation.** When the first run of a project is created (`ProcessEngine.createRun`), the collaboration engine
instantiates every persona the process needs (stage owners, step roles, management), then asks the **management
persona** (utility model, persona prompt) for channels and a rationale. Two invariants are enforced on top of the
proposal: every specialist has a report line to management, and one channel includes the human. If the model is
unavailable the deterministic **hub-and-spoke** fallback is used. Result: topology v1, event `topology/initialized`
(members, channels, rationale, source `proposed`/`fallback`). Stage execution waits for the topology, so no step
runs without one.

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

## 3. Changing the topology

Anyone may file a `TopologyChangeRequest` with the complete new channel list and a rationale: a worker from inside
a step, the manager, or the human. The request is gated by **two roles**: the **management** persona (organisational
fit: does the link serve the process, keep reporting lines, avoid noise) and the **budget** persona (cost: more
channels mean more context per step and more spend). Each votes with its own persona prompt via the utility model;
both approvals apply the request as a new topology version (`source: change_request`), one rejection closes it. The
requester's own gate role abstains in favour, so the other role decides. The **human may override** any pending
request from the inbox or the project page, and may also set a topology directly (`source: human`).

Events: `topology/change-requested`, `topology/vote` (per role), `topology/change-approved` /
`topology/change-rejected`, `topology/changed`.

## 4. Task splitting: owners and short workers

The step owner does the work. To avoid flooding its own context it may spawn **short, specialised workers**:
`companai_spawn_worker(title, brief, expected)` starts a one-shot agent with the *same persona*, a narrow brief and a
fresh context; it can read and publish artefacts (attributed to the owner's step) and returns a summary.
`companai_await_worker(job_id)` blocks the owner's tool call until the worker is done (bounded). Workers appear as
jobs of kind `step-worker` with `worker/spawned`, `worker/done` / `worker/failed` events carrying brief, summary,
artefact ids, cost and the worker's harness session id.

Cooperation between personas is by message (findings, requests, hand-overs along the topology), not by delegating
whole steps: the process definition still says who owns what.

## 5. Records and audit

| record | table | events |
|--------|-------|--------|
| `Topology` | `topologies` | `topology/initialized`, `topology/changed` |
| `Message` | `messages` | `message/sent`, `message/blocked`, `message/delivered` |
| `TopologyChangeRequest` | `topology_requests` | `topology/change-requested`, `topology/vote`, `topology/change-approved`, `topology/change-rejected` |
| worker `Job` (`kind: step-worker`) | `jobs` | `worker/spawned`, `worker/done`, `worker/failed` |

API: `collab.topology`, `collab.init`, `collab.set`, `collab.messages`, `collab.send`, `collab.request_change`,
`collab.decide`, `collab.requests`, `collab.workers`. Pending change requests appear in the inbox.
