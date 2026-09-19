---
id: budget-policy
version: 1.2.0
title: Budget policy
roles: [budget, management, chairman]
processes: []
stages: []
---
# Budget Policy

- Budget cap default USD 10 per process run (governor default). Override per run (`runs.set_budget`) or globally in the plugin config (`budget.defaultRunCapUsd`, `budget.globalCapUsd`).
- Pre-flight reserves pessimistic worst-case before any step. Blocked stages go to `BLOCKED_BUDGET`; human may steer (increase budget or cap tokens) then resume.
- Cost model is list-price estimate (pricing.yaml), not invoice. Real usage reconciled post-call.
- Any `heavy` hinted stage must pass `budget_check` gate; jury there includes Budget specialist.

- Model tiers: every persona runs on a tier (small / medium / large). The budget controller staffs new personas: coordination and review roles small, makers medium, large only when the brief demands it. Workers may demote themselves; a promotion needs the next hierarchy level's approval and the controller's cost view. Prefer narrowing the task over promoting the model.
