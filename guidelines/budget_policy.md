# Budget Policy

- Budget cap default USD 10 per process run (governor default). Override per run (`runs.set_budget`) or globally in the plugin config (`budget.defaultRunCapUsd`, `budget.globalCapUsd`).
- Pre-flight reserves pessimistic worst-case before any step. Blocked stages go to `BLOCKED_BUDGET`; human may steer (increase budget or cap tokens) then resume.
- Cost model is list-price estimate (pricing.yaml), not invoice. Real usage reconciled post-call.
- Any `heavy` hinted stage must pass `budget_check` gate; jury there includes Budget specialist.
