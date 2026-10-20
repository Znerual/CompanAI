# Memory: reflections, the psychiatrist, and what a persona is allowed to remember

Personas remember through processes, not through a hidden mechanism. Two company processes produce and prune
memories; the human sees and can change everything.

## 1. What a memory is

A `KnowledgeItem` (`packages/store/src/types.ts`) with:

| field | meaning |
|-------|---------|
| `scope` | `instance` (personal), `shared` (the role, every persona of that role), `project`, `global` |
| `specificity` | `stage` (injected only in that stage of that process), `process` (only in that process), `general` |
| `significance` | 0..1 weight in ranking; global memories need >= 0.9 and are rendered as **IMPORTANT** |
| `status` | `active` or `retired` (archived, never deleted, excluded from recall) |
| `source` | `reflection`, `tool` (the persona's own note), `psychiatrist`, `promotion`, `human` |
| `created_at`, `last_reviewed_at`, `review_count` | dates stay out of prompts; they drive reviews |

**Recall** (`Specialists.recall`) runs per step with the process and stage as context: stage-specific memories of
other stages are never injected, ranking is relevance x significance, at most `memory.maxPerScope` per scope, the
whole block capped at `memory.promptChars`. Global memories are listed first regardless of the query.

## 2. Reflection (process `reflection`)

Started by `MemoryEngine.reflectOnGate` after **every gate decision** - of project processes and of company processes
alike - except gates of `reflection` and `memory-review` themselves (cycle guard). The run's brief carries the stage's
steps, artefacts, jury votes and the decision; `for_each: participants` fans the single step out to every persona that
worked in the stage plus the decider. Each writes a reflection artefact and may:

- `companai_remember` with `scope` (personal, role, project), `specificity` and `significance` - memories are stamped
  with the *source* stage and process, so they come back exactly there;
- `companai_nominate_global_memory` - flags a candidate; only the psychiatrist's gate promotes it;
- `companai_propose_process_change` - when the definition itself was the problem: starts `process-change`
  (management drafts the new YAML version, the chairman gates, effect `apply_process_version` stores it).

**Not every gate reflects.** A stage that was trivial — one step, approved without errors, under `memory.reflectMinCostUsd`
(default $0.05) and under 15 minutes — is skipped with `memory/reflection-skipped`. A clean stage under
`memory.reflectShortCostUsd` (default $0.50, ≤ 2 steps) gets a **short** reflection (three sentences, at most one
memory, `mode: short` in the run). Everything else reflects in full.

Reflection has a `none` gate, so it never triggers itself. A reflection after a company gate (e.g. a rejected
topology change) can therefore still lead to a process change - that chain is intended.

## 3. Memory review (process `memory-review`)

`MemoryEngine.due()` finds project cohorts where a persona holds more than `memory.reviewThreshold` memories or has
memories not reviewed for `memory.staleDays`. The process's Timetable (ADR 0042) looks every night at 03:00, once per
active project (a Goal, or a run in the last 30 days); its Due check `memories-due` skips a lean cohort, one with a
review open or failed within the day, and one whose last review ended within `memory.reviewCooldownMs`. The run waits
for an idle housekeeping lane like a reflection, so project throughput is not touched. The human can start one any
time.

A persona over the threshold gets a target: the review brings it to `memory.reviewTarget` or fewer, not just under
the threshold. The brief names each persona with its count and target (`run_context.review_targets`), and the curate
step is continued (`reviewCheck`) until every batch is decided and every named persona is at its target. Reviews that
only had to get under the threshold held one persona at 41–42 for a week, one review after another.

- Stage `curate` (owner **psychiatrist**): `companai_list_memories` shows the whole cohort's memories together
  (personal of every persona, role pools, project scope, plus the globals in force) with age, significance and review
  count; `companai_memory_action` applies `keep` (mark reviewed, adjust significance), `update`, `rescope`, `merge`
  (retire sources into one new memory), `retire`; `companai_nominate_global_memory` marks candidates. Report artefact.
- Stage `promote` (owner management, gate `peer_review` by the psychiatrist as jury): management restates the
  candidates; approval runs the `promote_memories` effect (scope `global`, significance >= 0.9, source `promotion`).

Every action is an audit event (`memory/kept`, `memory/updated`, `memory/rescoped`, `memory/retired`,
`memory/created`, `memory/nominated-global`, `memory/promoted-global`, `memory/review-*`).

## 4. Human control

Console: a persona page lists its memories (bar = significance, scope, specificity, age, status; retire, make
global, show retired); a project page lists the cohort and the company-wide memories, shows whether a review is due
and starts one. API: `memory.list`, `memory.cohort`, `memory.act`, `memory.promote`, `memory.review`, `memory.due`,
`processes.request_change`.

Config (`memory`): `reflect` (default true), `reviewThreshold` 40, `reviewTarget` 30, `reviewCooldownMs` 12 h,
`staleDays` 60, `maxPerScope` 5, `promptChars` 3000.
