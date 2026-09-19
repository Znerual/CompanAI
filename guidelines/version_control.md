---
id: version-control
version: 1.1.0
title: Version control
roles: [engineering, software_engineer, management, librarian]
processes: []
stages: []
---
# Version control

- Every project folder is a git repository, initialised in `project-start` before the first gate.
- Commit at every gate at the latest, with a message that names the stage and the artefacts (the engine commits
  `Results/artefacts` on your behalf when a gate passes). Commit your own work in `Work/`, `Code/` and `PM/` when a
  step ends; small, described commits.
- `Data/raw/` and large outputs are ignored (`.gitignore`); record their provenance in `Data/README.md` instead.
- No force pushes, no history rewrites. Branches are optional; if you use them, merge before the gate.
