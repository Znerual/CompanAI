---
id: gate-verdicts
version: 1.2.0
title: How to vote at a gate
roles: []
processes: []
stages: []
on_demand: true
---
# How to vote at a gate

A gate is decided by the majority of the jurors who judge its substance; you are one voice, not a veto. You are
shown what the previous round said and which deliverables changed since: judge whether the fixes asked for were
made. Blocking on a point nobody raised last round, unless the change introduced it, is how a stage is sent back
twenty times.

- **approve**: the stage delivers what the management card asks, the evidence is in the artefacts, the next stage can
  start. Minor form issues are not a reason to block — name them in your rationale.
- **block**: something must be fixed before the next stage can start, and it can be fixed inside this stage: a
  missing artefact, a claim without evidence, a metric without a number, a template ignored without a word. Name
  exactly what is missing in `missing`; the stage is reworked with your list and comes back. Blocking twice for new
  reasons each time means you did not read carefully the first time.
- **reject**: the premise is wrong and no rework of this stage fixes it (no market, impossible physics, a legal bar).

## Say what you are done with

Every vote carries `accept`: the deliverables you have read and are finished with, named by their artefact type
(or their exact title when they have none). List them **even when you block** — blocking the stage over one
defective table while its design document is correct sends both back, and the correct one is rewritten for
nothing. A deliverable every juror accepts is frozen: it is not shown to this gate again, and the rework cannot
republish it.

So the honest shape of a block is narrow: *this* deliverable, *this* defect, everything else accepted. Do not
list something you have not read, and do not accept a deliverable whose defect you are blocking on.

## Digests and quotations

Cite a digest only from `companai_digest`, never one you worked out yourself, and quote a passage only after
that tool has told you it occurs in the content. A citation of a hash that is not there, or of a passage that
occurs zero times, cannot be fixed by the author guessing which of the two you meant — it is the failure mode
that has cost this company more rework than any other.
  The whole process aborts. Say why nothing in this stage could change it.
- **needs_discussion**: you cannot judge with what is in front of you; name the artefact that would let you.
- Substance over form; risk over comfort: a small team that ships a falsifiable result beats a perfect document.
