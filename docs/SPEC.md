# CompanAI — Feature Specification (Master)

> **2026-09-03:** implementation moved to the TypeScript harness plugin (see `ARCHITECTURE.md`, decision D-013). This document remains the requirement spec and Q&A record; file/endpoint references below describe the retired Python prototype in `legacy/`.

> **Full picture** of what CompanAI is and what it will become. Every requirement from the original vision plus every human answer (OQ-001…011, Q1…Q8) is traceable to a section here. `DECISIONS.md` is the why; this is the what + how.

- **Status:** requirements below are implemented by the harness plugin (`packages/runtime`, see `ARCHITECTURE.md`); the Python module/endpoint names in this file are historical.
- **Run:** `pnpm dsh` → harness web app, console at `/companai/`.
- **Process authoring:** `processes/*.yaml` (see `PROCESSES.md`).

---

## 1  Vision

CompanAI is a **process-native company OS**. Instead of slow humans coordinating work, **LLMs are triggered by a process management framework** that encodes how the company actually works. The framework provides:

- A **process management** layer (typed YAML DSL with rich stage metadata for management).
- **Separation of concerns** — modules are tightly coupled locally (steps in a stage share sandbox), loosely coupled globally (stages only exchange artefacts + abstract via gates).
- A **decision chain** aligned and integrated into the process layer — hierarchical, juried, audited.

It must be **scalable** (LLM-triggered, parallel workers), **auditable** (every context+prompt logged, replayable, hash-chained), and it **is the context/knowledge system** — essential findings enter only via processes as versioned, participant-snapshotted artefacts; vector search is secondary.

**Inspiration:** DeepSeek Harness (`everything-is-a-plugin`, `ctx.*` services, `SessionEvent` hash chain, `system-prompt` waterfall) — mirrored in Python (`companai/core/context.py`) and bridged to TS (`packages/companai-bridge/`) when harness is present.

---

## 2  Principles (non-negotiable)

1. **Process insertion only** — findings/artefacts rejected unless they carry `process_id+stage_id+participants` lineage (`KnowledgeStore.put(require_process_context=True)`). Reproducibility from `SessionEvent` transcript alone.
2. **Management cards are law** — every stage explains itself (`description, purpose, comments, key_questions, expected_artefacts, checklist, budget_hint, risks, links`) and is rendered verbatim at the gate (`Stage.render_management_card()`).
3. **Tight local, loose global** — steps in a stage may share files; stages only exchange `DecisionRecord + Artefact` + hierarchical `abstract` (next level sees summary, not raw logs).
4. **Gates block, abstractions climb** — management at the correct level must give feedback; abstracts get more abstract at each higher level (`_render_abstract()` or `ctx.waterfall('companai/summarize')`).
5. **Budget bites twice, then blocks** — pessimistic pre-flight before a worker batch + per-call reserve/reconcile; `BLOCKED_BUDGET` is resumable via `steer` with budget increase (no cheaper jury).
6. **Human is sudo, not oracle** — `X-Role: chairman` bypasses but still writes an audited `DecisionRecord`; interrupt/steer/meeting work at any point, all with `HUMAN_INTERVENTION` SessionEvents.
7. **Presentation can be long, debate short** — decks artefacts may be text/image/video/html; interactive jury answers are ≤320 chars, one point + hint at others (system prompt enforced).

---

## 3  Process management framework (T1)

### 3.1  DSL

File: `processes/*.yaml` → `Process` (`ProcessRegistry.load_yaml` validates via Pydantic, fails loud).

```
Process { id, version, display_name, mission, owners[], tags[], description, global_context, project_id, depends_on[], stages[] }
  Stage { id, display_name, owner: role, metadata: StageMetadata, gate: StageGate, steps[], entry/exit_criteria }
    StageMetadata { description*, purpose, comments (markdown), key_questions[], expected_artefacts[], inputs/outputs, risks[], links[], checklist[], budget_hint, owner_notes, abstract_for_next_level }
    StageGate { type, reviewers: (role|role:project:character)[], sla_seconds, escalation, jury: (role|instance)[], require_artefact, confidence_threshold, requires: GateRequirement[] }
    Step { id, name, description, uses: "tool:paper_search"|"subagent:benchmark", agent_role, allowed_tools[] }
    GateRequirement { id, kind: artefact|knowledge|web_search|checklist|manual, description, blocking, abort_on_match, process_id, stage_id, artefact_kind, query, min_hits, cross_project }
  ProcessRun { id, process_id, process_version, session_id, state, current_stage_id, completed_stages[], waiting_decision_id, artefact_ids[], participant_instance_ids[], stage_cost_usd{}, artefact_cost_usd{}, run_context={}, initiator: instance_id|human, project_id }
```

`version` bump is mandatory on breaking gate change (meta-gate enforces).

### 3.2  Engine (`companai/process/engine.py`)

- `create_and_start(process_id, initiator?, project_id?, run_context?)` → `ProcessRun` (`project_id` resolved `explicit > process.project_id > run_context.project_id`) + `PROCESS_CREATED` + `SYSTEM_PROMPT` overview. If `process` had pending `git diff`, a diff artefact is published as first artefact (Q6).
- `execute_current_stage_steps(run_id, dry_run?)` → budget `preflight` (may `BLOCKED_BUDGET`) → dispatch `Step.uses` via `register_step_executor(prefix→fn)` or stub `ArtefactStore.publish(..., created_by: instance_id, process_version, participants: _snapshot_participants(run))`. Cost per artefact `$0.0001` stub → `run.stage_cost_usd` + `run.artefact_cost_usd`.
- `propose_gate(run_id, confidence?)` → artefact check + `_evaluate_gate_requires()` (blocking vs advisory; `abort_on_match` → `FAILED`) → build `proposal.payload {management_card, process_overview, artefact_ids, stage_metadata, gate, participants, stage_cost_usd}` → `DecisionChain.propose()`. If `gate.type == none`, auto-advance.
- `resolve_gate(run_id, decision_id, approved, reason, amended_payload?)` → `DECISION_APPROVED|REJECTED` + `_render_abstract()` + `_advance()` or `FAILED`.
- `steer/interrupt/resume` — `HUMAN_INTERVENTION` + unblock logic.

### 3.3  Cross-process DAG (Q3, Q8)

Most processes are **isolated sequential pipelines**. Cross edges are explicit and rare:

- `Process.depends_on: ["research-to-product"]`
- `GateRequirement {process_id, stage_id, artefact_kind, cross_project}` — e.g. `prior-evidence-spec: blocking=true, kind=artefact, process_id=research-to-product, stage_id=validation, artefact_kind=markdown`

Example dag: `research-to-product` (ideation→…→publication, `project_id: qwen-eval` optional) → `qwen-eval-followup` (`processes/qwen-eval-followup.yaml:1`, `project_id: qwen-eval`, `depends_on: ["research-to-product"]`, `prior-review` stage with blocking artefact + advisory `knowledge: "qwen benchmark"`).

---

## 4  Decision chain (T2)

`Proposal {id, session_id, process_id, stage_id, gate_type, payload, confidence, risk, proposer, prompt_hash, sla_seconds, escalation}` → `ApprovalQueue (enqueue/scan_expired/apply_timeout_policy)` → `DecisionRecord {id, proposal_id, outcome, decided_by, reason, approved_payload, delta[], prev_hash, hash}` → `DecisionLog (hash-chained JSONL)`.

- `Policy.evaluate()` routes `low+high confidence → auto_approve`, `critical → chairman`, `confidence<threshold → needs_review`, `management|chairman → needs_review` else review. All `management|chairman` gates are **process-management blocks** (OQ-004), not generic HITL.
- `author≠reviewer` as DB invariant (`decided_by == proposer → ValueError`, like SynthOrg), except single-reviewer peer self-review only warns (debug log).
- `delta` via JSON-path diff (`add/remove/replace`) on `amend`.
- `SLA` (`gate.sla_seconds`, `escalation: escalate|auto_approve|auto_reject`) scanned by `tick()`; `escalate` doubles SLA and re-pending.
- `run_jury(proposal_id, roles?)` fan-out `SpecialistRegistry.get(role).advise()` (sync loop today, `asyncio.gather` when harness subagents) + `_synthesize_votes()` (majority; budget veto downgrades `approve→needs_discussion`; stored as `payload._jury`); interactive follows via `jury/ask` (≤320 chars) + `jury/deep-think` (resource synthesis) + `spawn_visual` (plot/table artefact while answer returns instantly).
- Audit: `AuditLog`/`DecisionLog` `SHA256(prev_hash)` chain; `COMPANAI_SIGNING_KEY` adds HMAC (Ed25519-strength); `GET /api/decisions/verify` + `GET /api/sessions/{id}/verify` return `ok`.

---

## 5  Specialists & persona instances (T3 — Q1, Q2)

### 5.1  Roles (shared)

`budget` (Clara), `scientific` (Aris), `engineering` (Mira), `business` (Victor), `management` (Council) at `specialists_configs/<role>.md` + `companai/specialists/<role>.py`. Each:

- `system_prompt_section {name: specialist:role, order:10, text: persona_md + guidelines/*.md + role guidance}`
- `tool_allowlist` (`budget: budget/telemetry`, `scientific: paper_search/arxiv`, `engineering: sandbox/test_runner`, `business: market_search/pricing`, `management: decision_review/synthesis`)
- `advise(proposal, context?) → {vote: approve|reject|needs_discussion|abstain, rationale, ...}`
- `register(ctx)` + `refresh_guidelines(dir)` (meeting deltas push).

### 5.2  Instances (per-project, per-character — Q1)

`companai/specialists/instance.py:1`:

- `Project {id, display_name, process_ids[], seniority{role:{character:level}}}` — cohort.
- `PersonaInstance {id = role:project:characterId, role, project_id, character_id, display_name, persona_text, persona_version = hash(prompt+guidelines+model), guideline_hash, seniority 1..5, instance_memory_count, active_run_id, model}`.
- `SharedMemoryPool {role, insights[]}` — promotion via `promote(source_instance_id, title, content, promoted_by)` (management-gated).
- `PersonaInstanceStore {projects, _instances, _shared, _instance_mem_index, specialist_registry, knowledge_store, ctx}` — `create_instance` (unique per `role×project×character`), `remember_instance` (instance-private `KnowledgeStore.put` with tags `instance:`, `project:`, `role:`), `recall(query, top_k, include_project/shared)` (cosine `_hash_embedding` 384d until `chromadb`), `promote_to_shared`, `interaction_partners(project)` (all peers for now, seniority reserved), `snapshot_for_artefact(instance_ids)`.

Gate `reviewers[]`/`jury[]` accept `role:project:character` (persona) or bare `role` (pool).

---

## 6  Artefacts & knowledge (T4 — Q1, Q2, Q5)

- `Artefact {id, process_id, stage_id, step_id, session_id, run_id, kind: text|markdown|html|image|table|mermaid|json|video, title, content, content_hash, created_by: instance_id, process_version, participants: ParticipantSnapshot[], lineage[], cost_usd, file_path, created_at}`.
- `ArtefactStore.publish(...)` is the canonical path (`artefacts/<process>/<stage>/<id>.<ext>`), emits `companai/artefact:published` + `SessionEvent ARTEFACT_PUBLISHED {hash, participants, cost_usd}`. `participants` = snapshots of **everyone who contributed** (`_snapshot_participants(run)` → initiator + `participant_instance_ids`). Cost filled by `BudgetGovernor` or stub. `render_gate_pack(session?)` builds human-readable bundle; `verify_lineage()` checks ancestors.
- `ArtefactRenderer` — `markdown, table_markdown, mermaid, html, json_blob, image_matplotlib(data:image/png;base64 fallback)`, `evidence_pack(stage, artefacts)`.
- `KnowledgeStore` — `put(title, content, kind, process_id, stage_id, session_id, created_by: instance_id, tags[], require_process_context)` enforces `process_id+stage_id` unless `system`. `_hash_embedding` deterministic fallback (384d unit). `search(query, top_k, kind?, process_id?, tags?)` cosine + metadata filter; `to_context_injection()` formats hits for `system-prompt/assemble` waterfall. Artefact discovery **primary** = explicit process links (`requires`), vector search **secondary** (e.g. gate `knowledge: "qwen benchmark"` advisory).

---

## 7  Budget (T5 — Q7)

`PricingTable.load("pricing.yaml")` per-model `input/output per 1k + mem/compute`. `BudgetGovernor`:

- `cost_for(model, inp, out)` USD.
- `estimate_input_tokens(text)` via `tiktoken` or `len/4`.
- `preflight(stage,run,model?)` pessimistic `N*cost(inp_est+headroom, max_out) + N*mem_overhead`; `BudgetExceeded → ProcessRun.state = BLOCKED_BUDGET`, resumable via `steer` (increase budget). No cheaper jury — block + `meeting` or `abort`.
- `reserve_for_call`/`reconcile` per LLM call (logs `BUDGET_RECORD`).
- **Attribution**: `run.stage_cost_usd[stage_id]` + `run.artefact_cost_usd[artefact_id]` populated per artefact; `BudgetTelemetry` (`psutil`/`resource`) emits `companai/telemetry:*`; `/metrics` Prometheus.

---

## 8  Meeting & intervention (T6 — Q4, Q6, D-009/D-010)

- `Meeting {id, agenda_md, participants: instance_id[], scheduled_at, linked_session/process/stage, status, deck_markdown, transcript_segments[], transcript, guideline_deltas[], artefact_ids[]}`.
- `MeetingScheduler.schedule()` validates persona instances, emits `companai/meeting:scheduled`, calls `prepare_deck()` inline; `MeetingStore` in-memory.
- `Presenter.build_deck()` — 8-template auto-select by agenda keywords (`status_review|design_review|sprint_planning|brainstorming|decision|retrospective|research|market`), injects per-participant briefs + `replay_prompt()[:2000]` linked context + `stage.metadata.key_questions` checklist + `mermaid` sample; `build_html()` wraps.
- `Transcriber.transcribe()` — tries `whisper.load_model('base')` else joins `transcript_segments` / agenda stub.
- `GuidelineProcessor.process(transcript, meeting, auto_write?)` — regex `GUIDELINE|ADAPTATION|ACTION|IDEA: (.+)` → `delta {id, title, kind, content, targets: participants+keyword→role, source_meeting_id}`; fallback `should/must/decided` heuristic; `_write_deltas(meeting, deltas)` to `guidelines/_deltas/<mid>/<id>_<kind>.md`; `push_to_actors(deltas, specialist_registry)` → `refresh_guidelines()`.
- Intervention:
  - `steer(run_id, instruction, actor)` — append `HUMAN_INTERVENTION`, `run_context.steers[]`, unblock `FAILED|BLOCKED_BUDGET|INTERRUPTED`.
  - `interrupt(run_id)` → `INTERRUPTED` (`companai/process:interrupted`).
  - `resume(run_id)` → `RUNNING`.
  - `meeting` — full deck+live+transcribe pipeline above.
- All emit `companai/*` Context events (`session/event`, `decision:resolved`, `guideline:updated`, etc.) and `SessionEvent`s for audit.

---

## 9  Console & UI

FastAPI `companai/console/api.py:1` — `X-Role` 4-tier `chairman|manager|specialist|viewer` (`ROLE_CAPS`), lazy `get_app_state()`.

| Group | Endpoints |
|-------|-----------|
| State | `GET /`, `/api/state`, `/metrics`, `GET /api/metrics` |
| Process | `GET /processes`, `GET /processes/{id}`, `POST /processes/load`, `GET /processes/{id}/overview`, `GET /stages/{sid}/card`, `POST /processes/{id}/runs`, `GET /runs`, `GET /runs/{id}`, `POST /runs/{id}/steps/execute`, `POST /runs/{id}/gate/propose`, `POST /runs/{id}/steer|interrupt|resume`, `GET /runs/{id}/gate/requires`, `GET /runs/{id}/budget`, `GET /runs/{id}/artefacts/costed` |
| Approvals/decision | `GET /approvals/pending`, `GET /approvals/{id}`, `POST /approvals/{id}/{approve|reject|amend}`, `POST /approvals/{id}/jury`, `POST /approvals/{id}/jury/ask`, `POST /approvals/{id}/jury/deep-think`, `POST /approvals/tick`, `GET /decisions`, `GET /decisions/metrics`, `GET /decisions/verify` |
| Artefacts/knowledge | `GET /artefacts`, `GET /artefacts/{id}`, `POST /runs/{id}/artefacts`, `GET /artefacts/pack/{process}/{stage}`, `POST /knowledge`, `GET /knowledge/search`, `GET /knowledge` |
| Budget | `GET /budget`, `GET /budget/report`, `POST /budget/set` |
| Meeting | `POST /meetings`, `GET /meetings`, `GET /meetings/{id}`, `GET /meetings/{id}/deck`, `POST /meetings/{id}/live|transcript|close` |
| Session | `GET /sessions/{id}`, `GET /sessions/{id}/replay`, `GET /sessions/{id}/verify`, `GET /sessions` |
| Specialists/personas | `GET /specialists`, `GET /specialists/{role}`, `POST /specialists/{role}/refresh`, `GET /projects`, `POST /projects`, `GET /personas`, `POST /personas`, `GET /personas/{id}`, `GET /personas/{id}/memory?query=`, `POST /personas/{id}/memory`, `POST /personas/{id}/promote`, `GET /personas/{id}/peers` |
| Mutation | `POST /processes/{id}/propose-edit`, `POST /processes/{id}/apply-edit/{proposal}` |
| Live | `WS /ws/{session_id}` (hello, approvals, session/event, transcript, ping/pong) |

**React chain console** at `GET /ui/` (`frontend/src/App.tsx`) — built `frontend/dist/` (Vite, React 18 + `react-markdown` + `mermaid` 607 kB), mounted via `StaticFiles(html=True)` at `console/api.py:190`:

- `ProcessChain` — horizontal stepper, dots `done/active/waiting/failed/blocked/completed`, connectors, stage cards (owner, gate, reviewers/jury chips, `requires` count). Chain toolbar: `Execute • Propose • Steer • Interrupt • Resume • Replay • Verify`. Project-aware filter.
- `GateInspector` — proposal selector + management card (Markdown+mermaid) + requires (blocking vs advisory + Evaluate now) + artefact pack (tabs, markdown/image rendered, participants `characterId vPersona gGuideline`, cost `$`) + jury (chips, synthesis, `Ask` one-point + `Deep-think` + `Visual worker`) + decision (approve/reject/amend + delta JSON + hash) + discussion (snapshots, transcript slice, version pin, replay link).
- `BudgetView` — per-stage bars + total vs cap; `MeetingsView` — schedule + deck chars + status.
- Designed for harness client embed (`packages/client/ui-companai` beside Trajectory).

---

## 10  Harness integration (skipped for now)

All harness wiring is **architecturally ready but not required** to run (`uvicorn companai.console.api:app` is default).

- Profile: `harness-profile/package.json:3` (`dsh-base`+`dsh-web-app`) + `harness-profile/cordis.patch.yml:1` (`llm-pi-ai` with `lmstudio@<lm-studio-host>:11242/v1` + `openrouter`, `agent-default-model: lmstudio/qwen3.5-35b-a3b`).
- Bridge: `packages/companai-bridge/src/index.ts:1` (`CompanaiService` `ctx.provide('companai', ...)`, 6 `defineTool` wrappers: `list_processes, create_run, execute_stage, propose_gate, jury_ask, gate_inspect`, config `apiBase=COMPANAI_API_BASE`).
- Patch refs `name: '/abs/.../src/index.ts'` mount over `dsh-base` via profile layer (`dsh.profile.bundles` → `cordis.patch.yml` → `--patch`), last write wins per row (`packages/bundle/README.md`). Build: `cd ../deepseek-harness && corepack enable && pnpm install && pnpm run build` → `apps/cli/lib/bin.js`; run: `DSH_HOME=/tmp/companai-dsh-home node apps/cli/lib/bin.js --profile companai --patch .../cordis.patch.yml "task"` (or `--dump-config` to verify). See `README.md:77`.

When harness is used, Python `Context` maps to Cordis `Context`, `SessionStore` verifies against `packages/core/session` log, `BudgetGovernor` wraps `packages/core/llm` events `agent/request`/`agent/request-error`, and `ToolRuntime` (`ctx.tools`) enforces `tool_allowlist` at `pre-execute`.

---

## 11  Composition root (`companai/app.py:60`)

`AppState: ctx -> metrics, telemetry, sessions, processRegistry, artefactStore, budgetGovernor, knowledgeStore, approvalQueue, decisionLog, decisionChain (Policy), specialistRegistry (5 roles) -> personaInstanceStore (projects+instances+shared pools), processEngine [bind decisionChain], meetingScheduler`. Bootstrap loads `processes/*.yaml` + guideline refresh. `reset_app_state(**kwargs)` for tests.

---

## 12  Failure & policy (observed `companai/process/engine.py:280`, `companai/decision/chain.py:260`)

| Layer | Failure | Policy | Observable |
|-------|---------|--------|------------|
| Step | exception | log `session/error`, continue stage | `session.replay_prompt`, `/ws/{sid}` |
| Gate artefact | gate violation | `ProcessError` before proposal | `GET /approvals/pending` absent |
| Gate requires | blocking miss | `ProcessError` with missing `requires[]` ids | `GET /runs/{id}/gate/requires` |
| Gate requires | `abort_on_match` | `FAILED` + `DecisionRecord (abort)` | `ProcessRun.state=FAILED`, `DecisionLog` |
| Budget over | `BudgetExceeded` | `BLOCKED_BUDGET`, steerable via `steer` | `GET /api/budget/report`, stage bars |
| Self-approve | author≠reviewer | `ValueError` at `decide()` | audit log unchanged |
| SLA expired | timeout | `tick()` → `escalation` (auto*/escalate) | `/api/decisions` `auto_*` |
| Meeting deck fail | exception | warn, leave `SCHEDULED`, retry `prepare` | `POST /meetings/{id}/prepare` |
| Hash break | tamper | `verify_*` → `ok:false` | `GET .../verify` |
| Process mutation | version not bumped | `HTTP 400` | `POST /propose-edit` |

---

## 13  Data flow — one stage (the golden path)

```
P0 human POST /projects  → project qwen-eval
P1 human POST /personas →  dr-aris (senior 3) + dr-chen (junior 1) + mira/jun for qwen-eval
P2 human POST /processes/research-to-product/runs {initiator: scientific:qwen-eval:dr-aris, run_context: {project_id: qwen-eval}}
   → PROCESS_CREATED + SYSTEM_PROMPT overview
P3 POST /runs/{id}/steps/execute        → preflight → Step executors / stubs → ArtefactStore.publish(participants+, process_version, cost_usd) → run.stage_cost_usd
P4 POST /runs/{id}/gate/propose {confidence}
   → artefact check + requires AND + payload {management_card, artefacts, participants, stage_cost} → DecisionChain.propose (Policy) → queue WAITING_GATE, WS push
P5 POST /approvals/{id}/jury {roles: [budget,scientific,engineering,business]}
   → PersonaInstance.advise() fan-out → payload._jury {votes, synthesis (budget veto)}
   → GET /personas/{id}/memory?query=… for grounding; jury/ask (≤320 chars), jury/deep-think, spawn_visual (plot/table) interleaved
P6 POST /approvals/{id}/approve {decided_by: chairman, reason}
   → delta, DecisionRecord (hash-chained, hmac optional) → engine.resolve_gate → abstract → advance next stage (RUNNING)
   → SessionEvent DECISION_APPROVED|PROCESS_ADVANCED
P7 anytime: POST /meetings {agenda_md, participants: [instance_id…]}, deck inline, WS live chat, POST /meetings/{id}/close → guideline_deltas → refresh_all_guidelines
P8 POST /processes/{id}/propose-edit (YAML bump → diff artefact) → management meta-gate → apply-edit → processes/<id>.yaml rewritten + registry reload
```

---

## 14  Testing & verification

- `tests/test_units.py` — context pubsub, session hash/tamper, YAML metadata, knowledge insert guard, renderer, budget preflight, meeting template detection.
- `tests/test_e2e_research_to_product.py` — 5-gate walk (ideation→validation→prototyping→exploitation→publication), meeting, steer, author≠reviewer, SLA tick, Echo pricing.
- `tests/test_sprint2.py` — persona hierarchy (2 scientists same project, seniority, peers, instance+project+shared recall, promotion), artefact participants+version, gate requires blocking (prior artefact), budget per-stage/artefact, jury interactive (ask+deep-think+visual), mutation meta-gate (propose→jury→approve→apply→version bump).
- `pytest: 15 passed` (`echo $? 0`), no API key needed. Smoke `TestClient` in `app.py` + `scripts/demo.py` + `scripts/e2e_curl.sh`.

---

## 15  Glossary

- **Process / Stage / Step** — YAML-defined procedure; steps tightly coupled locally. **Gate** = exit condition with `reviewers + jury + requires + SLA`.
- **Proposal / DecisionRecord / ApprovalQueue / DecisionLog / Jury** — gate lifecycle (`companai/decision/*`), hash-chained audit, `author≠reviewer`.
- **Specialist / Persona instance / Project / Shared pool** — role (prompt+tools) vs instance (`role:project:character`, private+project+shared memory, seniority).
- **Artefact / Knowledge / Participants / Lineage** — human-readable slices (markdown/table/mermaid/html/image) with `ParticipantSnapshot[]` + `process_version` + `lineage[]`.
- **Budget** — `PricingTable` + `BudgetGovernor` + `BudgetTelemetry`; `preflight`, `reserve/reconcile`, `stage_cost_usd/artefact_cost_usd`.
- **Meeting** — `MeetingScheduler` + `Presenter` (8 templates) + `Transcriber` + `GuidelineProcessor`; WS live.
- **Harness** — DeepSeek Harness (`deepseek-harness`, `dsh`, Cordis `Context`, `Session`, `Tool`, `LLM`, `Agent`, `SystemPrompt`, `llm-pi-ai`). Profile `companai` + bridge `packages/companai-bridge/` scaffolded, skipped per human instruction.
