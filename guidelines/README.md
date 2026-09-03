# Guidelines — Versioned Company Doctrine

Each markdown file here is injected into every specialist prompt (section "Company guidelines (binding)").
Edit a file and call `roles.reload` (console: Personas → "Reload role files & guidelines") — meeting closes that apply a
guideline/adaptation delta refresh automatically and append to `meeting_deltas.md`.

Files:
- `mission.md` — why we exist
- `chain_of_command.md` — who decides what
- `budget_policy.md` — cost guardrails
- `meeting_protocol.md` — how meetings work
- `meeting_deltas.md` — accepted guideline/adaptation deltas from meetings (append-only, created on first accept)

Add more: `brand_voice.md`, `safety.md`, … — specialists pick them up automatically. Keep each file short: every
guideline costs prompt tokens on every agent call.
