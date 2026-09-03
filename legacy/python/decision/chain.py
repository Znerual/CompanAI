"""
DecisionChain — the decision chain that integrates process gates, specialist jury,
approval queue, and hash-chained audit.

Responsibilities:
- owns Policy + ApprovalQueue + DecisionLog
- `propose()` → policy routing → enqueue or auto-decide
- `decide()`  → human or program approves/rejects/amends → compute delta → DecisionRecord
- `tick()`    → SLA scan → escalate/auto
- `jury()`    → parallel specialist consultation at management gates (T2 hierarchical propagation)
- Enforces `author ≠ reviewer` structurally (like SynthOrg DB constraint)
"""

from __future__ import annotations

import json
import logging
from typing import Any, Dict, List, Optional

from ..core.session import SessionStore, SessionEventType
from .models import Proposal, DecisionRecord, DecisionOutcome, Policy, RiskLevel
from .approval import ApprovalQueue
from .audit import DecisionLog

logger = logging.getLogger("companai.decision.chain")


def _delta_diff(original: Dict[str, Any], amended: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    Minimal delta: walk keys, emit add/remove/replace.
    For audit `decision.delta` field (Sphinx pattern).
    """
    deltas: List[Dict[str, Any]] = []
    all_keys = set(original.keys()) | set(amended.keys())
    for k in all_keys:
        if k not in original:
            deltas.append({"op": "add", "path": f"/{k}", "value": amended[k]})
        elif k not in amended:
            deltas.append({"op": "remove", "path": f"/{k}"})
        elif original[k] != amended[k]:
            # stringify truncate for log
            deltas.append({"op": "replace", "path": f"/{k}", "old": original[k], "value": amended[k]})
    return deltas


class DecisionChain:
    name = "decisionChain"

    def __init__(
        self,
        sessions: SessionStore,
        queue: Optional[ApprovalQueue] = None,
        log: Optional[DecisionLog] = None,
        policy: Optional[Policy] = None,
        ctx: Any | None = None,
        # Wiring for process engine callback (set after both inited)
        process_engine: Any | None = None,
        specialist_registry: Any | None = None,
    ):
        self.sessions = sessions
        self.queue = queue or ApprovalQueue(ctx=ctx)
        self.log = log or DecisionLog()
        self.policy = policy or Policy()
        self.ctx = ctx
        self.process_engine = process_engine
        self.specialist_registry = specialist_registry
        # Ensure queue shares ctx if not already
        if self.queue.ctx is None and ctx is not None:
            self.queue.ctx = ctx

    # -- Propose -----------------------------------------------------------

    def propose(
        self,
        session_id: str,
        process_id: str,
        stage_id: str,
        payload: Dict[str, Any],
        confidence: float = 0.9,
        risk: str | RiskLevel = RiskLevel.MEDIUM,
        proposer: str = "scientific",
        gate_type: Optional[str] = None,
        sla_seconds: Optional[int] = None,
        escalation: Optional[str] = None,
    ) -> Proposal:
        # Resolve gate_type from payload if not given
        if gate_type is None:
            gate_type = payload.get("gate", {}).get("type", "management")
            if isinstance(gate_type, dict):
                gate_type = gate_type.get("type", "management")
        # Normalize gate_type (handle Enum)
        if hasattr(gate_type, "value"):
            gate_type = gate_type.value  # type: ignore
        gate_type = str(gate_type).lower()
        # Normalize risk
        risk_enum = risk if isinstance(risk, RiskLevel) else RiskLevel(risk)  # type: ignore
        # Validate author ≠ reviewer later at decide time (need reviewers list)
        # But early: if proposer is also expected reviewer for this gate, warn
        reviewers = payload.get("gate", {}).get("reviewers", []) or []
        # Only warn on strict self-review (single reviewer == proposer); peer-review within same discipline is expected
        if len(reviewers) == 1 and proposer in reviewers:
            logger.warning("Proposal proposer %r is sole reviewer — author≠reviewer self-review risk (gate %r)", proposer, gate_type)
        elif proposer in reviewers and len(reviewers) > 1:
            logger.debug("Proposer %r is among %d reviewers — peer-review includes self but quorum exists", proposer, len(reviewers))

        # Build proposal
        prop = Proposal(
            session_id=session_id,
            process_id=process_id,
            stage_id=stage_id,
            gate_type=str(gate_type).lower(),
            payload=payload,
            confidence=confidence,
            risk=risk_enum,
            proposer=proposer,
            sla_seconds=sla_seconds or payload.get("gate", {}).get("sla_seconds", self.policy.default_sla_seconds),
            escalation=(escalation or payload.get("gate", {}).get("escalation", self.policy.on_timeout)),
        )
        prop.prompt_hash = prop.compute_prompt_hash()

        # Policy routing — auto-approve fast path
        route = self.policy.evaluate(prop)
        if route["action"] == "auto_approve":
            # Directly approve without queue
            logger.info("Proposal %s auto-approved by policy (%s)", prop.id, route["reason"])
            prop.status = DecisionOutcome.AUTO_APPROVED
            self.sessions.append(session_id, SessionEventType.DECISION_PROPOSED, payload={"proposal_id": prop.id, "auto": True, "reason": route["reason"]}, actor=proposer)
            rec = self._record(prop, outcome=DecisionOutcome.AUTO_APPROVED, decided_by="auto_policy", reason=route["reason"], approved_payload=payload)
            # Advance process if engine wired
            self._advance_process(prop, rec)
            # Still enqueue for visibility? No — but log it; queue is for human gates
            return prop

        # Needs human/jury review → enqueue
        self.queue.enqueue(prop)
        self.sessions.append(session_id, SessionEventType.DECISION_PROPOSED, payload={"proposal_id": prop.id, "gate": gate_type, "risk": risk_enum.value, "confidence": confidence, "sla_seconds": prop.sla_seconds}, actor=proposer)
        if self.ctx:
            self.ctx.emit("companai/decision:proposed", {"proposal": prop})
        logger.info("Proposal %s enqueued for gate %s risk=%s conf=%.2f sla=%ds", prop.id, gate_type, risk_enum.value, confidence, prop.sla_seconds)
        return prop

    # -- Decide (human / jury / escalation) --------------------------------

    def decide(
        self,
        proposal_id: str,
        outcome: str | DecisionOutcome,
        decided_by: str,
        reason: str = "",
        amended_payload: Optional[Dict[str, Any]] = None,
    ) -> DecisionRecord:
        outcome_enum = outcome if isinstance(outcome, DecisionOutcome) else DecisionOutcome(outcome)  # type: ignore

        prop = self.queue.get(proposal_id)
        if prop is None:
            raise KeyError(f"Proposal {proposal_id!r} not found (already decided or never existed)")

        # author ≠ reviewer: reject if decided_by == proposer when not escalated
        # (structural check like SynthOrg DB constraint)
        if decided_by == prop.proposer and outcome_enum in (DecisionOutcome.APPROVED, DecisionOutcome.REJECTED, DecisionOutcome.AMENDED):
            # Allow if decided_by is explicitly the proposer AND it's a self-approval of low risk? We enforce strict.
            raise ValueError(f"Author≠Reviewer violation: proposer {prop.proposer!r} cannot decide own proposal {proposal_id!r}. Choose a different reviewer.")

        # Determine approved payload + delta
        approved_payload: Optional[Dict[str, Any]] = None
        delta: List[Dict[str, Any]] = []
        final_outcome = outcome_enum

        if outcome_enum == DecisionOutcome.APPROVED:
            approved_payload = prop.payload
        elif outcome_enum == DecisionOutcome.AMENDED:
            if not amended_payload:
                raise ValueError("AMENDED outcome requires amended_payload")
            approved_payload = amended_payload
            delta = _delta_diff(prop.payload, amended_payload)
            if not delta:
                logger.warning("AMENDED called but payload unchanged — treating as APPROVED")
                delta = []
        elif outcome_enum == DecisionOutcome.REJECTED:
            approved_payload = None
        elif outcome_enum == DecisionOutcome.ESCALATED:
            approved_payload = None
        else:
            # APPROVED-like variants
            approved_payload = amended_payload or prop.payload

        # Mark queue
        prop.status = outcome_enum
        self.queue.resolve(proposal_id, outcome_enum)

        # Record audit
        rec = self._record(prop, outcome=final_outcome, decided_by=decided_by, reason=reason, approved_payload=approved_payload, delta=delta)

        # Advance process engine if wired and approved/amended
        if final_outcome in (DecisionOutcome.APPROVED, DecisionOutcome.AMENDED, DecisionOutcome.AUTO_APPROVED):
            self._advance_process(prop, rec)
        elif final_outcome in (DecisionOutcome.REJECTED, DecisionOutcome.AUTO_REJECTED):
            # Signal rejection to engine
            if self.process_engine:
                # find run by session or proposal context
                # we need process_id+stage mapping → run; do lookup
                try:
                    # find pending run that matches proposal
                    for run in self.process_engine.registry.list_runs(process_id=prop.process_id):
                        if run.session_id == prop.session_id and run.waiting_decision_id == prop.id:
                            self.process_engine.resolve_gate(run.id, prop.id, approved=False, reason=reason, amended_payload=approved_payload)
                            break
                except Exception as e:  # noqa: BLE001
                    logger.exception("Failed to notify process engine of rejection: %s", e)

        # Jury info if applicable
        if prop.payload.get("gate", {}).get("jury"):
            # synthetic jury record stub (real jury would run before decide)
            pass

        # Session trace
        self.sessions.append(prop.session_id, _outcome_to_session_event(final_outcome), payload={"proposal_id": proposal_id, "outcome": final_outcome.value, "decided_by": decided_by, "reason": reason, "delta": delta[:3]}, actor=decided_by)

        if self.ctx:
            self.ctx.emit("companai/decision:resolved", {"proposal": prop, "record": rec})

        logger.info("Proposal %s → %s by %s: %s", proposal_id, final_outcome.value, decided_by, reason[:120])
        return rec

    def _record(
        self,
        proposal: Proposal,
        outcome: DecisionOutcome,
        decided_by: str,
        reason: str,
        approved_payload: Optional[Dict[str, Any]] = None,
        delta: Optional[List[Dict[str, Any]]] = None,
    ) -> DecisionRecord:
        rec = DecisionRecord(
            proposal_id=proposal.id,
            session_id=proposal.session_id,
            outcome=outcome,
            decided_by=decided_by,
            reason=reason,
            approved_payload=approved_payload,
            delta=delta or [],
        )
        return self.log.append(rec)

    def _advance_process(self, proposal: Proposal, record: DecisionRecord) -> None:
        if not self.process_engine:
            return
        for run in self.process_engine.registry.list_runs(process_id=proposal.process_id):
            if run.session_id == proposal.session_id and run.waiting_decision_id == proposal.id:
                try:
                    self.process_engine.resolve_gate(run.id, proposal.id, approved=True, reason=record.reason, amended_payload=record.approved_payload)
                except Exception as e:  # noqa: BLE001
                    logger.exception("Failed to advance process %s: %s", run.id, e)
                break

    # -- Jury (hierarchical specialist consultation) -------------------------

    def run_jury(
        self,
        proposal_id: str,
        specialist_roles: Optional[List[str]] = None,
        synthesis_notes: str = "",
    ) -> Dict[str, Any]:
        """
        Run parallel specialist jury (budget/scientific/engineering/business) and synthesize.
        Each specialist is invoked via specialist_registry (if wired); otherwise stubs.
        Returns aggregated jury result for management.
        """
        prop = self.queue.get(proposal_id)
        if prop is None:
            raise KeyError(f"Proposal {proposal_id!r} not in queue")

        roles = specialist_roles or prop.payload.get("gate", {}).get("jury", ["budget", "scientific", "engineering", "business"])
        if not roles:
            roles = ["budget", "scientific", "engineering", "business"]

        votes: Dict[str, Any] = {}
        for role in roles:
            # If specialist_registry wired, call specialist
            if self.specialist_registry:
                try:
                    spec = self.specialist_registry.get(role)
                    # specialist.advise(proposal) → {vote, rationale, artefacts}
                    result = spec.advise(proposal=prop)  # type: ignore
                    votes[role] = result
                except Exception as e:  # noqa: BLE001
                    logger.exception("Specialist %s jury failed: %s", role, e)
                    votes[role] = {"vote": "abstain", "rationale": f"error: {e}", "role": role}
            else:
                votes[role] = {"vote": "approve (stub)", "rationale": f"{role} stub — no registry wired", "role": role, "stub": True}

        # Synthesize: simple majority + budget veto concept
        synthesis = _synthesize_votes(votes, proposal=prop, notes=synthesis_notes)
        # Store on proposal for later audit readability
        prop.payload["_jury"] = {"votes": votes, "synthesis": synthesis}
        # Also store on decision log via direct session event
        self.sessions.append(prop.session_id, SessionEventType.CONTEXT_INJECTION, payload={"jury": votes, "synthesis": synthesis}, actor="jury")
        if self.ctx:
            self.ctx.emit("companai/jury:completed", {"proposal_id": proposal_id, "votes": votes, "synthesis": synthesis})
        return {"votes": votes, "synthesis": synthesis}

    # -- SLA tick ------------------------------------------------------------

    def tick(self, now: Optional[float] = None) -> List[Dict[str, Any]]:
        """
        Scan for SLA-expired proposals. For each, apply escalation/auto policy
        and emit corresponding DecisionRecord.
        Returns list of actions taken.
        """
        expired = self.queue.scan_expired(now=now)
        actions: List[Dict[str, Any]] = []
        for prop in expired:
            action = self.queue.apply_timeout_policy(prop)
            reason = f"SLA {prop.sla_seconds}s expired → {action.value} (escalation={prop.escalation})"
            if action in (DecisionOutcome.AUTO_APPROVED, DecisionOutcome.AUTO_REJECTED):
                rec = self._record(prop, outcome=action, decided_by="policy_timeout", reason=reason, approved_payload=prop.payload if action == DecisionOutcome.AUTO_APPROVED else None)
                self.sessions.append(prop.session_id, _outcome_to_session_event(action), payload={"proposal_id": prop.id, "timeout": True, "outcome": action.value}, actor="policy_timeout")
                # Advance process if approved
                if action == DecisionOutcome.AUTO_APPROVED:
                    self._advance_process(prop, rec)
                elif action == DecisionOutcome.AUTO_REJECTED and self.process_engine:
                    # notify rejection
                    for run in self.process_engine.registry.list_runs(process_id=prop.process_id):
                        if run.session_id == prop.session_id and run.waiting_decision_id == prop.id:
                            try:
                                self.process_engine.resolve_gate(run.id, prop.id, approved=False, reason=reason)
                            except Exception as e:  # noqa: BLE001
                                logger.exception("Tick reject advance failed: %s", e)
                            break
            else:  # ESCALATED
                # Keep pending but note escalation; will be retried next tick with higher level?
                # For now, emit escalation event and leave for next timeout window (double SLA)
                self.sessions.append(prop.session_id, SessionEventType.DECISION_DELTAD, payload={"proposal_id": prop.id, "escalated_level": prop.escalated_level, "outcome": action.value}, actor="policy_timeout")
                # Optionally re-enqueue with extended SLA (simple doubling)
                prop.sla_seconds *= 2
                prop.status = DecisionOutcome.PENDING  # allow re-wait (custom behavior: after escalate, back to pending)
            actions.append({"proposal_id": prop.id, "action": action.value, "reason": reason})
        return actions

    # -- Convenience ---------------------------------------------------------

    def pending(self) -> List[Proposal]:
        return self.queue.list_pending()

    def get_proposal(self, pid: str) -> Optional[Proposal]:
        return self.queue.get(pid)

    def metrics(self) -> Dict[str, Any]:
        return self.log.governance_metrics()


def _outcome_to_session_event(outcome: DecisionOutcome) -> str:
    if outcome in (DecisionOutcome.APPROVED, DecisionOutcome.AMENDED, DecisionOutcome.AUTO_APPROVED):
        return SessionEventType.DECISION_APPROVED.value
    if outcome in (DecisionOutcome.REJECTED, DecisionOutcome.AUTO_REJECTED):
        return SessionEventType.DECISION_REJECTED.value
    return SessionEventType.DECISION_DELTAD.value


def _synthesize_votes(votes: Dict[str, Any], proposal: Proposal, notes: str) -> Dict[str, Any]:
    """
    Deterministic synthesis stub — real would call a synthesis LLM with all specialist rationales.
    """
    approve_like = sum(1 for v in votes.values() if "approve" in str(v.get("vote", "")).lower())
    reject_like = sum(1 for v in votes.values() if "reject" in str(v.get("vote", "")).lower())
    total = len(votes)
    recommendation = "approve" if approve_like > total / 2 else ("reject" if reject_like > total / 2 else "needs_discussion")
    # Budget veto: if budget says reject, downgrade approve to needs_discussion
    budget_vote = votes.get("budget", {})
    if "reject" in str(budget_vote.get("vote", "")).lower() and recommendation == "approve":
        recommendation = "needs_discussion"
        notes += " (budget veto downgraded)"
    return {
        "recommendation": recommendation,
        "tallies": {"approve": approve_like, "reject": reject_like, "abstain": total - approve_like - reject_like},
        "rationale": f"Jury of {total} ({', '.join(votes)}) → {recommendation}. " + notes,
        "proposal_confidence": proposal.confidence,
        "proposal_risk": proposal.risk.value,
    }
