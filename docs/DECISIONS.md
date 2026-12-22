# CompanAI — Decisions & Open Questions Log

> Living document — every decision taken without explicit human approval is logged with rationale, alternatives, revert cost and follow-up. The second half records all human Q&A that resolved the open questions.

- **Created:** 2026-09-02 18:30
- **Owners:** Muse Spark + ruzickal
- **Build windows:** 8h initial + sprint-2 (feedback integration + UI + harness-native spike)
- **Status of harness integration (updated 2026-09-03, D-013):** CompanAI is now **harness-native** — a Cordis plugin bundle (`packages/runtime`, `packages/bundle`). The Python prototype and the earlier bridge/profile scaffolds live in `legacy/`. Sections 2–3 below record the original decisions and Q&A; where they name Python modules or FastAPI endpoints, the TypeScript equivalent is described in `ARCHITECTURE.md`.

---

## 1  Tier map

| Tier | Concern | Owner plugin |
|------|---------|--------------|
| T0 | Kernel: plugin context + session log | `companai/core/*` |
| T1 | Process management: YAML DSL, engine, stage metadata | `companai/process/*` |
| T2 | Decision chain: proposals, gates, hierarchical propagation | `companai/decision/*` |
| T3 | Specialists: persona injection, tool scoping, persona instances | `companai/specialists/*` |
| T4 | Knowledge & artefacts: provenance, vector memory, rendering | `companai/knowledge/*` |
| T5 | Budget & telemetry | `companai/budget/*` |
| T6 | Meeting & console (agenda→deck→live→transcribe→delta) | `companai/meeting/*`, `companai/console/*` |
| T7 | Integration: DSH Cordis bridge, deployment | `harness-profile/`, `packages/companai-bridge/` |

---

## 2  Decisions taken (D-001 … D-012)

### D-001 — Substrate: DSH-inspired Python Context, harness-native deferred
- **Date:** 2026-09-02 18:30, **confirmed** 2026-09-03 (human: `../deepseek-harness` clone exists, `npm` available)
- **Status:** ✅ Implemented as `companai/core/context.py:12` (`Context`, `Service`, `EventBus` with `on/emit/waterfall/bail/effect` + reverse-order `dispose()`). Harnesses's `packages/core/session`, `tools`, `agent`, `system-prompt` are mirrored 1:1. A TS `CompanaiService` at `packages/companai-bridge/src/index.ts:1` (`ctx.provide('companai', ...)`, 6 `defineTool` wrappers) is scaffolded and mountable via `harness-profile/cordis.patch.yml:41`, but **not required** — default is Python-native kernel.
- **Rationale:** Empty repo + no `dsh` binary at T0; blocking on harness build would waste 1-2h. Python kernel ships a runnable vertical slice while staying wire-compatible (`everything-is-a-plugin`, `append-only SessionEvent`). Each `companai.*` service maps 1:1 to a future `@companai/dsh-*` Cordis plugin.
- **Follow-up:** When harness build is wanted, `harness-profile/package.json:3` stacks `dsh-base`+`dsh-web-app` and `packages/companai-bridge/src/index.ts` proxies to `COMPANAI_API_BASE` (default `http://localhost:8000`). Full harness run: see `README.md:77` (skipped for now).

### D-002 — Session log: JSONL hash chain, harness-delegated when present
- **Date:** 2026-09-02 18:35
- **Status:** ✅ `companai/core/session.py:30` — `SessionEvent {id, session_id, type, timestamp, payload, prev_hash, hash, actor, turn}` where `hash = SHA256(canonical_json(event_without_hash)+prev_hash)`; `SessionStore` in-memory + `SessionPersistence` seam (JSONL now, SQLite drop-in). `replay_prompt()` reconstitutes full transcript for replication; `verify_chain()` detects tamper (EU AI Act auditability).
- **Human resolution 2026-09-03:** harness already does session management (`packages/core/session/src/index.ts` event-sourced). Our store stays as **verifier overlay** when harness is present; otherwise it is canonical. Seam stays (`SessionPersistence`) so `JSONL → SQLite` is one-file swap.

### D-003 — Process DSL: YAML process > stage > step, rich stage metadata
- **Date:** 2026-09-02 18:40 — **Human: keep it.**
- **Status:** ✅ `companai/process/models.py:55` — `StageMetadata {description, purpose, comments, key_questions[], expected_artefacts[], inputs/outputs, risks[], links[], checklist[], budget_hint, owner_notes, abstract_for_next_level}`. `Stage.render_management_card()` renders verbatim at gate (`GET /api/processes/{id}/stages/{sid}/card`). Required, not optional; Pydantic fails loud on missing `description`.
- **Follow-up:** `docs/PROCESSES.md:1` is the authoring guide.

### D-004 — Decision chain: typed gates + hierarchical abstract propagation, DecisionRecord on every outcome
- **Date:** 2026-09-02 18:50 — **Human: also want DecisionRecord on reject (confirmed).**
- **Status:** ✅ `companai/decision/models.py:1` (`GateType none|peer_review|budget_check|management|chairman`, `StageGate.reviewers[]` now supports role **or** persona instance `role:project:character`, `sla_seconds`, `escalation`, `jury[]`, `requires[]`, `confidence_threshold`). Gate payload is management-level, not raw logs; on `approve` engine emits `abstract` (template or `ctx.waterfall('companai/summarize')`) propagated to next stage (loose coupling). `DecisionRecord` written on **every** outcome (`approved|rejected|amended|auto_*`) to `DecisionLog` (`companai/decision/audit.py:56`, hash-chained) and queryable via `GET /api/decisions` + `GET /api/approvals/{id}` (gate inspector).

### D-005 — Specialists: 5 persona plugins + persona instance model
- **Date:** 2026-09-02 19:00 — **Human: wants per-project, per-character memory (role×project×character), multiple personas per role per project, seniority hierarchy, shared pool, instance-specific review.**
- **Status:** ✅ `companai/specialists/base.py:1` + `companai/specialists/instance.py:1`:
  - Role = shared prompt + `tool_allowlist` + `advise()`.
  - Instance = `PersonaInstance.id = role:project:characterId` (`companai/specialists/instance.py:80`) with `seniority 1..5`, `persona_version = hash(prompt+guidelines+model)`, `guideline_hash`, instance-private `KnowledgeStore` slice, project-scoped memory, and role `SharedMemoryPool` (promotion gated). `ProjectStore` manages `Project {id, display_name, process_ids[]}`. `system_prompt_section` injects instance text + guidelines. Gate `reviewers[]`/`jury[]` now accept `role:project:character` — e.g. `scientific:qwen-eval:dr-aris-2` — and audit chain stores exact `ParticipantSnapshot` (`instance_id`, `persona_version`, `guideline_hash`, `model`) on every `Artefact` and `Proposal.payload.participants`.

### D-006 — LLM coupling: provider-agnostic, harness-adapter when present
- **Date:** 2026-09-02 19:10 — **Human: check harness plugin, avoid reimplementing.**
- **Status:** ✅ No private `OpenAICompatibleProvider` needed when harness is present. Harnesses's `packages/core/llm/llm-pi-ai` (`packages/core/llm/llm-pi-ai/src/index.ts`) + `llm-deepseek` are the seams; `harness-profile/cordis.patch.yml:10` declares `providers: lmstudio {baseURL: LMSTUDIO_BASE_URL, models: qwen3.5-35b-a3b, qwen3-27b}` + `openrouter` (`qwen/qwen-3-32b`, `claude-3.5-sonnet`). `BudgetGovernor` wraps `ctx.llm` events `agent/request`/`agent/request-error` when harness-native, otherwise our stub `tiktoken`/`len/4` estimate. Offline default remains `Echo` (no key).

### D-007 — Knowledge & artefacts: provenance-first, vector second, rich participants
- **Date:** 2026-09-02 19:15 — **Human: owner + everyone involved must be stored with artefact context; artefact discovery primary via process links, vector secondary; gate may block on missing prior artefacts.**
- **Status:** ✅ `companai/knowledge/artefacts.py:38` (`Artefact {process_id, stage_id, step_id, session_id, run_id, kind, title, content, content_hash, created_by: instance_id, process_version, participants: ParticipantSnapshot[], lineage[], cost_usd, file_path}`) — `publish()` is the only path, writes `artefacts/<process>/<stage>/<id>.<ext>` and emits `companai/artefact:published` + `SessionEvent`. `KnowledgeStore.put()` enforces `require_process_context` unless `created_by=system`. Artefact discovery primary = `stage.gate.requires[]` with `kind: artefact` (`process_id+stage_id+artefact_kind`, optional `cross_project`); `GateRequirement` supports `blocking` vs advisory. Vector search (`KnowledgeStore.search`, `_hash_embedding` 384d stub until `chromadb`) is secondary — e.g. gate `prior-knowledge-search: artefact` blocking vs `knowledge` advisory in `qwen-eval-followup.yaml:25`.

### D-008 — Budget governor: pre-flight + per-call reserve, per-stage/per-artefact rollup
- **Date:** 2026-09-02 19:20 — **Human: must be transparent in harness and linked to process.**
- **Status:** ✅ `companai/budget/governor.py:99` + `companai/process/engine.py:150`: `preflight(stage,run)` pessimistic `N*(input_est+headroom+max_output)*price + N*mem`, raises `BudgetExceeded → BLOCKED_BUDGET`. `reserve_for_call`/`reconcile` per LLM call (fallback `tiktoken`). **Per-stage/per-artefact attribution** (`ProcessRun.stage_cost_usd`, `artefact_cost_usd`, `Artefact.cost_usd`) aggregated and exposed via `GET /api/runs/{id}/budget` + `GET /api/runs/{id}/artefacts/costed` (`companai/console/api.py:680`) and rendered as stage bars + total in UI (`frontend/src/App.tsx:540`). Harness transparency: governance metrics via `companai/budget:record` SessionEvents + `/metrics` Prometheus (`BudgetTelemetry`).

### D-009 — Meeting: agenda → deck → text WS → guideline delta
- **Date:** 2026-09-02 19:25 — **Human: non-audio first, expand later to true transcript + multi-agent.**
- **Status:** ✅ `companai/meeting/*` (`Meeting {agenda_md, participants: instance_id[], status, deck_markdown, transcript_segments[], guideline_deltas[], artefact_ids[]}`, `MeetingStore`, `MeetingScheduler.schedule()` validates persona instances, `Presenter.build_deck()` 8-template auto-select by agenda keywords, `Transcriber` stub with `whisper.load_model` hook, `GuidelineProcessor` regex `GUIDELINE|ADAPTATION|ACTION|IDEA` → `guidelines/_deltas/` + `refresh_all_guidelines()`). Live via `WS /ws/{session_id}` (session event + meeting chat). **Debate stays short** (Q4/Q6 — see D-010).

### D-010 — Human intervention: steer / interrupt / meeting, all mapped in UI
- **Date:** 2026-09-02 19:30 — **Human: all three must feel intuitive with good process overview.**
- **Status:** ✅ `companai/process/engine.py:394` (`steer: HUMAN_INTERVENTION + unblock FAILED/BLOCKED/INTERRUPTED`, `interrupt: INTERRUPTED + turn-stopping bail`, `resume`). Console `ProcessChain` toolbar (`frontend/src/App.tsx:340`) exposes `▶ Execute • ◇ Propose • ⤴ Steer • ⏸ Interrupt • ▶ Resume • Replay • Verify` per run; `Steer` prompts free text, `Interrupt` pauses, `Resume` resumes. Chain overview shows all processes × runs, stage dots (`done/active/waiting/failed/blocked`).

### D-011 — Console: FastAPI REST+WS (primary), React chain console (new), harness-native if trivial
- **Date:** 2026-09-02 19:35 — **Human: use the right tool to integrate into harness, use it.**
- **Status:** ✅ Primary is `companai/console/api.py:1` (FastAPI, `X-Role` 4-tier `chairman|manager|specialist|viewer`). Endpoints: `state, processes, runs, artefacts, approvals, decisions, knowledge, budget, meetings, sessions, personas, projects, jury`. HTML debug at `GET /`. **React process-chain console** at `GET /ui/` (`frontend/src/App.tsx`) — `ProcessChain` stepper + `GateInspector` (card+requires+artefacts+budget+jury+decision+discussion+replay). Mounted via `StaticFiles(html=True)` (`console/api.py:190`). Harness-native scaffold remains at `packages/companai-bridge/src/index.ts` + `harness-profile/cordis.patch.yml` — **skipped for now** per human instruction, architecture noted in `docs/SPEC.md:9`.

### D-013 — Harness-native rewrite (TypeScript, Cordis plugin)
- **Date:** 2026-09-03 — **Human:** "integrate nicely into the harness, heavy use of its basic features, don't limit our design; a big rewrite is fine."
- **Decision:** Rebuild CompanAI as a DeepSeek Harness plugin bundle. Harness owns agents, sessions, tools, model adapters (`llm-pi-ai`: LM Studio primary, OpenRouter fallback), approvals and the web app; CompanAI owns the company OS: process engine, decision chain, specialists + memory, budget governor, meetings, console, model-facing tools. Own SQLite store (`node:sqlite`, WAL) instead of the harness KV domain because runs/proposals/artefacts/knowledge need real queries, vectors and hash chains at LLM-driven load.
- **Rationale:** the Python version mirrored harness primitives (session log, tool loop, agent loop) without a single LLM call; mirroring meant permanent duplication and no real agents. Every specialist invocation is now a harness session (replayable in the harness UI), and the harness chat agent drives processes through `companai_*` tools.
- **Consequences:** Python (`legacy/python`), the FastAPI console and the old React frontend are retired; process YAML, guidelines, persona files and pricing carry over unchanged (YAML gained `scope`, `parallel_group`, `expected_artefact_kinds`). Meetings became facilitator-driven conversations (≤2 speakers, ≤2 sentences, one cross-talk, one question back) with background workers for long tasks.
- **Verified live:** ideation stage of `research-to-product` executed by real agents (5 artefacts), jury votes, gate decision, meeting lifecycle — all on the OpenRouter fallback after LM Studio rejected the placeholder token (`agent/fallback` in the audit chain).

### D-012 — Testing: deterministic, no keys
- **Date:** 2026-09-02 19:40 — **Human: like it.**
- **Status:** ✅ `pytest 15 passed` (unit + e2e `research-to-product` 5-gate walk + sprint-2 suite). `sprint-2: test_persona_hierarchy, test_artefact_participants, test_gate_blocking, test_budget_rollup, test_jury_interactive, test_process_mutation` use temp `sessions/` + `TestClient`. `python scripts/demo.py` + `bash scripts/e2e_curl.sh` as manual smoke.

---

### D-014 — Collaboration: message topology, two-role change gate, short workers
- **Decision (2026-09-03):** personas of a project communicate only along a versioned **message topology** proposed by the management persona at project start (fallback hub-and-spoke). Changes need approval of **management and budget** (persona votes via the utility model); the human may override. Task splitting is "owner does the work, spawns short same-persona workers for narrow sub-tasks"; cooperation between personas is by message (findings, requests, hand-overs), not by delegating steps. Cross-project members are allowed as the exception. Every message, delivery, vote and worker is audited.
- **Why:** LLM agents flood each other with context if allowed to talk freely; a topology keeps communication explicit, cheap and reconstructible, and gives the manager and the financial expert a lever over the cost of coordination.
- **Consequences:** `packages/domain/src/collaboration.ts`, `packages/runtime/src/collaboration.ts`, five step tools, Collaboration panel on the project page, `docs/COLLABORATION.md`.

### D-015 - The company runs on its own processes; memory through reflection and the psychiatrist
- **Decision (2026-09-03):** project start (staffing + topology, chairman gate), topology change (management + budget jury), gate reflection (per participant, `none` gate), memory review (psychiatrist curates; promotions gated by the psychiatrist as jury) and process change (chairman gate) are **process definitions** (`processes/company/*.yaml`, `kind: company`, `auto_execute`), not engine code. New DSL: `decided_by: jury`, `on_approve` effects, `for_each: participants`. Reflection runs after every gate except those of `reflection` and `memory-review`; a reflection may start `process-change`. Memories carry scope, specificity (stage/process/general), significance, status (retired = archived), dates outside prompts. New roles: chairman (CEO), psychiatrist.
- **Why:** the same visibility, gates and audit apply to how the company organises itself as to project work; reflections make lessons explicit; the psychiatrist keeps prompts lean.
- **Consequences:** supersedes the hard-coded topology proposal and change-request records of D-014; `packages/runtime/src/memory.ts`, `collaboration.ts` reworked; `docs/MEMORY.md`.

### D-016 - Guidelines as versioned records; project folders per guideline; gated writes
- **Decision (2026-09-03):** company doctrine lives in versioned **guideline records** (id, semver, scope by roles/processes/stages), seeded from `guidelines/*.md` front matter and changed only through `guideline-change` (management jury) and `guideline-retire` (chairman jury). Process/stage YAML references guidelines by id; prompts receive only what applies or is referenced. Every project gets a folder `<projectsDir>/<id>--<slug>` whose layout is the `project-folder-structure` guideline; `project-start` v2 sets it up (engineering), gate 1 (management) checks layout + git, the plan stage writes the PM documents (management, budget, business in parallel), gate 2 (chairman) checks them and applies the topology. Step agents work with the harness file tools in their personal workspace; writes outside the project folder are held for management's approval and audited, not refused.
- **Why:** patterns and expected behaviour must be readable, versioned and changeable by the company itself; long-term storage of data/code/results needs one predictable place under version control.
- **Consequences:** `guideline.ts`, `guidelines.ts`, `workspace.ts`, requirement kinds `workspace|git|file`, new guidelines (project-folder-structure, version-control, persona-initialization, project-management, collaboration-messaging, memory-hygiene, artefact-standards), `docs/GUIDELINES.md`, `docs/WORKSPACE.md`.

### D-017 - Autonomy by default; human input is the exception
- **Decision (2026-09-04):** runs execute and propose gates without clicks (`autonomy`), gates default to `decided_by: jury`, approval starts the next stage, steering a blocked run resumes it. Agents ask colleagues by message; open questions to the human pass the `human-question` company process (management and scientific lead answer what they can, jury approves escalation) and only escalated questions reach the inbox. Console: "Execute stage" / "Propose gate" moved under "Intervene manually"; runs are shown as processes in progress.
- **Why:** the process definition already says what is done, by whom and when; a human click adds nothing but latency, and every human question is a cost the company should try to avoid first.
- **Consequences:** `config.autonomy`, `processes/company/human-question.yaml`, guideline `human-input`, effect `escalate_questions`, tests run with `autonomy: false` for determinism plus one autonomous end-to-end test.

### D-018 - Three gate verdicts: approve, block (rework), reject (abort)
- **Decision (2026-09-04):** a blocked gate reopens the stage automatically with the jury's feedback as binding input, as often as needed — the budget bounds it, not a count (2026-09-07: the `maxReworks` stop was removed because formatting and bookkeeping blocks are for the personas to fix, not for the human); a rejected gate aborts the run. Jury vote and human decision both carry the three verdicts.
- **Why:** most gate failures are fixable; the process should fix them itself and only stop when the flaw is fundamental.

### D-019 - Templates and the secretary; company-wide personas
- **Decision (2026-09-04):** consistency rests on processes (what/when/who), guidelines (how to do and decide) and **templates** (what results look like). Templates are versioned records: company-wide (seeded from `templates/*.md`, changed via `template-change`, management + chairman jury) and project adaptations (`project-template-change`, the project's management jury) that inherit from the company version. A new **secretary** role owns them, is the guidelines expert, and sits on every project-process jury to check consistency while accepting justified deviations (it cannot reject on form). Roles can be `scope: company` (secretary, chairman, psychiatrist): one persona across all projects. Judgment calls get their own guidelines (`gate-verdicts`, `template-deviation`).
- **Why:** consistent behaviour, look and learning over time need an owner and an artefact-level standard, without freezing every case into a form.
- **Consequences:** `template.ts`, `templates.ts`, `templates/` folder, role scope, secretary juror, `docs/TEMPLATES.md`.

## 3  Resolved open questions (OQ-001 … OQ-011 + sprint-2 Q1 … Q8)

All human answers below are **implemented or architecturally reserved**; no blocker.

### OQ-001 — Provider & model (answered 2026-09-03)
- **Q:** Default model? LM Studio vs DeepSeek?
- **A:** Multi-provider via harness adapter (`llm-pi-ai`). Dev default = LM Studio `qwen3.5-35b-a3b` (and `qwen3-27b` variant) at `LMSTUDIO_BASE_URL=http://<lm-studio-host>:11242/v1`; prod toggle = `OPENROUTER_API_KEY` (`qwen/qwen-3-32b`, `claude-3.5-sonnet`) or `DEEPSEEK_API_KEY` (`deepseek-v4-flash`) via `apiKeyEnv`. `pricing.yaml:1` covers LM Studio + OpenRouter + Echo.
- **State:** ✅ Implemented (`harness-profile/cordis.patch.yml:10`), harness-deferred for live calls.

### OQ-002 — Persistence (answered 2026-09-03)
- **Q:** JSONL vs SQLite vs Postgres?
- **A:** **JSONL for now**, SQLite later (`SessionPersistence` seam at `companai/core/session.py:92`). Postgres+pgvector when multi-human.
- **State:** ✅ Implemented (JSONL + temp `sessions/` per test).

### OQ-003 — Process authorship (answered 2026-09-03)
- **Q:** Who may create/edit processes?
- **A:** Agents **may** create/edit, but only with role guard; human = sudo. Meta-gate `process:edit` at `companai/console/api.py:860` (`POST /processes/{id}/propose-edit` → diff artefact `git diff` unified diff, version must bump → `management` gate `jury:[business,management]` → `POST /apply-edit/{proposal}` writes new YAML + reloads registry). Process & gate carry `process_version` (`ProcessRun.process_version`, `Artefact.process_version`); everything undoable via `git checkout` / version bump.
- **State:** ✅ Implemented + tested (`test_process_mutation_meta_gate`).

### OQ-004 — Gate hardness (answered 2026-09-03)
- **Q:** Inline vs advisory vs hybrid?
- **A:** Term “human-in-the-loop” was misleading — **gates block until correct management level gives feedback** (not any human). `none` = auto-advance; `peer_review`/`budget_check` = advisory/review; `management`/`chairman` = inline block. `budget_check` = `inline` (auto-reject over budget), otherwise advisory; `management` = `hybrid` (critical inline). Human `chairman` sudo writes `auto_*` `DecisionRecord` for audit completeness.
- **State:** ✅ Implemented (`StageGate.type`, `Policy.evaluate()`, `DecisionChain.decide()` with `decided_by`).

### OQ-005 — Artefact rendering fidelity (answered 2026-09-03)
- **Q:** markdown/table/mermaid vs plot vs video?
- **A:** **All options.** Simple/small decision = cheap artefact (markdown card); important/higher-level decision = rich render (table+plot via `ArtefactRenderer.image_matplotlib` → `data:image/png;base64`, mermaid via `MermaidBlock`, html via `ArtefactRenderer.html`). Selection by gate importance (`stage.metadata.expected_artefacts`) not global. Video `frames→mp4` stub ready (`imageio-ffmpeg` hook).
- **State:** ✅ Implemented (`ArtefactRenderer` + `Markdown` + `MermaidBlock` in UI).

### OQ-006 — Meeting depth (answered 2026-09-03)
- **Q:** text WS vs Whisper vs 4-round debate?
- **A:** **Text WS + multi-agent debate, fast.** Deck (`Presenter.build_deck()` long) is prepared; **interactive debate is short** — jury answers trimmed to ≤320 chars, one point + hint at others. Deck is long artefact, debate is short one-point answers (system prompt enforces brevity). Whisper hook (`Transcriber.transcribe()` tries `whisper.load_model`) deferred. Debate worker subagents (`spawn_visual` plot + `deep-think` synthesis) run while fast answer returns.
- **State:** ✅ Implemented (`jury/ask` + `jury/deep-think`).

### OQ-007 — Jury composition (answered 2026-09-03)
- **Q:** Always all 4 vs per-process?
- **A:** **Static per process definition** — `gate.jury[]` is explicit per stage. Example: `management` gate `jury: [budget, scientific, engineering, business]`; other stages may have `jury:[budget]` or `jury:[]`. Process definitions can be mutated via meta-gate; visualization shows jury chips per gate in chain.
- **State:** ✅ Implemented (`StageGate.jury`, `_synthesize_votes` with budget veto).

### OQ-008 — Multitenancy & RBAC (answered 2026-09-03)
- **Q:** Single vs multi-human?
- **A:** Architecture **aligned** for multi-human (`workspace_id` reserved, `run.project_id`, `PersonaInstance.project_id`, `Artefact.participants[]`, `KnowledgeStore` filter `process_id`, `PersonaInstanceStore.interaction_partners()` peers; `ROLE_CAPS` capability-based `task:create|decision:approve|...` + 4 tiers). **Implementation single-user, no auth** for now.
- **State:** ✅ Architecture reserved, single-user implemented.

### OQ-009 — DSH bridge timing (answered 2026-09-03 — then skipped)
- **Q:** When harness-native?
- **A:** **Now** (original answer) — then **skipped for now** per 2026-09-03 human instruction. Bridge package (`packages/companai-bridge/src/index.ts`, `harness-profile/cordis.patch.yml`) stays scaffolded and mountable via `--patch`, but default run is `uvicorn companai.console.api:app` (no harness build needed).
- **State:** Scaffolded, not required. `corepack enable && pnpm install && pnpm run build` in `deepseek-harness` remains valid when wanted; profile follows `packages/bundle/` structure.

### OQ-010 — Evaluation & promotion gates (answered 2026-09-03)
- **Q:** LLM-as-judge auto-eval?
- **A:** Gates **rely on jury**, but jury may **ask questions back and forth** and spawn subagents. Jury Q&A loop has **no max rounds / token budget** — brevity is via system prompt (one point, hint at others). Jury may spawn `visual` (worker subagent builds plot/table while fast answer returns) and `deep-think` (in-depth resource synthesis) subagents to compile findings for the meeting agenda gap.
- **State:** ✅ Implemented (`jury/ask` + `jury/deep-think` + `ArtefactStore` worker visuals).

### OQ-011 — Payload lock (answered 2026-09-03)
- **Q:** HMAC vs SHA256?
- **A:** **Switch to Ed25519/HMAC when not slowing down** — `AuditLog.append()` supports `COMPANAI_SIGNING_KEY` (HMAC, `audit.py:56`), `DecisionLog.verify()` checks `hash` + `hmac`, `GET /api/decisions/verify` returns `ok`. Default SHA256 chain; env key enables Ed25519-strength HMAC (lazy `hmac.new`).
- **State:** ✅ Implemented (no slowdown).

### Sprint-2 Q1 — Persona hierarchy (answered 2026-09-03)
- **Q:** One persona per role×project or multiple? Seniority?
- **A:** **`role×project×characterId`** — multiple personas per role per project (e.g. two scientists per `qwen-eval`, senior+junior). Seniority `1..5` (1=junior, 5=staff/senior). Interaction especially at lower levels — juniors see senior peers via `interaction_partners()`.
- **State:** ✅ `companai/specialists/instance.py:80`.

### Sprint-2 Q2 — Artefact participants (answered 2026-09-03)
- **Q:** Who is stored with artefact? Re-instantiation?
- **A:** **`participants[]` = `ParticipantSnapshot[]` (`instance_id`, `role`, `project_id`, `character_id`, `persona_version`, `guideline_hash`, `model`)** — everyone involved (scientist, manager at gate, etc.). Full context to re-instantiate exact persona profile for future discussion.
- **State:** ✅ `companai/knowledge/artefacts.py:38`.

### Sprint-2 Q3 — Gate requirements (answered 2026-09-03)
- **Q:** Blocking vs advisory, multiple requirements, cross-process?
- **A:** **Multiple `requires[]` per gate (AND).** Each `GateRequirement {id, kind, description, blocking, abort_on_match, process_id, stage_id, artefact_kind, query, min_hits, cross_project}`. Blocking: gate stays closed until satisfied; advisory: flagged. `abort_on_match` (e.g. web search finds existing IP → `FAILED`). Cross-process edges rare; most processes are isolated sequential pipelines. Example: `prior-evidence-spec` blocking (`process_id: research-to-product`) + `prior-knowledge-search` advisory (`kind: knowledge`) in `qwen-eval-followup.yaml:25`.
- **State:** ✅ `companai/process/models.py:33`, `companai/process/engine.py:280`.

### Sprint-2 Q4 — Jury worker subagents (answered 2026-09-03)
- **Q:** How jury spawns workers?
- **A:** Jury may spawn **visual workers** (`spawn_visual: true` → worker subagent builds `image/table/mermaid` artefact while fast answer returns) and **deep-think workers** (`jury/deep-think` → background `KnowledgeStore.search` + synthesis artefact). Keeps debate interactive (seconds).
- **State:** ✅ `companai/console/api.py:720`.

### Sprint-2 Q5 — Harness-native UI (answered 2026-09-03)
- **Q:** Harness-native extension?
- **A:** **React chain console** (`frontend/src/App.tsx`) scaffolded at `GET /ui/` (`StaticFiles(html=True)`). `ProcessChain` stepper (dots: `done/active/waiting/rejected/blocked/completed`) + `GateInspector` (card+requires+artefacts+budget+jury+decision+replay). Designed for `packages/client/ui-companai` embed beside Trajectory — scaffold only, skipped.

### Sprint-2 Q6 — Version control (answered 2026-09-03)
- **Q:** Git undo + version pinning?
- **A:** Processes & gates carry `process_version` (`Process.version` at `companai/process/models.py:245`, `ProcessRun.process_version`, `Artefact.process_version`, `Proposal.payload.process_version`). Mutation meta-gate writes **diff artefact** (`git diff` unified diff) and bumps `version`; apply writes new YAML to `processes/<id>.yaml` + reloads registry; undo via `git checkout` / re-apply prior version.

### Sprint-2 Q7 — Budget granularity (answered 2026-09-03)
- **Q:** Per-stage/per-artefact? Cheaper jury?
- **A:** **No cheaper jury** — block and go to meeting or abort, but resumable on refill (`steer` with budget increase → `RUNNING`). Budget is `per-stage` aggregated (`run.stage_cost_usd`) + `per-artefact` (`Artefact.cost_usd`), rendered as stage bars + total in UI (`frontend/src/App.tsx:540`).

### Sprint-2 Q8 — Second linked process (answered 2026-09-03)
- **Q:** Which two linked processes to encode?
- **A:** **`research-discovery → prototype-validation`** dag — `processes/qwen-eval-followup.yaml:1` (`project_id: qwen-eval`, `depends_on: [research-to-product]`) with `prior-review` blocking gate. Verified via `tests/test_sprint2.py:40`.

---

## 4  Assumptions (still valid)

- **A1:** Offline-first (Echo) — real LLM opt-in via `LMSTUDIO_BASE_URL` / `DEEPSEEK_API_KEY`.
- **A2:** Stage `metadata` mandatory, not optional.
- **A3:** Budget is list-price estimate (`pricing.yaml`), not invoice.
- **A4:** One `Run` per invocation; scheduler comes after `Run` seam stabilizes.
- **A5:** Guidelines are `markdown` under `guidelines/`, git-tracked, versioned.

---

## 5  Change log

| When | Who | What |
|------|-----|------|
| 2026-09-02 18:30 | Muse Spark | Initial D-001…D-012 + OQ-001…OQ-011 (open) |
| 2026-09-02 22:30 | Muse Spark | Implemented T0…T7 + `processes/example_research_to_product.yaml` + `pricing.yaml` + `pytest 9 passed` |
| 2026-09-03 10:00 | Muse Spark | Sprint-2: persona instances (`instance.py`), artefact participants, `GateRequirement`, budget rollup, jury `ask/deep-think/visual`, React `/ui/` (chain+inspector), harness `companai-bridge` + `harness-profile` |
| 2026-09-03 10:30 | Muse Spark | Linked process `qwen-eval-followup.yaml` + `tests/test_sprint2.py` (`pytest 15 passed`) |
| 2026-09-03 12:00 | Muse Spark | Docs pass: `frontend/dist` → `/ui/`, `proc-gate` → `process gate`, `human-in-the-loop` → “management gives feedback” per OQ-004 |
| 2026-09-03 14:00 | Human + AI | Resolved OQ-001…011 + Q1…Q8 (see §3); decided: OQ-002 JSONL, OQ-009 skip-harness-for-now |
| 2026-09-03 15:00 | Muse Spark | **Docs complete** — SPEC + PROCESSES + SPECIALISTS + README updated, harness defer noted |
| 2026-09-03 17:30 | Claude | D-014 collaboration: topology + messaging + two-role change gate + step workers (`collaboration.ts`, tests 23 passed) |
| 2026-09-03 22:30 | Claude | D-015 company processes (project-start, reflection, memory-review, topology-change, process-change), memory model, chairman + psychiatrist roles |
| 2026-09-03 23:30 | Claude | D-016 guidelines system, project folders + write gate, project-start v2 |
| 2026-09-04 00:30 | Claude | D-017 autonomy by default, human-question triage process, intervene-only controls |
| 2026-09-04 01:00 | Claude | D-018 gate verdicts approve/block/reject with automatic rework |
| 2026-09-04 02:00 | Claude | D-019 templates, secretary role, company-wide personas, judgment guidelines |
| 2026-09-19 23:50 | Claude | D-020 gate loop review (ADR 0038): jury by majority of non-author jurors, `maxReworks` 3 then a person, juror sees the previous round, rework sees every vote's fix, `human-question` has no jury, housekeeping lanes, scoped guidelines, self-contained inbox entries and artefact headers |
