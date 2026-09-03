---
id: project-folder-structure
version: 1.0.0
title: Project folder structure
roles: []
processes: [project-start]
stages: []
---
# Project folder structure

Every project lives in one folder: `<projectsDir>/<project-id>--<slug>/`. It is the long-term home of everything the
project produces that is not an artefact: data, code, experiments, visualisations, project management. Artefacts
(published outcomes) stay in the artefact store and are mirrored read-only into `Results/artefacts/`.

Required at the first gate (checked deterministically):

| path | purpose |
|------|---------|
| `README.md` | what the project is, who works on it, how the folder is organised |
| `.gitignore` | data and large outputs are not committed (see version-control) |
| `PM/` | project management: charter, financial plan, market analysis, risk register, decisions |
| `Work/` | the working area — one sub-folder per stage or workstream, free structure |
| `Data/` | sourced and derived data (`raw/`, `derived/`), never edited in place |
| `Code/` | source code, experiments, scripts; runnable from the project root |
| `Results/` | figures, tables, videos, reports; `Results/artefacts/` is the artefact mirror |
| `Personas/` | one personal workspace per persona: `Personas/<role>--<character>/` (notes, scratch, drafts) |

Required at the second gate: `PM/project-charter.md`, `PM/financial-plan.md`, `PM/market-analysis.md`,
`PM/risk-register.md` (see the `project-management` guideline for their contents).

Freedom: add folders (`Docs/`, `Experiments/`, `Deploy/`, …) when the project needs them and say so in `README.md`.
Never rename the required folders. Personal workspaces are personal: colleagues read, only the owner writes.
Writes outside the project folder need management's approval (they are held and audited).
