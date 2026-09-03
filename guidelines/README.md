# Guidelines — versioned company doctrine

Each `*.md` here is a **guideline**: YAML front matter (`id`, `version`, `title`, `roles`, `processes`, `stages`) and
a markdown body. At startup the files seed the guideline store (one record per id and version); later versions come
out of the `guideline-change` company process (management gate), retirements out of `guideline-retire` (chairman
gate). Editing a file and restarting creates a new version only if the `version` is higher than the stored one.

A guideline reaches a prompt when it **applies** (empty `roles`/`processes`/`stages` = all) or when a process or stage
references it by id (`guidelines: [project-folder-structure]` in the YAML). Every guideline costs tokens on every
call: keep them short, scope them tightly.

Ids in this folder: mission, chain-of-command, budget-policy, meeting-protocol, project-folder-structure,
version-control, persona-initialization, project-management, collaboration-messaging, memory-hygiene,
artefact-standards, meeting-deltas (accepted deltas from meetings, appended by the engine).
