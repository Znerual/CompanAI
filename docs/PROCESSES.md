# Processes — How to Author a Company Process

Every company procedure is a YAML file in `processes/`. The engine is strict: it validates with zod (`@companai/domain`) and fails loud on missing metadata (see `D-003`). Files are loaded at start-up and on `processes.reload`; every `(id, version)` is kept. A file becomes current only when its version is newer than the current one: the folder seeds a process, and a version approved later through a process change or `processes.register` stays current across restarts. An older file is stored beside it as a non-current row.

## Library folders

`processes/` is loaded recursively. The folder path becomes the process's library folder in the console
(`processes/dissemination/publication.yaml` → folder *dissemination*), unless the YAML sets `category: a/b`.
Shipped definitions:

| Folder | Process | Stages → gates |
|---|---|---|
| `projects/` | `project-initiation` — start a new project | discovery analyses (research, business, market, SOTA in parallel) → management gate on strategy fit + fruitfulness → plan and staffing → chairman → kick-off |
| `research/` | `experiment-series` — run an experiment series | design → peer review → pilot → budget check → full run → peer review → analysis → management |
| `dissemination/` | `publication` — publish a paper | IPR/novelty/venue (legal clearance required, novelty conflict aborts) → management → manuscript → peer review → submission → management |
| `dissemination/` | `deliverable` — produce a deliverable | scope against contract → drafting → quality and compliance review → release |
| `examples/` | `research-to-product`, `qwen-eval-followup` | demo pipelines exercising every gate type and cross-process requirements |

## Minimal template

See `processes/template.yaml` — copy it:

```bash
cp processes/template.yaml processes/my_process.yaml
```

Then edit.

## Required concepts

### Process (`process`)

```yaml
id: my-process              # kebab-case, unique
version: 1.0.0              # semver bump on breaking gate change
display_name: "My Process"
mission: "One-line why"
owners: ["management"]
tags: ["ops"]
description: |               # longer narrative, goes into management overview
global_context: |            # strategy blurb propagated to every stage's abstract
stages: [...]
```

### Stage (`stage`)

Order matters — engine walks sequentially. A stage is **tightly coupled internally** (steps may share sandbox files) but **loosely coupled globally** (only artefacts + abstract cross the gate).

```yaml
- id: stage_one              # kebab-case, unique within process
  display_name: "Stage One"
  owner: scientific          # scientific|engineering|software_engineer|business|budget|management|chairman
  metadata:                  # ← every field here is rendered to management at gate
    description: "What happens here."           # required, 1-3 sentences
    purpose: "Why this stage exists."           # business/scientific rationale
    comments: |                                # free-form markdown, caveats for management
      Tip: check artefact X before approving.
    key_questions:                              # management must answer these to approve
      - "Is X true?"
    expected_artefacts: ["markdown: Report", "table: Results"]
    inputs: ["Problem canvas"]
    outputs: ["Report"]
    risks: ["Risk if threshold moved"]
    links: ["guidelines/mission.md"]
    checklist: ["Kill-criterion written"]       # grunt checklist, tick before proposing gate
    budget_hint: "moderate — 5k tokens"
    owner_notes: "Note to management from owner"
    abstract_for_next_level: "Stage {stage} → {reason}."  # template for hierarchical propagation
  gate:                       # controls exit — OQ-004 (management = inline block until correct level decides)
    type: peer_review         # none|peer_review|budget_check|management|chairman
    reviewers: ["scientific"] # role or persona instance role:project:character (author≠reviewer enforced)
    sla_seconds: 3600         # after this, escalation fires
    escalation: escalate      # escalate|auto_approve|auto_reject
    jury: []                  # specialist roles/personas to consult in parallel at this gate (Q7: static per gate)
    require_artefact: true    # if true, the gate needs at least one artefact the company produced in this stage
    decided_by: jury          # jury (default) | human — human = the decision cannot be undone; see ADR 0007
    confidence_threshold: 0.85
    requires:                 # Q3: multiple blocking requirements (AND); advisory vs blocking
      - id: prior-evidence-spec
        kind: artefact        # artefact|knowledge|workspace|git|file|templates — all machine-checked
        description: "Evidence spec artefact from research-to-product/validation must exist"
        blocking: true        # gate stays closed until satisfied
        process_id: research-to-product  # omit = current process; cross_project for cross-process edge
        stage_id: validation
        artefact_kind: markdown   # the format it is written in
        artefact_type: evidence-spec  # what it is; a step must declare it in expected_artefact_types
        human_supplied: false # true = a fact from outside the company, handed over by a person
        scope: project        # project (default: same project cohort) | run | global
        query: "qwen benchmark"  # for kind: knowledge
        min_hits: 1
  entry_criteria: "What must be done before entering"
  exit_criteria: "What must be true before gating"
  project_id: qwen-eval       # optional: scope gate to persona project cohort
  steps:                      # ordered, may be parallelized by executor
    - id: step_one
      name: "Do thing"
      description: "..."
      uses: "tool:paper_search"   # hint shown to the agent (which approach/tool to prefer)
      agent_role: scientific       # which specialist executes (resolved to the project's persona instance)
      allowed_tools: [web_search]  # extra harness tools for this step (on top of the role's allowlist)
      tool_sets: [workspace]       # extra tool sets for this step (on top of the stage's and the process's)
      expected_artefact_kinds: [markdown, table]   # formats: the step fails unless it publishes these
      expected_artefact_types: [evidence-spec]     # what it publishes, so a gate can require it by name
      parallel_group: research     # steps sharing a group run concurrently; others run in order
      timeout_seconds: 600         # wall clock for this step; 0 (the default) = no clock, the step takes as long as the work does
```

A step's clock is the process's to set, per step. Leave it out unless the step genuinely has a deadline: a step that is cut off publishes nothing. A stage without `steps` runs as one implicit step, `work`, with no clock; a stage that needs a deadline declares its step and sets `timeout_seconds` there.

### Timetable (`timetable[]`) — a process that starts itself

A process may declare when it starts itself. Every entry that comes due starts a **new run** — an *Occurrence* — with
its own Attempts, gates and Usage cap; a process never loops inside one run to repeat itself (ADR 0042).

```yaml
auto_execute: true            # required: an occurrence nobody executes is not scheduled
timetable:
  - id: morning               # names the entry; the overlap rule and the console use it
    every: day at 09:00       # or: weekday at 09:00 · mon,thu at 08:30 · mon-fri at 07:00, 13:30 · month on 1 at 07:00 · 4h (interval, at least 5m)
    brief: "What appeared overnight?"   # the run's topic
    usage_cap_tokens: 200000  # optional Usage cap per occurrence (none unless asked for)
    budget_cap_usd: 2         # optional Spend cap per occurrence
    time_zone: Europe/Vienna  # optional; the Company time zone (Settings → Company) otherwise
  - id: launch
    at: 2026-10-24T09:00      # once
  - id: odd-one
    cron: "0 9 13 * fri"      # five fields, for what the phrases cannot say
```

Where it fires is runtime state, not part of the definition: a **company** process is armed for the company as soon as
it loads; a **project** process fires only for projects it was armed for (the project page, `timetables.arm`, or
management's `companai_timetable` tool) — or for the `project_id` the definition names. Pausing stops the next
occurrences and leaves a running one alone. A new version keeps where it is armed; changed times take effect from the
next occurrence, and a version without a timetable disarms it everywhere.

Rules the engine applies on its own:

- **Arming does not fire what was due before it.** The next moment is counted from the arming.
- **Overlap:** an occurrence whose previous run of the same entry is still open (any state but completed or aborted)
  is skipped and recorded, never started beside it. Three skips in a row put an entry in the Inbox.
- **Outages:** after a restart the latest missed occurrence still starts if it is at most half its period late (12 h at
  most; a day for a one-off). Earlier ones are one skip between them; a backlog is never replayed. A missed one-off is
  an Inbox entry, because it never comes again. A definition whose `at:` passed more than a day ago loads with a
  warning, since that entry will never fire.
- **A run that cannot be created** (an unregistered Due check, an unknown tool set) counts as a skip, so it reaches
  the Inbox after three in a row rather than failing quietly every day.
- **Priority:** an occurrence of a project process is foreground, of a company process background.
- **What the run knows:** its step prompts say which occurrence it is, when it was due, and what the previous
  occurrence published, so the work can report what changed since.

Three more fields, for housekeeping that should run on a clock but only when there is something to do:

```yaml
timetable:
  - id: nightly
    every: day at 03:00
    when: memories-due      # a Due check registered in code (`timetables.registerDueCheck`); nothing due = a quiet skip
    when_idle: true         # the run waits for a free housekeeping lane; not started by the next moment = a skip
    for_each: project       # company processes only: one occurrence per active project (a Goal, or a run in 30 days)
```

A Due check answers with the run's brief and context, or with nothing; a skip because nothing was due never reaches
the Inbox. Registered checks: `memories-due` (memory review), `searches-settled` (dream cycle: a stage closed with a
replayable search since the last dream).

A one-off occurrence of any `auto_execute` process can be booked without touching its timetable (`timetables.book`
with `in: 4h` or `due: 2026-10-24T09:00`; the project page; management may keep at most three pending per project).

### Hold (`stage.hold`) — a stage that waits for the clock

```yaml
  - id: follow-up
    hold: { after: 4h }                   # 4 h after the previous stage's gate approved (after run creation on a first stage)
    # hold: { not_before: 2026-10-24T09:00 }   # an absolute date-time, Company time zone
    # hold: { at: mon at 09:00 }               # the next matching calendar time after the previous gate approved
```

The run waits before the stage until the moment comes; it needs nobody, so it is never an Inbox entry, and a person
may release it early from the run page. A Hold delays a stage's first Attempt only — a rework starts at once.

### Gate types

| type | when to use | SLA default | jury typical |
|------|-------------|-------------|--------------|
| `none` | no approval needed (auto-advance) | — | — |
| `peer_review` | scientific/tech review, cheap | 1800s | [] |
| `budget_check` | may be spendy | 7200s | [] |
| `management` | big decision, needs jury | 7200s | `["budget","scientific","engineering","business"]` |
| `chairman` | final scale/pivot/kill | 14400s | [] (but sees jury synthesis) |

### Gate requirements (`requires[]` — Q3)

All `requires[]` are ANDed. A requirement is a fact the company checks for itself — never a person's word (ADR 0007). `blocking: true` → gate stays closed (`REQUIREMENTS_BLOCKED` error naming the missing ids); the run parks in `waiting_requirements` and autonomy reworks the stage, bounded. `blocking: false` → advisory (flagged in the management card but doesn't block).

Kinds: `artefact` (artefact lookup by process/stage/format within scope — `cross_project` for rare cross-process edges), `knowledge` (vector search hits ≥ `min_hits`), `workspace`, `git`, `file`, `templates`. An artefact requirement names what it needs by `artefact_type` (what the artefact *is*, e.g. `legal-clearance`), not only `artefact_kind` (the format it is written in); a step declares what it publishes in `expected_artefact_types`, and a requirement naming a type no step publishes fails to load unless it is `human_supplied`.

`human_supplied: true` marks the one fact the company cannot produce — a legal clearance, a signed form. A person hands it over as an artefact (`runs.supply_artefact`, or the Supply control in the run view); the run resumes by itself once nothing blocking is open. The wait is bounded: with nobody there when the grace passes, autonomy interrupts the run with a reason rather than parking it forever.

Cross-process edges via `process_id`/`cross_project` are rare (most processes are isolated sequential pipelines, Q3); a gate may have multiple requirements (e.g. `prior-evidence-spec` blocking + `prior-knowledge-search` advisory, as in `qwen-eval-followup.yaml:25`). Inspect in the run view (requirements tab) or `runs.get` → `requirements`.

Definitions written before ADR 0007 still load: `manual` and `checklist` requirements are dropped on read with a `process/definition-warning`, and `web_search` becomes `artefact`.

### Hierarchical propagation

When a gate is `approved`, engine renders `abstract` (via `stage.metadata.abstract_for_next_level` or deterministic synthesis, or custom the deterministic abstract renderer) and emits it to the next stage. Next level's specialists/jury see only this abstract + artefacts, not raw logs — that's the loose hierarchical coupling.

## Writing good management metadata (the point of the exercise)

The user requirement: "There should be comments and metadata for the stages that are needed for the management to understand."

Checklist for each stage:

- [ ] `metadata.description` is 1-3 sentences — not jargon.
- [ ] `metadata.purpose` explains why this stage exists (kill a bad idea? validate? de-risk?).
- [ ] `metadata.comments` tells management what to watch for — where people cut corners, what question kills the project cheaply.
- [ ] `key_questions` are actual yes/no answerable at gate — not vague.
- [ ] `expected_artefacts` names the human-readable output (markdown report, table, plot, video) — management should demand it.
- [ ] `checklist` is tick-before-proposing — grunts fill it.
- [ ] `links` point to guidelines or papers — traceability.
- [ ] `budget_hint` helps Budget specialist — tiny/moderate/heavy plus ballpark tokens.

The console renders the management card exactly as the gate proposal carries it (`runs.get` → `management_card`).

## Company roles

A company process says which company event it answers: `company_role: project_start | leit_start | topology_change | reflection |
memory_review | process_change | guideline_change | guideline_retire | human_question | template_change |
project_template_change`. The engine looks processes up by role (`engine.companyProcess`), never by id, so a renamed or
re-versioned definition keeps its job; `processes.company_roles` shows the mapping. `trigger:` is the sentence the
library shows for when the company starts it; `reflect: false` marks housekeeping processes whose gates do not start a
reflection. Definitions from before these fields are recognised by their historical id.

## Tool sets

Steps get the harness tools their role allows plus, for company processes, **tool sets**: named bundles registered in
code (`packages/runtime/src/toolsets.ts`) and asked for by name in the YAML — `tool_sets: [topology]` on the process,
on one stage when only that stage needs them (`memory-review` gives `memory_review` to `curate` only), or on one step
when only that step does (`project-start` gives `workspace` to its `layout` step). The three are unioned. The name is
the whole contract: the console lists registered sets and their users (`processes.tool_sets`), loading a definition that
names an unregistered set records a warning, and starting a run from it fails with the registered names. Because the
list lives in the definition, it is versioned and changed like everything else about a process (process-change), and a
new set is one `registerToolSet` line. A step that asks for nothing gets nothing beyond the baseline below (ADR 0035);
definitions stored before this field existed have the historical mapping written into them as they are read.

Registered sets: `topology`, `project_templates`, `reflection`, `memory_review`, `process_change`, `guidelines`, `triage`, `templates`, `workspace` (lay the project folder out, commit it, enter a protected part of it, decide a held write), `catalogue` (Leitprojekt library survey: scan the charter roots, annotate, write the index; see `docs/LEITPROJEKTE.md`). A set may also register a *check* that names unfinished work after a step; the engine then continues the step (`max_continuations` per step, default 3).

## Execution

Every step is executed by a real specialist agent (harness session) with the role's tool allowlist plus the CompanAI
tools `companai_publish_artefact`, `companai_read_artefact`, `companai_request_model_change`,
`companai_search_knowledge`, `companai_remember`, the guideline/template/catalogue/document read tools, and
`companai_spawn_worker`/`companai_await_worker`. On top of that it gets the tool sets its definition asked for and the
tools its situation earns it: the messaging tools where the project topology has somebody to message, and the three
tools a write refusal names where there is a project (ADR 0035). The agent must finish with
`companai_submit {summary, artefact_ids, open_questions}`; a step that publishes no artefact fails the stage
(steerable: fix the instruction with `steer`, then execute again).

## Lifecycle

```
create run → execute steps → propose gate → (jury?) → approve/reject/amend → advance → …
                  ↓                    ↓
              BUDGET BLOCK        SLA escalate/auto
                  ↓                    ↓
            steer(resume)         tick() handler
                  ↓
             meeting (any time) → guideline deltas → refresh specialists
```

## Examples

- `processes/examples/research-to-product.yaml` — 5-stage pipeline (ideation→validation→prototyping→exploitation→publication) with rich metadata, `project_id` optional, no cross edges.
- `processes/examples/qwen-eval-followup.yaml:1` — linked follow-up (`project_id: qwen-eval`, `depends_on: ["research-to-product"]`, `prior-review` stage with blocking `artefact: research-to-product/validation` + advisory `knowledge: "qwen benchmark"`), validates Q3 + Q8.

See `docs/SPEC.md` for the rationale (primary artefact links, vector search secondary).

## Validation

```bash
pnpm test                                  # includes parsing every YAML in processes/
node --import tsx/esm -e "import {parseProcessYaml} from './packages/domain/src/index.ts'; import {readFileSync} from 'node:fs'; console.log(parseProcessYaml(readFileSync('processes/my_process.yaml','utf8')).stages.length)"
```
The console (`/companai/`) shows the management card exactly as the gate renders it.
