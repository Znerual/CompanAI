# Templates: what deliverables look like

Three things make CompanAI consistent over time: **processes** say what is done, by whom and when; **guidelines** say
how to do it and how to decide; **templates** say what the result looks like. Templates are owned by one persistent
persona, the **secretary**.

## Model

`Template` (`packages/domain/src/template.ts`): `template_id`, `scope` (`company` | `project` + `project_id`),
`version`, `title`, `kind` (markdown, table, json, yaml, mermaid, file), `purpose`, `body_md` with `<placeholders>`,
`applies_to { artefact_kinds, processes, stages, steps }`, `parent_id` (the company version a project adaptation
derives from), `current`, `status`, `source`, `change_summary`, `content_hash`. One record per version and scope.

**Resolution:** a project sees the company set with its own adaptations substituted (`TemplateEngine.resolved`).
`current(id, project)` returns the adaptation if one exists, else the company version.

## Lifecycle

- **Seed:** `templates/*.md` with front matter (`id`, `version`, `title`, `kind`, `artefact_kinds`, `processes`,
  `stages`, `steps`, `purpose`) seed the company templates at startup (higher file version = new version).
- **`template-change`** (company): the secretary drafts the full new version with `companai_propose_template`
  (or a retirement); the jury of management **and** the chairman gates; effect `apply_template`.
- **`project-template-change`**: the secretary drafts the adaptation (inherits the company template, changes only
  what the project needs, lists the differences); the project's management gates; the adaptation becomes that
  project's version.

## At project start

`project-start` stage `staff_team` has a second step, owned by the **secretary**: decide the project's templates —
adapt what the project needs with `companai_set_project_template` (applied directly; the management gate that follows
reviews it), record `inherit` / `not-needed` with a reason for the rest (`companai_confirm_project_templates`).
Gate 1 carries a `templates` requirement: every company template relevant to the project's processes has a decision.
The decisions live on the project record (`template_review`) and are audited (`template/project-reviewed`).

## In the work

Every step prompt lists the templates that apply to it (process/stage/step-specific first, general ones after) with
id and version; `companai_read_template` and `companai_list_templates` are available to every step and jury agent.
`companai_publish_artefact` takes `template_id` and `deviation`, recorded as tags `template:<id>@<version>` and
`deviation:<why>` so usage is auditable.

## The secretary

`specialists_configs/secretary.md`, `scope: company` — like the chairman and the psychiatrist it exists once
(`secretary:company:default`) and sees every project. With `secretaryReviews` (default on) it joins the jury of
every **project-process** gate as the consistency check: artefacts against their templates and the applying
guidelines. It approves justified, stated deviations (guideline `template-deviation`), blocks unjustified
inconsistency naming the section or rule, and can never reject on form (a `reject` from the secretary is recorded as
`block`). Recurring deviations are its cue to propose a template change.

## Judgment guidelines

Areas where agents make judgment calls now have a guideline that says how to decide: `gate-verdicts` (approve, block,
reject, needs discussion — injected into every jury prompt), `template-deviation`, `message-types`, `human-input`,
`memory-hygiene`, `persona-initialization`. Add more the same way: a guideline per recurring decision, on demand
when it is only needed at that moment.

Console: Processes → Templates (company set), a template page with versions, diffs and the inheritance line;
project page → Templates (adapted vs inherited, "Adapt a template"). API: `templates.list|get|diff|request_change`.


## Console

A template page offers three ways to change it: **Edit** (the human writes a new patch version directly, source `human`, current at once, audited as `template/updated`), **Discuss in a meeting** (a `template_change` meeting linked to the template; participants see its current text and end with concrete edits), and **Let the agents propose an update** (the template-change / project-template-change process with its gates).
