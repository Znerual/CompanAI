"""Budget expert — takes a look at token, compute, memory consumption."""

from __future__ import annotations

from typing import Any, Dict

from .base import Specialist


class BudgetSpecialist(Specialist):
    role = "budget"
    display_name = "Budget & Resource Controller"
    tool_allowlist = ["budget", "telemetry", "metrics", "pricing", "cost_estimate"]  # type: ignore

    def advise(self, proposal: Any, context: Any = None) -> Dict[str, Any]:  # type: ignore
        # Extract budget signals from payload and stage metadata
        payload = getattr(proposal, "payload", proposal) if not isinstance(proposal, dict) else proposal  # type: ignore
        if hasattr(payload, "get"):
            stage_meta = payload.get("stage_metadata", {}) or payload.get("metadata", {})  # type: ignore
        else:
            # proposal is Proposal object
            stage_meta = getattr(proposal, "payload", {}).get("stage_metadata", {})  # type: ignore

        # Heuristic budget judgement — real would call BudgetGovernor telemetry
        budget_hint = stage_meta.get("budget_hint", "") if isinstance(stage_meta, dict) else ""  # type: ignore
        gate = payload.get("gate", {}) if isinstance(payload, dict) else getattr(proposal, "payload", {}).get("gate", {})  # type: ignore

        # Simple rule: if stage expects "heavy" or "large" → flag
        hint_lower = (budget_hint or "").lower()
        heavy_signals = any(w in hint_lower for w in ["heavy", "large", "expensive", "gpu", "100k", "many"])
        sla = gate.get("sla_seconds", 3600) if isinstance(gate, dict) else 3600  # type: ignore

        # Use optional governor snapshot if injected via context
        snapshot: Dict[str, Any] = {}
        if context and hasattr(context, "budget_snapshot") and context.budget_snapshot:  # type: ignore
            snapshot = context.budget_snapshot  # type: ignore
            remaining = snapshot.get("remaining_usd", 999)
            if remaining is not None and remaining < 1:
                return {
                    "vote": "reject",
                    "rationale": f"Budget exhausted: remaining ${remaining:.2f}. Block stage `{getattr(proposal,'stage_id','?')}` until refill.",
                    "role": self.role,
                    "severity": "blocker",
                    "snapshot": snapshot,
                }

        if heavy_signals and sla < 600:
            return {
                "vote": "needs_discussion",
                "rationale": f"Stage flagged '{budget_hint}' but SLA is only {sla}s — risk of budget overrun or rushed spend. Recommend extending SLA or capping max_tokens.",
                "role": self.role,
                "budget_hint": budget_hint,
            }

        # Default approve with cost guard note
        return {
            "vote": "approve",
            "rationale": f"Budget view: stage `{getattr(proposal, 'stage_id', '?')}` cost appears bounded. Hint: '{budget_hint or 'no hint — assume moderate'}'. SLA {sla}s sufficient.",
            "role": self.role,
            "budget_hint": budget_hint,
            "sla_seconds": sla,
        }
