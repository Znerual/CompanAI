# Guidelines: versioned company doctrine

A guideline is a short, imperative text with a version and a scope. It is the way CompanAI avoids hard-coding
expected behaviour: the folder layout of a project, how personas are staffed, how memories are kept, how artefacts
look — all of it is a guideline that agents read, that the console shows, and that a gated process changes.

## Model

`Guideline` (`packages/domain/src/guideline.ts`): `guideline_id` (slug), `version` (semver), `title`, `body_md`,
`applies_to { roles, processes, stages }` (empty = all), `tags`, `current`, `status` (active | retired), `source`
(file, process, meeting, human), `change_summary`, `created_by`, `run_id`, `content_hash`. One record per version;
history is kept, retirement keeps the records and clears `current`.

## Where they come from

- **Files** — `guidelines/*.md` with YAML front matter (`id`, `version`, `title`, `roles`, `processes`, `stages`). At
  startup `GuidelineEngine.loadDir` seeds every id whose file version is higher than the stored one.
- **Process `guideline-change`** — started by anyone (`companai_propose_process_change` is for processes; for
  guidelines the console, the API or a persona's request). The research assistant drafts the full new version with
  `companai_propose_guideline`; the **management** jury gates; effect `apply_guideline` stores it and makes it current.
- **Process `guideline-retire`** — management assesses references and replacement, submits with
  `companai_propose_guideline_retirement`; the **chairman** jury gates; effect `retire_guideline`.
- **Meetings** — accepted guideline deltas still append to `meeting-deltas` (a guideline like any other).

## On-demand guidelines

A guideline with `on_demand: true` in its front matter is **not** injected by scope. Every step and reply prompt lists
the on-demand guidelines by id ("Guidelines available on demand") and every agent has `companai_read_guideline` to
read one in full when the situation calls for it. `message-types` is the first: which message kind to use, when the
addressee is scheduled, and what belongs in an artefact or a meeting instead.

## Where they go

`Specialists.guidelinesFor({ role, process_id, stage_id, explicit })` selects the active guidelines that apply plus
the ids the process (`guidelines:` at the top of a YAML) or the stage (`guidelines:` on a stage) references. The
prompt renders each as `### Title (id vX.Y.Z)` under "Company guidelines (binding)". The persona snapshot hash
(`guideline_hash`) is the hash of the active set at that time.

## The doctrine that exists today

| id | scope | purpose |
|----|-------|---------|
| mission, chain-of-command, budget-policy, meeting-protocol | all | why we exist, who decides, cost rules, meetings |
| project-folder-structure | project-start (referenced) | required folders, PM documents, personal workspaces |
| version-control | all | git in every project, commits at gates |
| persona-initialization | management, chairman in project-start | how to staff a project |
| project-management | management, business, budget in project-start | the PM documents |
| collaboration-messaging | all | own step first, workers for narrow tasks, topology |
| memory-hygiene | reflection, memory-review | what deserves a memory |
| artefact-standards | all | what an artefact is |
| message-types | on demand | which message kind to use, and what is not a message |

Console: Processes → Guidelines (list, scope, references), a guideline page with versions and diffs, "Propose a
guideline" / "Propose an update" / "Retire" start the processes. API: `guidelines.list|get|diff|request_change|retire|set`.


## Console

A guideline page offers **Edit** (direct new version by the human, source `human`, audited), **Discuss in a meeting** (a `guideline_change` meeting linked to the guideline, current text in the participants' context) and **Let the agents propose an update** (guideline-change process, management jury). Retirement still goes through guideline-retire.
