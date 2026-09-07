# Project folders: long-term storage, working directories, code

Artefacts are outcomes. Everything else a project produces — data, code, experiments, visualisations, videos,
project management — lives in the **project folder**: `<projectsDir>/<project-id>--<slug>/` (config `projectsDir`,
default `<dataDir>/projects`). The layout is a guideline (`project-folder-structure`), not code: the engine reads
the required paths from the guideline's table and checks them at the gate.

## Lifecycle

1. `project-start` stage `setup_workspace` (owner engineering): `companai_init_workspace` creates the required
   layout, README, .gitignore, `Data/README.md`, `Results/artefacts/`, one `Personas/<role>--<character>/` per team
   member, and `git init` with a first commit; the agent adapts README and extra folders, commits.
2. **Gate 1** (management jury): requirements `workspace` (layout per guideline version), `git` (initialised, ≥ 1
   commit) and `templates` (the secretary decided every relevant template, see TEMPLATES.md). Effect `commit_workspace` commits.
3. Stage `plan`: management writes `PM/project-charter.md` and proposes the topology; budget writes
   `PM/financial-plan.md`; business writes `PM/market-analysis.md` and `PM/risk-register.md` — in parallel.
4. **Gate 2** (chairman jury): requirement `file` (the four PM documents) and `git`; effect `apply_topology`.

## Working in the folder

Every step agent of a project run gets the harness file tools (`read`, `write`, `edit`, `bash`, `glob`, `grep`) with
the **project root** as cwd and its **personal workspace** (`Personas/<role>--<character>/`) named in the prompt for notes and scratch files — the harness sandbox makes the session cwd the write boundary, so the root must be the cwd for README, PM/ and Results/ to be writable. Persona sessions run with approval policy `never`: an operation the sandbox cannot allow is rejected immediately rather than waiting for a human. Every step
prompt names the project root and the layout rules. `companai_check_workspace` and `companai_commit` are available in
every project step. Published artefacts are mirrored into `Results/artefacts/<id>--<slug>.<ext>`; gates commit.

## The write gate

A `write`/`edit` whose path lies outside the project folder — or a `bash` command with **write intent** on such a path
(redirections `>`/`>>`, `tee`, `cp`/`mv`/`rm`/`mkdir`/`touch`/…, `sed -i`, `tar -x`, `git clone`; `bashWriteTargets` in
`workspace.ts`) — is **held**, not refused silently. Reads (`ls`, `grep`, `find`, `cat`, `pdftotext …`) are free
everywhere; the process sandbox is the hard stop for anything the parser misses. Held means: a `WriteRequest` is recorded (`workspace/write-held`), the tool call is denied with the request
id, and management decides (`companai_decide_write` in a management step, or the console / inbox). An approved path
prefix is allowed from then on; rejections stay in the record. Everything is audited.

Console: project page → "Project folder" (layout check against the guideline version, git state, tree, held writes
with approve/reject, create layout / commit). API: `workspace.check|init|commit|decide_write`.
