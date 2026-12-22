# CompanAI — process-native AI company OS (DeepSeek Harness plugin)

CompanAI maps real company processes into stage-gated agent workflows. Specialist agents do the work inside a
stage, gates block until the right level of management decides, every action lands in a hash-chained audit log,
and humans steer at any point — including live, conversational meetings with the agents involved.

It is built **as a plugin bundle for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)**
(`dsh`, Cordis). Harness owns agents, sessions, tools, model routing and the web app; CompanAI adds the
company OS on top: process engine, decision chain, specialists with layered memory, budget governor, meetings,
console UI and a set of model-facing tools so the harness chat agent can drive processes by conversation.

```
 harness web UI ──chat──▶ root agent ──companai_* tools──┐
 /companai/ console ──RPC+SSE──▶ CompanaiApi ─────────────┼──▶ ProcessEngine ─▶ StageRun ─▶ specialist Agents (harness sessions)
                                                          ├──▶ DecisionChain ─▶ jury Agents · human decisions · SLA
                                                          ├──▶ MeetingEngine ─▶ persistent participant Agents · facilitator
                                                          └──▶ Companai core: SQLite store · audit chain · budget ledger · artefacts · embeddings
```

## Layout

| Path | What |
|---|---|
| `packages/domain` | Pure domain model: process DSL (zod), runs, proposals/decisions, artefacts, personas, meetings, budget, audit hashing, lexical embeddings. No I/O. |
| `packages/store` | `node:sqlite` store (WAL): every record, hash-chained audit + decision logs, vector knowledge, budget ledger. |
| `packages/runtime` | The harness plugin: `Companai` service, `AgentRunner`, `ProcessEngine`, `DecisionChain`, `MeetingEngine`, model tools, HTTP API. |
| `packages/bundle` | Installable `dsh` bundle (`dsh plugin add …`). |
| `ui/` | React console (Vite) served by the harness web server at `/companai/`. |
| `processes/` | Process definitions (YAML). `research-to-product.yaml` is the canonical example, `template.yaml` the starting point; `leit/` holds Leitprojekt work such as the library survey. |
| `specialists_configs/` | Role personas (markdown + front matter: tools, optional model route). |
| `guidelines/` | Company doctrine injected into every specialist prompt; meeting deltas append to `meeting_deltas.md`. |
| `pricing.yaml` | List prices per model for the budget governor. |
| `docs/` | `ARCHITECTURE.md` (how), `PROCESSES.md` (authoring), `SPECIALISTS.md`, `MEETINGS.md`, `LEITPROJEKTE.md` (umbrella work, booking, the catalogue), `DECISIONS.md` (why), `SPEC.md` (original requirement spec + Q&A). |
| `legacy/` | The previous Python prototype and scaffolds, kept for reference only. |

## Run (development)

Prerequisites: Node ≥ 24, pnpm 11 (corepack), a built checkout of DeepSeek Harness next to this repo
(`../deepseek-harness`, `pnpm install && pnpm run build` there once).

```bash
git clone https://github.com/Znerual/CompanAI.git && cd CompanAI
pnpm install                 # symlinks the harness (no side effects beyond node_modules)
pnpm build:ui                # build the console once (rebuild after UI changes)
cp .env.example .env         # set LM_STUDIO_API_KEY / OPENROUTER_API_KEY / MISTRAL_API_KEY
pnpm dsh                     # = pnpm dsh in ../deepseek-harness with companai.dev.patch.yml, DSH_HOME=./dsh_home
# or: make setup && make start   # one-command setup (harness + deps + ui) + start
```

The harness web app listens on http://127.0.0.1:3080 (the launch URL with `?token=` is printed; `make start OPEN=1` opens it).
The CompanAI console is at **/companai/** (same cookie auth). The runtime is loaded from source (`tsx`), so edit
and restart — no build step. `pnpm dsh --dump-config` prints the composed plugin tree.

Model routing lives in **Settings** in the console (`/companai/#/settings`): Endpoints (a base URL, a credential and the
models served there), Tiers (small · medium · large, each an ordered list of Candidates), and the rest of the plugin's
configuration. A saved field wins over the `COMPANAI_*` env expression that supplied it, including across restarts, and
Reset returns it; the paths are shown but not writable. Keys are written to the harness credential store, never stored by
CompanAI — an exported environment variable shadows a key typed there, and the window says so.

Defaults from `companai.dev.patch.yml`: small and medium run on LM Studio (`qwen3.8-27b@q4_k_s`) and degrade to Mistral
Medium; large runs on Mistral (`COMPANAI_LARGE_PROVIDER/MODEL`); embeddings run in this process.
A turn that fails before producing anything (auth, connectivity, an evicted model) counts against its Endpoint — two
qualifying failures mark it Down, a missing credential marks it at once — and restarts on the Tier's next Candidate,
at most twice per turn, recorded as `endpoint/failover`. A paid Candidate is taken only while the run's remaining cap
covers it; otherwise the switch is declined (`endpoint/failover-declined`) rather than spent silently. A Down Endpoint
is probed with `GET {baseURL}/models` every 30 s and comes back on the first success.

```bash
make test                    # typecheck + all specs; the runtime specs use scripted agents, no model is called
pnpm build                   # tsc + tsdown → packages/*/lib (for the installable bundle)
```

### Tests

The type check and most runtime specs need the built DeepSeek Harness checkout: its packages are not on npm and are
symlinked into `node_modules` by `scripts/link-harness.mjs`. Without it those spec files fail to load with
`Cannot find package '@deepseek-ai/…'`. The domain and store specs run without it:

```bash
pnpm vitest run packages/domain packages/store
```

The checkout is expected at `../deepseek-harness`. For another place:

```bash
make test HARNESS=/path/to/deepseek-harness                                  # through make
COMPANAI_HARNESS_DIR=/path/to/deepseek-harness node scripts/link-harness.mjs  # or link once, then pnpm test
```

Run the link script itself after adding the harness to an existing install: `pnpm install` reports "Already up to
date" and does not link.

## Two ways to run

| | `make start` (development) | `make start-installed` (installed profile) |
|---|---|---|
| Loads code from | `packages/*/src` via tsx, `companai.dev.patch.yml` overlay | `packages/*/lib` (built), profile `companai` in `dsh_home` |
| After a code change | restart | `make build`, then restart |
| Setup | none | `make install-plugin` **once** — creates the profile (dsh-base + web app), links `packages/bundle` into it, writes provider routes |

`make install-plugin` links the bundle to this checkout (`link:`), so it never needs re-running for code changes; rerun it
only when you want a fresh profile or changed `companai.dev.patch.yml` provider routes (or edit
`dsh_home/profiles/companai/cordis.patch.yml` directly). The installed plugin appears in the harness Settings → Plugins page.

## Talk to it

From the harness chat: *"start the research-to-product process on evaluating Qwen for document QA, then execute the
first stage"* → the root agent calls `companai_run`, specialists work, `companai_gate` runs the jury, you approve.

From the console: **Processes & runs** (stage stepper, management card, artefacts, steps, requirements, budget,
steer/interrupt/resume) · **Gates** (card + artefact pack, jury, one-point questions, decide) · **Meetings**
(schedule → briefs + deck → live chat with streaming replies → minutes + guideline deltas) · **Personas & memory** ·
**Audit & budget** (hash-chain verification, live events, ledger).

## Guarantees

- **Insertion via processes only** — findings exist only as artefacts published by agents through `companai_publish_artefact`, each carrying process/stage/step/run ids, participants snapshots and the harness session id of the producing agent (replay the exact prompt in the harness UI).
- **Management cards are law** — every stage explains itself; the card, artefact pack and requirement checks are the gate payload.
- **Gates block** — `none` auto-advances; `peer_review`/`budget_check` may auto-approve only when low risk + high confidence; `management`/`chairman` always wait. Author ≠ reviewer and decider authorization are enforced. SLA expiry escalates or auto-decides per gate policy.
- **Local models are free** — an Endpoint marked `free` (LM Studio by default) is not metered and gets an effectively unlimited output cap; metered Endpoints keep the budgeted cap. The legacy `freeProviders` list is still read as `free: true`.
- **Budget bites twice** — pessimistic pre-flight before each stage batch (`blocked_budget` is a first-class state, steerable) and per-message metering from provider-reported usage into a ledger attributed to run/stage/step/meeting.
- **Hash-chained audit** — one global chain for every event plus a chained decision log; `audit.verify` / `decisions.verify` expose integrity.
- **Autonomy by default** — runs execute and gate themselves (juries decide); the human steers by messages and meetings, decides only what a jury cannot, and intervenes as the exception. Questions to the human pass a triage by management and the scientific lead first.
- **The company runs on its own processes** — project start (staffing + message topology, chairman gate), topology changes (management + budget jury), reflection after every gate, memory review by the psychiatrist, process changes (chairman gate) are process definitions in `processes/company/`, auto-executing, gated by agent juries, audited like everything else (`docs/COLLABORATION.md`, `docs/MEMORY.md`).
- **Templates and the secretary** — company templates and project adaptations (both gated), listed in every step, recorded on every artefact; the secretary, one persona across all projects, checks consistency at every gate and accepts justified deviations (`docs/TEMPLATES.md`).
- **Doctrine is versioned, folders are guided** — guidelines are records with scope and version (seeded from `guidelines/*.md`, changed by gated processes) and reach only the prompts they apply to; every project has a folder per the `project-folder-structure` guideline under git, checked at gates; writes outside it wait for management (`docs/GUIDELINES.md`, `docs/WORKSPACE.md`).
- **Collaboration follows a topology** — personas message each other only along channels; step owners spawn short workers instead of delegating steps.
- **Meetings are conversations** — ≤2 speakers per turn, ≤2 sentences each, one cross-talk max, one question back to you; real work goes to background workers that publish artefacts.
