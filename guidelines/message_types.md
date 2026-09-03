---
id: message-types
version: 1.0.0
title: Which message type to use
roles: []
processes: []
stages: []
on_demand: true
---
# Which message type to use

Read this before you message a colleague when you are not sure how. Messages travel only along the topology in your
brief; every message and its delivery is audited.

| you want to… | kind | addressee scheduled? | when they read it |
|---|---|---|---|
| tell colleagues something they should know, no action needed ("moved the eval scripts to Code/eval") | `info` | no | at their next step (inbox) |
| give a result a colleague must build on — always with the artefact id(s) | `finding` | no | at their next step (inbox) |
| get an answer, a number, a review, a decision you cannot proceed without | `request` | yes — they reply, decline or defer | now |
| pass a piece of work to the colleague who owns it next, with what is done and what is open | `handoff` | yes | now |
| answer a request or handoff (always `in_reply_to` the message id) | `answer` | no | now (the requester may be waiting) |

Rules:
- Default to `info`/`finding`; they cost nothing but a line in the next prompt. A `request` starts a paid turn for the
  colleague — use it only when you need something back.
- One question per request, concrete, with the artefact ids and what you will do with the answer. If you must wait,
  use `companai_await_reply`; otherwise continue and read the reply in your next step.
- A request to the human (`to: "human"`) lands in the console; the human is not scheduled.
- Never re-send: check `companai_read_messages` first. Declines are legitimate — respect them and escalate through
  your report line to management if the work is blocked.
- Do not use messages for things that belong in an artefact (results, memos) or in a meeting (decisions with several
  people). A `finding` points at the artefact; it does not replace it.
