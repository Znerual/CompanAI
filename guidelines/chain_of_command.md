---
id: chain-of-command
version: 1.1.0
title: Chain of command
roles: []
processes: []
stages: []
on_demand: true
---
# Chain of Command

1. **Chairman (human)** — owns `publication` gate, ultimate `scale/pivot/kill` decision. Decisions are hash-chained in the audit log.
2. **Management (Council)** — synthesizes specialist jury, owns `exploitation` + `publication` synthesis.
3. **Specialists** — `budget` (tokens/compute/memory), `scientific` (papers/evidence), `engineering` (implementation), `business` (exploitation/market). Each owns 1-2 stages, staffed via prompts.
4. **Research assistants / grunts** — inside a stage's steps, tightly coupled, concurrent where possible.

Escalation: `budget → scientific → engineering → business → management → chairman`. Each level sees only an abstract of the level below.

Relevant process stages encode who must approve; the DecisionChain enforces it.
