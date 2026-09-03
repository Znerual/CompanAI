"""
ApprovalQueue — durable pending gate proposals with SLA auto-degradation.

Matches Sphinx/Deliberate pattern:
- request → policy picks SLA + escalation
- pending until human approves/rejects or SLA fires
- mutations publish to bus (`approvals/*` events) for WS live updates
"""

from __future__ import annotations

import time
from typing import Dict, List, Optional

from .models import Proposal, DecisionOutcome, RiskLevel


class ApprovalQueue:
    name = "approvalQueue"

    def __init__(self, ctx: any | None = None) -> None:  # type: ignore
        self.ctx = ctx
        self._pending: Dict[str, Proposal] = {}
        # metrics for gov
        self._history: List[Proposal] = []

    # -- CRUD --------------------------------------------------------------

    def enqueue(self, proposal: Proposal) -> Proposal:
        self._pending[proposal.id] = proposal
        self._history.append(proposal)
        if self.ctx:
            self.ctx.emit("approvals/pending", proposal.management_snapshot())
        return proposal

    def get(self, proposal_id: str) -> Optional[Proposal]:
        return self._pending.get(proposal_id)

    def list_pending(self) -> List[Proposal]:
        return [p for p in self._pending.values() if p.status == DecisionOutcome.PENDING]

    def list_all(self) -> List[Proposal]:
        return list(self._pending.values())

    def resolve(self, proposal_id: str, outcome: DecisionOutcome) -> Proposal:
        if proposal_id not in self._pending:
            raise KeyError(f"Proposal {proposal_id!r} not in queue")
        p = self._pending[proposal_id]
        p.status = outcome
        if self.ctx:
            self.ctx.emit("approvals/resolved", {"id": proposal_id, "outcome": outcome.value})
        return p

    # -- SLA scan (call periodically or on demand) -------------------------

    def scan_expired(self, now: Optional[float] = None) -> List[Proposal]:
        """
        Return list of proposals that just expired (for caller to decide escalation).
        Does not auto-mutate unless caller wants. `DecisionChain.tick()` handles.
        """
        n = now or time.time()
        out: List[Proposal] = []
        for p in list(self._pending.values()):
            if p.status == DecisionOutcome.PENDING and p.is_expired(n):
                out.append(p)
        return out

    def apply_timeout_policy(self, proposal: Proposal) -> DecisionOutcome:
        """
        Determine timeout action per escalation field.
        """
        esc = proposal.escalation
        if esc == "auto_approve":
            proposal.status = DecisionOutcome.AUTO_APPROVED
            proposal.escalated_at = time.time()
            return DecisionOutcome.AUTO_APPROVED
        elif esc == "auto_reject":
            proposal.status = DecisionOutcome.AUTO_REJECTED
            proposal.escalated_at = time.time()
            return DecisionOutcome.AUTO_REJECTED
        else:  # escalate: keep pending but bump level
            proposal.escalated_level += 1
            proposal.escalated_at = time.time()
            proposal.status = DecisionOutcome.ESCALATED
            return DecisionOutcome.ESCALATED

    # -- Helpers -----------------------------------------------------------

    def pending_count(self) -> int:
        return len(self.list_pending())

    def by_process(self, process_id: str) -> List[Proposal]:
        return [p for p in self._pending.values() if p.process_id == process_id]

    def snapshot(self) -> Dict[str, object]:
        pending = self.list_pending()
        return {
            "pending": [p.management_snapshot() for p in pending],
            "pending_count": len(pending),
            "total": len(self._pending),
        }
