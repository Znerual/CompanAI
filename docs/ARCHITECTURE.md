# CompanAI Architecture

CompanAI is a Cordis plugin mounted into DeepSeek Harness. This document is the *how*; `DECISIONS.md` is the *why*,
`SPEC.md` the original requirements and Q&A.

## 1. Packages

```
@companai/domain   pure: schemas (zod), state types, policy/jury/abstract functions, hashing, lexical embeddings
@companai/store    node:sqlite: JsonRepo<T> per record type, audit chain, decision chain, knowledge vectors, ledger
@companai/runtime  harness plugin: Companai (core service) + AgentRunner + ProcessEngine + DecisionChain + MeetingEngine + tools + API
@companai/dsh-bundle  cordis.patch.yml inserting the runtime row (installable via `dsh plugin add`)
ui/                React console, static files served by the runtime under /companai/
```

Dependencies point downwards only: runtime → store → domain. The harness is reached exclusively from `runtime`.
Harness packages are **peer dependencies** resolved at runtime through the harness installation (dev: symlinks
created by `scripts/link-harness.mjs`; installed: `$DSH_HOME/profiles/node_modules`), so exactly one module
instance of `@deepseek-ai/cordis` and friends exists in the process.

## 2. Plugin entry (`packages/runtime/src/index.ts`)

One Loader row (`id: companai`) with a schemastery `Config` (`config.ts`). `apply(ctx, config)`:

1. `createCompanai(ctx, config)` builds the graph: `Companai` (provides `ctx.companai`), `ProcessEngine`, `DecisionChain`, `MeetingEngine`, and provides `ctx.companaiServices`.
2. loads `processes/*.yaml` into the versioned process table (`process/definition-loaded` audit events),
3. registers the model-facing tools (`tools.ts`),
4. starts the SLA scanner on `ctx.timer` (every `slaTickSeconds`),
5. restart recovery (`recovery.ts`): queued/running jobs → failed and re-entered (interrupted stages execute again, at most 3 times in a row; live meetings stay live and their agents rejoin with the transcript; interrupted meeting workers are spawned again; preparing/closing meetings are prepared/closed again; jury gates re-fired, unanswered requests re-scheduled). `COMPANAI_RESUME_ON_RESTART=0` parks the work for a human instead,
6. `ctx.inject(['webServer','connection'])` mounts the HTTP API + console when a web server exists (web profile only).

`inject = ['tools','agents','sessions','systemPrompt','llm']` so the Loader waits for the harness core.

## 3. Companai core (`core.ts`)

- **Paths**: `dataDir` (SQLite, artefact files, agent workspace) + repo dirs resolved against `COMPANAI_ROOT`.
- **Store**: `CompanaiStore` opened on `<dataDir>/companai.sqlite` (WAL). Closed on plugin unload.
- **Events**: `record(type, actor, payload, ref, sessionId)` = audit row + `companai/event` Cordis emit + SSE fan-out; `emitEphemeral()` skips the audit row (stream deltas, progress, usage ticks).
- **Model routing**: a Tier lists Candidates (`{endpoint, model}`) in the order a turn tries them; `route('primary'|'utility')` returns the first Candidate of the default or utility tier whose Endpoint is enabled and not Down. `runAgent()` walks at most two Candidates: a turn that fails before any usage (`isInfrastructureFailure`) counts against its Endpoint (`Endpoints.markFailure`, two qualifying failures = Down, a missing credential = Down at once) and restarts on the next Candidate, recording `endpoint/failover` — or `endpoint/failover-declined` when the next Candidate is paid and the budget will not cover it. Health is in memory only; a Down Endpoint is probed with `GET {baseURL}/models`. See `docs/adr/0002-turn-level-candidate-failover.md`.
- **Configuration**: the `companai` settings section (`ctx.settings.installSection`) layers over the plugin's patch row, so a console write wins over the `!!js` env expression for that field, including across restarts, and an unset returns it. A committed change reaches `Companai.applyConfig`, which re-resolves the tiers; the paths, the store and the embeddings provider keep what they booted with. Endpoint fields (base URL, `apiKeyEnv`, models) live in the harness `llm-pi-ai` section and credential values in `ctx.credentials` — CompanAI stores neither. See `docs/adr/0001-settings-ownership-split.md`.
- **Budget**: `meter()` prices provider-reported usage per assistant message (`pricing.yaml`, key `provider/model` or `model`) into the ledger with run/stage/step/meeting/proposal attribution. `preflight()` throws `BudgetExceededError` when `workers × 3 calls × (prompt + headroom + max output)` does not fit the remaining run cap (or the global cap).
- **Artefacts**: `publishArtefact()` is the only write path — content hash, file mirror under `artefacts/<process>/<stage>/`, `artefact/published` audit event with the producing session id.
- **Jobs**: `startJob()` runs long work in the background with a durable `Job` record and `job/*` events.

## 4. Agents (`agents.ts`)

Every specialist invocation is a real harness agent created with `ctx.agents.create({ sessionId, agentOptions, setup })`.
In `setup(agentCtx)` — before the agent is announced — the runner:

- shadows the deployment persona with the specialist persona (`systemPrompt.section({ name: 'deployment:persona', … })`),
- restricts inherited global tools to the role allowlist (`tools.restrict({ allow })`, unknown names dropped),
- registers CompanAI tools on the agent scope (`companai_publish_artefact`, `companai_read_artefact`, `companai_search_knowledge`, `companai_remember`, `companai_spawn_worker`, …),
- attaches the structured-output contract when requested: a scoped `companai_submit` tool whose parameters are the JSON schema, an instruction section, a monotonic guard and a `tools/result` commit (same pattern as the harness in-process subagent driver),
- subscribes to `session/event` for streaming (`assistant/chunk`), tool calls, usage (`assistant/message.usage`) and incidents (`llm/retry`, `turn/end` errors).

`PersonaAgent.send(prompt)` = `agent.followup(userMessage)` + `whenIdle()` bounded by a per-purpose timeout (steps 600 s, jury 600 s, meeting reply 240 s + one 60 s wrap-up turn with tools closed, ask 120 s) with a hard cancel + 30 s grace so a stalled provider can never block a run. The turn's events (`snapshotEvents(startSeq)`) are summarized into text, tool calls, usage, retries and the `turn/end` reason. One-shot runs dispose the agent afterwards; meeting participants stay alive for the meeting.

Because each agent has its own harness session, the harness web UI can open any specialist's full transcript;
artefacts, votes, step runs and meeting turns store that `agent_session_id`.

Images: personas use the harness `read_image` on image-capable routes (`input: [text, image]` per model in the patch); PDFs: `companai_read_pdf` (`documents.ts`) renders pages with poppler into the harness attachment store and returns them as image blocks beside the text layer.

## 5. Process engine (`engine.ts`)

`ProcessRun` is mutated only here, under a per-run `KeyedMutex`. Stage execution is a job:

1. `preflight` (budget) for the stage's worker batch,
2. steps run in order; steps sharing `parallel_group` run concurrently (`mapLimit(agents.maxParallel)`),
3. each step resolves its actor (`step.agent_role ?? stage.owner` → persona instance for the run's project, auto-created as `<role>:<project>:default`), builds the persona (role doctrine → guidelines → character → process overview → management card → memory recall) and the task prompt (brief, human steers, abstracts of completed stages, artefacts so far, deliverables, checklist), then runs the agent with the step tools and the `{summary, artefact_ids, open_questions}` output schema,
4. a step that publishes nothing fails (findings must be artefacts); expected artefact kinds are enforced,
5. `StageRun`/`StepRun` records carry cost, tokens, session id, summary, error; the run becomes `running` (ready to propose) or `failed`/`blocked_budget` (steerable).

`proposeGate` assembles the payload (management card, process overview, artefact pack, artefact list, requirement evaluation, step summaries, open questions, previous abstracts, participants, costs, gate) and hands it to the decision chain. `gate.type: none` advances directly. Requirements are machine-checked facts (ADR 0007): `artefact` (scoped to project/run/global, matched by `artefact_type` as well as format, cross-process via `process_id`/`cross_project`), `knowledge` (lexical vector hit threshold), `workspace`/`git`/`file`/`templates`. `require_artefact` counts only what the company produced, never a `human_supplied` document a person handed over with `runs.supply_artefact`.

`resolveGate` (called by the chain) advances with a rendered abstract stored in `run_context.abstracts[stage]`, or marks the run `failed` on rejection. `steer` records the instruction (binding for later steps) and unblocks failed/blocked/interrupted runs; `interrupt`/`resume`/`setBudgetCap` are audited.

## 6. Decision chain (`decisions.ts`)

- `propose` → `evaluatePolicy`: low risk + confidence ≥ threshold + non-management gate → `auto_approved` immediately; otherwise `pending` with `deadline_at = now + sla`.
- `decide(approved|rejected|amended)` enforces `violatesAuthorReviewer` (same actor or same role-level actor) and `isAuthorizedDecider` (gate reviewers + escalation ladder; `human:*`/`chairman` always), computes the amendment delta, appends a hash-chained `DecisionRecord`, then `engine.resolveGate`.
- `runJury` fans out to the gate's `jury[]` (or the four default roles) — each vote is a one-shot agent with the `JURY_VOTE_JSON_SCHEMA` contract, grounded in the persona's memory recall — then `synthesizeVotes` (majority, budget veto → `needs_discussion`).
- `ask` is the interactive, short-answer channel (≤400 chars, one point); `spawnWorker: 'visual'|'deep_think'` starts a background agent that publishes a chart/table or memo artefact while the short answer returns.
- `tick` applies the gate's escalation to expired proposals: `auto_approve`/`auto_reject` settle; `escalate` doubles the SLA and raises the level.

A jury whose jurors crashed (provider error, timeout — votes read `agent failed: …`) has not voted: the SLA tick re-fires it after 1, 2 and 4 minutes (`decision/jury-failed`, `decision/jury-refired`); after three failures it is left to the human (`decision/jury-given-up`). Jurors get `agents.juryTimeoutMs` (default 600 s) per vote.

Jurors return a structured verdict: `finding` (one clause, the headline), `evidence` (artefacts, hashes, paths, numbers), `fix` (what would flip the vote), `rationale`. `gateHeadline` (domain) renders one line — verdict first, reasons second — used by the inbox, the gate page and the run view. A gate proposal carries the latest artefact per deliverable title (`latestPerTitle`, `artefactTitleKey`); earlier rework versions are listed as `superseded_artefact_ids`. The console's gate page is decision-first (headline, jurors, deliverables, buttons) with an *Inspect* strip: stage timeline (`runs.stage_timeline`: attempts, steps with tools called, continuations, proposals, verdicts, restarts, jury retries), the actual turn of a step from the harness session log (`sessions.transcript`), artefact versions with a line diff (`artefacts.diff`), rework history, crash log per juror. Block prefills the reason with the jury's `fix`.

## 7. Meetings (`meetings.ts`)

Lifecycle `scheduled → preparing → ready → live → closing → done`:

- **schedule**: participants resolved to persona instances (project cohort), template detected from the agenda.
- **prepare** (job): each participant writes a brief (`{brief_md, questions}`) as an artefact; the deck artefact = agenda + linked context (run card, abstracts, artefacts, proposal) + pre-reads + template sections.
- **start**: one persistent agent per participant with persona + meeting context + brevity rules; participants get `companai_spawn_worker` and `companai_read_artefact`.
- **say**: the user's turn is recorded and the round runs in the background under the meeting mutex: explicit `@handle` mentions pick speakers, otherwise the utility model picks 1–`max_speakers_per_turn`; each speaker replies (streamed as `meeting/turn-delta`, clamped to `reply_sentences + 1`); one cross-talk exchange if a reply mentions a colleague; if nobody asked the human anything, the facilitator adds one short question. Worker results are posted as `worker` turns and injected into every participant.
- **close**: agents disposed; minutes via the utility model (`summary_md, decisions, actions, guidelines, adaptations, ideas`) plus marker-based deltas (`GUIDELINE:`, `ACTION:`, `DECISION:`, …) → `GuidelineDelta` rows; minutes artefact. `deltas.apply` appends guidelines/adaptations to `guidelines/meeting_deltas.md` and reloads the specialists.

## 8. Specialists & memory (`specialists.ts`)

Roles come from `specialists_configs/<role>.md` (front matter: `display_name`, `tools`, optional `provider`/`model`);
guidelines from `guidelines/*.md`; both hashed into `persona_version`/`guideline_hash` snapshots. Persona instances
are `role:project:character` with seniority. Memory scopes in the knowledge table: `instance` (private), `project`,
`shared` (per role, via `promote`), `global`. `recall()` searches all four with the configured embeddings
(OpenAI-compatible endpoint when configured, deterministic lexical vectors otherwise).
Roles that list `skill` in their tools (software_engineer, engineering) get the harness skill catalogue: the filesystem
provider serves `skills/mattpocock/` (vendored by `scripts/skills-sync.sh`; re-enabled in `companai.dev.patch.yml`, see
SPECIALISTS.md → Skills).

## 9. HTTP API & console (`api.ts`, `ui/`)

`POST /companai/api/<op>` with a JSON body (GET with query params works for reads). Auth: the harness connection's
signed cookie (`requestRejection`); the SPA index goes through `authorizeIndex` (token → cookie). `GET
/companai/api/events` is an SSE stream of all events (`?since=<seq>` replays audit rows). Ops are listed in
`CompanaiApi` (`state`, `processes.*`, `runs.*`, `proposals.*`, `decisions.*`, `artefacts.*`, `knowledge.*`,
`projects.*`, `roles.*`, `personas.*`, `meetings.*`, `deltas.*`, `jobs.*`, `audit.*`, `budget.*`).

The console is a hash-routed SPA with no store: the hash is the navigation state, everything else is local `useState` plus a
`tick` that a coalesced SSE stream bumps. Home (`#/`) is two panes, the `Inbox` and the calendar, split by one draggable
splitter; every other route is a page in the full window. Clicking an inbox row or a calendar mark opens the thing itself —
a run at the step that failed, a meeting room, a held write or a single message on its own page — and `‹ Back` walks the route hierarchy rather
than the browser history. `timeline.list` takes an optional `project_id` or `run_id`, which is how the run page and the
project page draw their own axis instead of borrowing the home calendar. See `docs/adr/0008-drill-down-is-a-page-not-a-pane.md`.

## 10. Concurrency & scale

- All run mutations serialize per run (`KeyedMutex`); different runs proceed in parallel; step fan-out is bounded by `agents.maxParallel`.
- Idempotency guards: a proposal can be decided once; a run cannot execute while waiting or executing; `withdraw` releases a waiting run.
- SQLite in WAL mode with synchronous calls: every write is atomic; multi-row changes use `transaction()`.
- Long work is always a job (stage execution, meeting prepare, workers); the API returns immediately and the UI follows via SSE.
- Provider stalls are bounded by pi-ai `streamIdleTimeoutMs` (120 s in the dev patch) and CompanAI's own turn timeouts; providers are marked unhealthy and routes fall back.
- Web search (`web_search`) runs through CompanAI's own provider plugin `companai-web-search` (`packages/runtime/src/websearch.ts`,
  inserted by `companai.dev.patch.yml`, selected as `web.searchProvider: openrouter-sonar`): OpenRouter's `perplexity/sonar`
  with `OPENROUTER_API_KEY`. dsh-base ships only the DeepSeek search provider, and the harness's Perplexity provider reads
  sources from Perplexity's `search_results`/`citations` only, while OpenRouter relays them as OpenAI-style
  `annotations[].url_citation`; ours reads all three, so the tool returns URLs, not just citation markers. `web_fetch` is
  the harness's plain HTTP provider. A misconfigured provider surfaces to the agent as
  `Error: configured web provider "…" is not registered` on every call — check the boot log and the patch first.
  The installed-profile mode (`make install-plugin`) drops `insert` rows, so web search is dev-loop only until the bundle carries the plugin.

## 11. Collaboration (`collaboration.ts`)

Per-project **message topology** (channels with members; pair/group/report/broadcast), proposed by the management
persona when the project's first run is created (fallback hub-and-spoke), enforced on every `companai_send_message`
(no shared channel → blocked + audited), delivered as an inbox digest in each step prompt and via
`companai_read_messages`. Changes go through a `TopologyChangeRequest` that the management and budget personas both
approve (utility model votes with their persona prompts); the human can override. Step owners can spawn short
same-persona **workers** (`companai_spawn_worker` / `companai_await_worker`) for narrow sub-tasks. See
`COLLABORATION.md`.

## 12. Company processes (`processes/company/*.yaml`)

The company runs itself through ordinary process definitions with `kind: company` and `auto_execute: true`: stages
execute without a click, gates are proposed automatically, `decided_by: jury` lets the reviewer personas settle a
gate themselves (by majority of the jurors who did not write the work, ADR 0038), and `on_approve` names an effect the engine runs (`apply_topology`, `promote_memories`,
`apply_process_version`; registered in `createCompanai`). `for_each: participants` fans a step out to the actors in
`run_context.participants`.

| process | trigger | gate | effect |
|---------|---------|------|--------|
| `project-start` | first run of a project (`waiting_project_start`) | chairman (jury) | `apply_topology`, release waiting runs |
| `reflection` | every gate decision except its own and memory-review's | none | memories via tools |
| `memory-review` | idle timer when a cohort is due, or the human | psychiatrist (jury) | `promote_memories` |
| `topology-change` | worker tool, management, human | management + budget (jury) | `apply_topology` |
| `process-change` | a reflection, or the human | chairman (jury) | `apply_process_version` |

See `COLLABORATION.md` and `MEMORY.md`.

## 12a. Gate verdicts

A gate has three outcomes. **Approve** advances. **Block** (`blocked`) sends the stage back: the jury's feedback
(rationales and "missing" items) is stored in `run_context.gate_feedback[stage]`, injected into the rerun's prompts
("Gate feedback to work in"), and the stage executes again on its own, up to `maxReworks` (3) times — after that, or after a rework that changed nothing (ADR 0030), the run stops and asks a person with the whole last verdict; the budget (run cap, Leitprojekt monthly cap, global cap) bounds it too, and only an undecided jury or a reject brings the human in. **Reject** (`rejected`) means the flaw is fundamental: the run is `aborted`. Jurors vote
`approve | block | reject | needs_discussion`; counted over the jurors who judge substance (the secretary's vote is feedback): majority reject → reject, majority approve → approve, else block. The juror is shown the previous round's votes and which deliverables changed; the rework is shown every vote's finding, fix and evidence.

## 12b. Autonomy

With `autonomy: true` (default) every run executes its stages and proposes its gates on its own; gates are decided by
the reviewer jury unless the definition says `decided_by: human`; approval starts the next stage. The human steers
(messages, meetings, `runs.steer`), decides a gate only when the jury cannot (inbox), and interrupts or resumes as
the exception. Questions agents cannot settle among themselves go through the `human-question` process (management +
scientific triage, jury gate, effect `escalate_questions`) before they reach the inbox. An inbox question item opens
the run at its questions. The human answers, takes it to a meeting, or **forwards** it (`runs.forward_question`): a
`request` message goes to the chosen persona, the scheduler runs them, a reply becomes the binding answer
(`answered_by` = that persona, messaged to the asker), a decline hands the question back with the reason
(`process/question-forwarded`, `process/question-forward-returned`).

## 13. Guidelines and project folders (`guidelines.ts`, `workspace.ts`)

Guidelines are versioned records (seeded from `guidelines/*.md` front matter, changed by the `guideline-change` /
`guideline-retire` processes) selected per prompt by role, process, stage and explicit `guidelines:` references in
the process YAML. The project folder (`<projectsDir>/<id>--<slug>`) follows the `project-folder-structure` guideline;
requirement kinds `workspace`, `git` and `file` check it at gates; step agents get the harness file tools with their
project root as cwd (the persona's own folder is named in the prompt) and a tool guard that holds writes outside the folder for management's approval. See
`GUIDELINES.md` and `WORKSPACE.md`.

## 13b. Templates and the secretary (`templates.ts`)

Company templates (seeded from `templates/*.md`) and project adaptations, resolved per project; changed through the
`template-change` (management + chairman jury) and `project-template-change` (project management jury) processes by
the secretary — a company-wide persona (`scope: company` in the role file, like chairman and psychiatrist) that also
joins every project-process jury as the consistency check. Step prompts list the applicable templates; artefacts tag
the template they follow. See `TEMPLATES.md`.

## 14. Testing

`pnpm test` — `packages/domain/tests` (DSL, policy, jury, hashing, embeddings), `packages/store/tests` (repos,
chains, vector search, ledger), `packages/runtime/tests` (a full five-gate walk, requirement blocking, budget block,
SLA tick, meeting rounds/cross-talk/deltas) on a bare Cordis `Context` with a scripted `runAgent` and fake direct LLM
(`tests/harness.ts`). Live verification uses `scripts/smoke.sh` against a running harness.
