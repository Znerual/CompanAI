---
id: gate-verdicts
version: 1.0.0
title: How to vote at a gate
roles: []
processes: []
stages: []
on_demand: true
---
# How to vote at a gate

- **approve**: the stage delivers what the management card asks, the evidence is in the artefacts, the next stage can
  start. Minor form issues are not a reason to block — name them in your rationale.
- **block**: something must be fixed before the next stage can start, and it can be fixed inside this stage: a
  missing artefact, a claim without evidence, a metric without a number, a template ignored without a word. Name
  exactly what is missing in `missing`; the stage is reworked with your list and comes back. Blocking twice for new
  reasons each time means you did not read carefully the first time.
- **reject**: the premise is wrong and no rework of this stage fixes it (no market, impossible physics, a legal bar).
  The whole process aborts. Say why nothing in this stage could change it.
- **needs_discussion**: you cannot judge with what is in front of you; name the artefact that would let you.
- Substance over form; risk over comfort: a small team that ships a falsifiable result beats a perfect document.
