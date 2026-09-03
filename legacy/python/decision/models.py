"""
Decision domain: Proposal → (policy) → DecisionRecord + Abstract propagation.

Provenance includes prompt_hash, session lineage, and full gate payload so that
any decision can be replicated from the SessionEvent log alone.
"""

from __future__ import annotations

import hashlib
import json
import time
import uuid
from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field


def _canonical(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


class DecisionOutcome(str, Enum):
    APPROVED = "approved"
    REJECTED = "rejected"
    AMENDED = "amended"   # approved but payload edited by human
    ESCALATED = "escalated"
    AUTO_APPROVED = "auto_approved"
    AUTO_REJECTED = "auto_rejected"
    PENDING = "pending"


class RiskLevel(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


class Policy(BaseModel):
    """
    Minimal policy rule — evaluates (risk, confidence, stage, payload) -> gate outcome.
    Port of Keviq/Sphinx/HITL-AP Rego to Python for 8h slice.
    Full OPA Rego can replace `evaluate()`.
    """

    id: str = "default"
    description: str = "Default gate policy"
    # Thresholds
    confidence_threshold: float = 0.85
    risk_auto_reject: RiskLevel = RiskLevel.CRITICAL  # risk >= this always escalates/management
    # Per-gate overrides
    gate_overrides: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    # SLA
    default_sla_seconds: int = 3600
    on_timeout: str = "escalate"  # escalate|auto_approve|auto_reject

    def evaluate(self, proposal: "Proposal") -> Dict[str, Any]:
        """
        Returns routing decision: {action: auto_approve|needs_review|escalate, reason, required_gate}
        """
        # Lowest-risk + high confidence → auto-approve if gate is peer_review/budget_check
        if proposal.risk == RiskLevel.LOW and proposal.confidence >= self.confidence_threshold and proposal.gate_type in ("peer_review", "budget_check", "none"):
            return {"action": "auto_approve", "reason": "low risk + high confidence + non-management gate", "required_gate": proposal.gate_type}
        if proposal.risk == RiskLevel.CRITICAL:
            return {"action": "needs_review", "reason": "critical risk requires chairman/management", "required_gate": "chairman"}
        if proposal.confidence < self.confidence_threshold:
            return {"action": "needs_review", "reason": f"confidence {proposal.confidence:.2f} < threshold {self.confidence_threshold:.2f}", "required_gate": proposal.gate_type}
        if proposal.gate_type in ("management", "chairman"):
            return {"action": "needs_review", "reason": f"gate {proposal.gate_type} always requires review", "required_gate": proposal.gate_type}
        return {"action": "needs_review", "reason": "default: route to gate reviewer", "required_gate": proposal.gate_type}


class Proposal(BaseModel):
    """
    What an agent proposes at a gate. Immutable once created (except status).
    """

    id: str = Field(default_factory=lambda: f"prop_{uuid.uuid4().hex[:8]}")
    session_id: str
    process_id: str
    stage_id: str
    gate_type: str = "management"  # duplicate for policy without stage fetch
    payload: Dict[str, Any] = Field(default_factory=dict, description="Gate payload: management_card + artefacts + metadata (everything management needs)")
    confidence: float = Field(default=0.9, ge=0.0, le=1.0)
    risk: RiskLevel = RiskLevel.MEDIUM
    proposer: str = "scientific"
    created_at: float = Field(default_factory=time.time)
    # Hash of prompt+payload that produced it (replicable)
    prompt_hash: str = ""
    # Author fingerprint
    proposer_session_depth: Optional[int] = None

    # Status tracking
    status: DecisionOutcome = DecisionOutcome.PENDING
    # SLA
    sla_seconds: int = 3600
    escalation: str = "escalate"  # from stage gate
    escalated_at: Optional[float] = None
    escalated_level: int = 0

    def compute_prompt_hash(self) -> str:
        canonical = _canonical({"payload": self.payload, "confidence": self.confidence, "risk": self.risk.value})
        return hashlib.sha256(canonical.encode()).hexdigest()[:16]

    def is_expired(self, now: Optional[float] = None) -> bool:
        n = now or time.time()
        return (n - self.created_at) >= self.sla_seconds and self.status == DecisionOutcome.PENDING

    def management_snapshot(self) -> Dict[str, Any]:
        """Compact view for queue UI. Never leaks internal stack traces."""
        return {
            "id": self.id,
            "process_id": self.process_id,
            "stage_id": self.stage_id,
            "gate_type": self.gate_type,
            "risk": self.risk.value,
            "confidence": self.confidence,
            "proposer": self.proposer,
            "status": self.status.value,
            "sla_seconds": self.sla_seconds,
            "created_at": self.created_at,
            "payload_keys": list(self.payload.keys()),
        }


class DecisionRecord(BaseModel):
    """
    Finalized decision — the audit-visible output of a gate.
    Contains delta diff if human amended.
    """

    id: str = Field(default_factory=lambda: f"dec_{uuid.uuid4().hex[:8]}")
    proposal_id: str
    session_id: str
    outcome: DecisionOutcome
    decided_by: str = Field(description="human id, 'policy_timeout', 'jury', or 'auto_policy'")
    reason: str = ""
    # What actually runs — locked payload (HMAC concept: hash of approved payload)
    approved_payload: Optional[Dict[str, Any]] = None
    # Delta if amended: JSON path diff list: [{op: add|remove|replace, path, value}]
    delta: List[Dict[str, Any]] = Field(default_factory=list)
    # Hash chain link (like SessionEvent)
    prev_hash: str = ""
    hash: str = ""
    created_at: float = Field(default_factory=time.time)
    # Jury details if applicable
    jury_votes: Optional[Dict[str, Any]] = None

    def approval_hash(self) -> str:
        """Payload lock hash — verified by execution worker before running."""
        canonical = _canonical(self.approved_payload or {})
        return hashlib.sha256(canonical.encode()).hexdigest()

    @staticmethod
    def compute_hash(record_dict: Dict[str, Any], prev_hash: str) -> str:
        d = {k: v for k, v in record_dict.items() if k != "hash"}
        return hashlib.sha256((_canonical(d) + prev_hash).encode()).hexdigest()
