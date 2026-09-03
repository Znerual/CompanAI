# Specialists — Roles, Persona Instances, Memory & Jury

> Role = shared doctrine (persona file + guidelines + tool allowlist). Persona instance = `role:project:character` with
> seniority and layered memory. Every invocation is a real harness agent session.

## Roles

| Role | File | Owns | Default harness tools |
|---|---|---|---|
| `scientific` | `specialists_configs/scientific.md` | evidence, papers, validation gates | web_search, web_fetch, read, grep, glob |
| `engineering` | `specialists_configs/engineering.md` | prototyping, tests | bash, read, write, edit, glob, grep, web_fetch, web_search |
| `business` | `specialists_configs/business.md` | exploitation, market | web_search, web_fetch, read |
| `budget` | `specialists_configs/budget.md` | budget gates, veto | read |
| `management` | `specialists_configs/management.md` | synthesis, management gates | read |

A role file may start with YAML front matter:

```yaml
---
display_name: Scientific & Research Lead
tools: [web_search, web_fetch, read, grep, glob]   # harness global tools; unknown names are ignored
provider: openrouter                               # optional per-role model route
model: deepseek/deepseek-v4-flash
---
```
Unknown roles referenced by a process (`research`, `general`, `chairman`) get a generic persona. Add a role by adding a
file; `roles.reload` (console: Personas → reload) re-reads files and guidelines without a restart.

## Prompt assembly (`buildPersonaPrompt`)

role doctrine → character (name, seniority, flavour) → **company guidelines** (`guidelines/*.md`, binding) → operating
rules (cite artefacts, findings only via artefacts, stay in role, brevity) → situational sections (process overview,
management card, memory recall, meeting context). The hash of guidelines and persona is stored on every instance
(`persona_version`, `guideline_hash`) and in participant snapshots on artefacts.

## Persona instances

`personas.create {role, project_id, character_id, display_name, seniority 1..5, character_md, provider, model}`. Runs
with a `project_id` resolve `agent_role` to the most senior instance of that role in the project, creating
`<role>:<project>:default` when none exists. Gate `reviewers[]`/`jury[]` accept roles or instance ids.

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
