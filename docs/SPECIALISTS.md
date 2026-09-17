# Specialists — Roles, Persona Instances, Memory & Jury

> Role = shared doctrine (persona file + guidelines + tool allowlist). Persona instance = `role:project:character` with
> seniority and layered memory. Every invocation is a real harness agent session.

## Roles

| Role | File | Owns | Default harness tools |
|---|---|---|---|
| `scientific` | `specialists_configs/scientific.md` | evidence, papers, validation gates, reproduction scripts and analysis | bash, read, write, edit, glob, grep, web_fetch, web_search, skill |
| `engineering` | `specialists_configs/engineering.md` | contracts, review, prototyping, tests | bash, read, write, edit, glob, grep, web_fetch, web_search, skill |
| `business` | `specialists_configs/business.md` | exploitation, market | bash, read, write, edit, glob, grep, web_search, web_fetch |
| `budget` | `specialists_configs/budget.md` | budget gates, veto | bash, read, write, edit, glob, grep, web_search, web_fetch |
| `management` | `specialists_configs/management.md` | synthesis, management gates | bash, read, write, edit, glob, grep, web_search, web_fetch |
| `librarian` | `specialists_configs/librarian.md` (tier medium) | the company library: catalogue of repos, publications, documents, datasets, notes; Leitprojekt `knowledge-index` (`docs/LEITPROJEKTE.md`) | bash, read, write, edit, glob, grep, web_search, web_fetch |
| `software_engineer` | `specialists_configs/software_engineer.md` (tier medium) | larger code changes and implementations: plans with the vendored engineering skills, then builds test-first; `engineering` sets contracts and reviews | bash, read, write, edit, glob, grep, web_fetch, web_search, skill |

A role file may start with YAML front matter:

```yaml
---
display_name: Scientific & Research Lead
tools: [web_search, web_fetch, read, grep, glob]   # harness global tools; unknown names are ignored
provider: mistral                                  # optional per-role model route
model: deepseek/deepseek-v4-flash
---
```
Unknown roles referenced by a process (`research`, `general`, `chairman`) get a generic persona. Add a role by adding a
file; `roles.reload` (console: Personas → reload) re-reads files and guidelines without a restart.

## Tools

`tools:` in the role front matter names harness tools the role may use (unknown names are dropped). What a role
declares there is the whole truth about its harness allowlist: nothing widens it at run time, in a project or out of
one (ADR 0035). Every role reads anywhere (`read`, `glob`, `grep`, `bash`), writes (`write`, `edit`) and browses
(`web_search`, `web_fetch`); the maker roles (engineering, software engineer) and research (scientific) also get the
vendored `skill` catalogue, so the scientist can run reproductions and analyses itself instead of describing them.
Writing is not the boundary between the roles and never was — where a write may land is the workspace guard's
question, so every role writes and the guard says where.
`bash` runs under the harness process sandbox: reads anywhere, writes only inside the session workspace (mode
`workspace-write`). On Linux the sandbox is bwrap or, where AppArmor blocks user namespaces (Ubuntu 24.04+), the Landlock
launcher, which `make setup`/`make sandbox` builds (`scripts/sandbox.sh`, musl-gcc or zig). Without a usable sandbox
every bash call fails closed with `SANDBOX_UNAVAILABLE`. Writes and commands that target a path outside the project
folder are additionally refused by the workspace guard, which files nothing — a persona that needs such a path asks
for it with `companai_request_write` (see WORKSPACE.md). The web-app bundle disables the
host-plane file, search, bash and web tool rows, so `companai.dev.patch.yml` (and the generated profile patch) switch
them back on, raise the glob/grep timeout to 120 s, and route `web_search` through OpenRouter's Perplexity Sonar.
`tools.available` in the console lists what the harness exposes.

**Images and PDFs.** Every role may call the harness's `read_image` (PNG/JPEG/WebP/GIF as an image the model sees); the harness
allows it only on routes whose model declares `image` input (in the LM Studio patch: `qwen3.8-27b` and `gemma-4-31b-it`
carry `input: [text, image]`, as does the small tier `gemma-4-26b-a4b-it`). PDFs go through the CompanAI tool
`companai_read_pdf(path, pages?, mode?)` (`packages/runtime/src/documents.ts`, poppler on the host): `text` returns the
text layer of the page range with page markers, `render` attaches the pages as PNG images (cap 4 pages per call, 110 dpi),
`auto` (default) returns text and renders only pages without a text layer. `companai_render_image(path, page?, width?)`
rasterises vector and non-web images (SVG, EPS/PS, a PDF page, TIFF, WMF, BMP) with ImageMagick so the model can look at a
figure; `companai_download(url, filename?)` fetches a publication or dataset (≤ 50 MB) into the project's `Data/raw`.
Available in every step, to meeting participants, to workers spawned by a persona, and to jurors (read tools only; jurors
also get `read`, `glob`, `grep`, `read_image` read-only with the project root as cwd).
## Skills (`skill` tool)

The harness has a skill registry (`dsh-skill`, filesystem provider, `skill` tool). The web-app bundle disables the provider
and the tool; `companai.dev.patch.yml` switches them back on with `includeDefaultRoots: false` and one custom root,
`skills/mattpocock/` — Matt Pocock's engineering skills (grill-with-docs, to-spec, to-tickets, implement, tdd, code-review,
diagnosing-bugs, wayfinder, …) vendored by `scripts/skills-sync.sh` (`skills/mattpocock/UPSTREAM.md` records version and
commit). The sync drops upstream's `disable-model-invocation: true`: those skills are human-only slash commands upstream, but
here the persona is the user and loads them itself. An agent sees the catalogue only when its role lists `skill` in
`tools:` (software_engineer, engineering, scientific); the catalogue arrives as a durable message before the first step and a skill's
full text on `skill {name}`.

The software engineer's file says how to use them without a human: on the first step in a project run
`setup-matt-pocock-skills` and answer it (local markdown tracker under `.scratch/`, default labels, single-context
`CONTEXT.md` + `docs/adr/`, `AGENTS.md`); `ask-matt` when the flow is unclear; `grill-with-docs` before any implementation:
the interviewee is the colleague who assigned the task (the step prompt's "Assigned by": stage owner, run-initiating
persona, else management), asked in rounds via `companai_send_message` + `companai_await_reply`, facts looked up first,
recommended answer taken and recorded when no answer comes; large work `to-spec` → `to-tickets` → `implement` per ticket, small work `implement`
directly; sub-agents are `companai_spawn_worker`. Implementation steps in the shipped processes (`experiment-series`
implement, the example processes' build steps) are the software engineer's.

## Capabilities and defaults (front matter)

What a role may do beyond its steps is declared in its file, not in code: `capabilities: [approve_writes, topology_core,
form_review, final_authority]` (registry with descriptions: `roles.capabilities` in the console) — approve writes outside a
project folder, always sit in a project team and its topology, act as the form reviewer on juries (reject counts as block,
not towards the abort majority), decide any gate or model request. `default_tier: top|mid|<tier>` is where a fresh
persona starts; `model_change_decider: <role>` says who approves its promotions. Gate types (default jury, deciders, risk)
and the roles the console human speaks as live in the runtime config (`gates`, `defaultJury`, `roles`; `gates.types`
lists the effective values).

## Prompt assembly (`buildPersonaPrompt`)

role doctrine → character (name, seniority, flavour) → **company guidelines** (`guidelines/*.md`, binding) → operating
rules (cite artefacts, findings only via artefacts, stay in role, brevity) → situational sections (process overview,
management card, memory recall, meeting context). The hash of guidelines and persona is stored on every instance
(`persona_version`, `guideline_hash`) and in participant snapshots on artefacts.

## Persona instances

`personas.create {role, project_id, character_id, display_name, seniority 1..5, character_md, provider, model}`. Runs
with a `project_id` resolve `agent_role` to the most senior instance of that role in the project, creating
`<role>:<project>:default` when none exists. Gate `reviewers[]`/`jury[]` accept roles or instance ids.

## Model tiers and staffing

`models.tiers` (plugin config) is an ordered list small → large, e.g. `small` = local Gemma 4 26B MoE, `medium` = local 27B,
`large` = hosted frontier model (Mistral Medium served by Mistral La Plateforme, provider `mistral`, `MISTRAL_API_KEY`; override with `COMPANAI_LARGE_PROVIDER/MODEL`). Every persona runs on a tier (`tier`, `tier_source`); its route is used for all its
agent runs and shows up in participant snapshots, votes and the ledger.

- **Tier table changes follow through**: a persona stores its tier's provider/model as a snapshot; at boot
  `Specialists.syncTiers` moves every persona whose tier now points at another model (`persona/tier-synced`). A persona
  with a human-chosen model and no tier is left alone.
- **Staffing**: when a persona first works on a run, the budget controller (utility model) assigns a tier from the
  role, the run brief and the remaining budget (`persona/staffed` audit event). Rule of thumb: coordination and review
  roles small, makers medium, large only when the brief demands it.
- **Demotion** is self-service: a worker calls `companai_request_model_change {direction: down}` and the change applies
  from its next task (`persona/model-demoted`).
- **Promotion** is a request: the budget controller attaches a cost view, and the next hierarchy level decides
  (scientific/engineering/business → management → chairman). Pending requests are inbox items; the persona view shows
  the request, the budget view and approve/reject. Humans may also set a tier directly (`models.set_tier`), audited.
- Budget pre-flight for a stage uses the most expensive tier among the step actors.

## Memory

| scope | who reads | written by |
|---|---|---|
| `instance` | that persona only | `companai_remember` tool, `personas.remember` |
| `project` | every persona of the project | `remember {scope: project}` |
| `shared` | every persona of the role | `personas.promote` (management-gated by convention) |
| `global` | everyone | `knowledge.*` API |

`recall(query)` runs the configured embeddings (OpenAI-compatible `/embeddings` or lexical fallback) over all scopes;
step, jury and meeting prompts include the top hits.

## Jury

`proposals.jury` fans out to the gate's `jury[]` (default: budget, scientific, engineering, business). Each vote is a
structured result `{vote: approve|reject|needs_discussion|abstain, rationale, confidence, missing[]}` from a one-shot
agent that read the management card, artefact pack and step summaries. Synthesis: majority wins; a `budget` reject
downgrades approve → needs_discussion. `proposals.ask {to, question}` gives a one-point answer (≤400 chars);
`spawn_worker: deep_think|visual` adds a background artefact.
