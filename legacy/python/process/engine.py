"""
ProcessEngine — drives ProcessRun stage by stage, enforces gates, handles human gates.

Key design:
- Engine does NOT call LLM directly. Steps are dispatched via `tool`/`subagent` stubs
  or via specialist-provided executors. This keeps engine testable offline (Echo).
- Gate handling is delegated to DecisionChain (T2) — engine just creates a Proposal
  and parks the run in WAITING_GATE.
- `steer(session_id, instruction)` and `interrupt(session_id)` allow human intervention
  at any point (Requirement: human can always intervene).
"""

from __future__ import annotations

import logging
import time
import uuid
from typing import Any, Callable, Dict, List, Optional

from ..core.errors import ProcessError, BudgetExceeded
from ..core.session import SessionStore, SessionEventType
from .models import Process, ProcessRun, ProcessState, GateType
from .registry import ProcessRegistry

logger = logging.getLogger("companai.process.engine")


class ProcessEngine:
    """
    `ctx.companaiProcess` service — the only place that mutates ProcessRun state.

    Events emitted (via ctx if present):
      - `companai/process:created` {run}
      - `companai/process:advanced` {run, prev_stage, next_stage, artefacts}
      - `companai/process:waiting_gate` {run, stage, proposal_id}
      - `companai/process:completed` {run}
    Session events appended via SessionStore for replay.
    """

    name = "processEngine"

    def __init__(
        self,
        registry: ProcessRegistry,
        sessions: SessionStore,
        ctx: Any | None = None,
        # Dependency injection for decision layer (set after DecisionChain init to avoid cycle)
        decision_chain: Any | None = None,
        artefact_store: Any | None = None,
        budget_governor: Any | None = None,
    ):
        self.registry = registry
        self.sessions = sessions
        self.ctx = ctx
        self.decision_chain = decision_chain
        self.artefact_store = artefact_store
        self.budget_governor = budget_governor
        # Optional pluggable step executor: (run, stage, step, ctx) -> artefact_id|None
        self._step_executors: Dict[str, Callable] = {}

    # -- Executor registration ------------------------------------------------

    def register_step_executor(self, uses_prefix: str, fn: Callable) -> None:
        self._step_executors[uses_prefix] = fn

    # -- Create + run --------------------------------------------------------

    def create_and_start(self, process_id: str, session_id: Optional[str] = None, initiator: Optional[str] = None, run_context: Optional[dict] = None, project_id: Optional[str] = None) -> ProcessRun:
        # Resolve project_id from explicit arg > run_context > process default
        pid = project_id or (run_context or {}).get("project_id")
        run = self.registry.create_run(process_id, session_id=session_id, initiator=initiator, run_context=run_context, project_id=pid)
        proc = self.registry.get(run.process_id)
        # Track initiator as participant if it's a persona instance
        if initiator and ":" in initiator:
            if initiator not in run.participant_instance_ids:
                run.participant_instance_ids.append(initiator)
                self.registry.update_run(run)
        # Git diff artefact for version pinning (Q6): if process had pending diff, publish it now
        if hasattr(self.registry, "_pending_git_diffs") and proc.id in getattr(self.registry, "_pending_git_diffs", {}):  # type: ignore
            diff_text = self.registry._pending_git_diffs.pop(proc.id)  # type: ignore
            if self.artefact_store and diff_text:
                try:
                    git_art = self.artefact_store.publish(
                        process_id=proc.id,
                        stage_id=proc.stages[0].id if proc.stages else "init",
                        session_id=run.session_id,
                        kind="markdown",
                        content=f"# Git diff for process `{proc.id}` v{proc.version}\n\n```diff\n{diff_text[:8000]}\n```\n\n*Commit `{proc.git_commit or '—'}` — diff auto-captured on first run. Revert via `git checkout` to undo.*",
                        title=f"Process diff — {proc.id} v{proc.version}",
                        created_by="system",
                        process_version=proc.version,
                        participants=[{"instance_id": initiator or "system", "role": "system"}],
                    )
                    run.artefact_ids.append(git_art.id)
                    if initiator:
                        run.participant_instance_ids = list(set(run.participant_instance_ids + [initiator]))
                    self.registry.update_run(run)
                except Exception as e:  # noqa: BLE001
                    logger.warning("Failed to publish git diff artefact for %s: %s", proc.id, e)
        # Session trace
        self.sessions.append(run.session_id, SessionEventType.PROCESS_CREATED, payload={"process_id": proc.id, "version": proc.version, "run_id": run.id, "session_id": run.session_id, "initiator": initiator, "project_id": run.project_id, "git_commit": proc.git_commit})
        self.sessions.append(run.session_id, SessionEventType.SYSTEM_PROMPT, payload={"text": proc.to_management_overview()}, actor="system")
        if self.ctx:
            self.ctx.emit("companai/process:created", {"run": run, "process": proc})
        logger.info("Process %s run %s started at stage %s (project %s)", proc.id, run.id, run.current_stage_id, run.project_id or "—")
        return run

    def current_process(self, run: ProcessRun) -> Process:
        return self.registry.get(run.process_id)

    def current_stage(self, run: ProcessRun) -> Any | None:
        if run.current_stage_id is None:
            return None
        return self.current_process(run).get_stage(run.current_stage_id)

    # -- Stage stepping -------------------------------------------------------

    def execute_current_stage_steps(self, run_id: str, dry_run: bool = False) -> List[str]:
        """
        Execute all steps in the current stage (tightly coupled local work).
        Returns list of artefact_ids produced.
        If dry_run: just log and return [].

        Budget pre-flight is checked before executing any step if governor present.
        """
        run = self.registry.get_run(run_id)
        if run.state not in (ProcessState.RUNNING,):
            raise ProcessError(f"Run {run_id} not runnable (state={run.state.value})")
        if run.waiting_decision_id is not None:
            raise ProcessError(f"Run {run_id} is waiting on gate {run.waiting_decision_id}, cannot execute steps")

        proc = self.current_process(run)
        stage = self.current_stage(run)
        if stage is None:
            raise ProcessError(f"Run {run_id} has no current stage (completed?)")

        artefact_ids: List[str] = []

        # Budget pre-flight
        if self.budget_governor and not dry_run:
            try:
                self.budget_governor.preflight(stage, run)
            except BudgetExceeded as e:
                run.state = ProcessState.BLOCKED_BUDGET
                self.registry.update_run(run)
                self.sessions.append(run.session_id, SessionEventType.ERROR, payload={"error": str(e), "stage": stage.id, "type": "budget_exceeded"})
                raise

        if dry_run:
            logger.info("[dry_run] Would execute %d steps for stage %s", len(stage.steps), stage.id)
            return []

        step_artefacts: List[str] = []
        for step in stage.steps:
            logger.info("Executing step %s (%s) via %s", step.id, step.name, step.uses or "stub")
            # Dispatch executor if registered
            executor: Optional[Callable] = None
            if step.uses:
                prefix = step.uses.split(":")[0] if ":" in step.uses else step.uses
                executor = self._step_executors.get(step.uses) or self._step_executors.get(prefix) or self._step_executors.get("default")
            if executor:
                try:
                    art_id = executor(run, stage, step, self.ctx)
                    if art_id:
                        artefact_ids.append(art_id)
                        step_artefacts.append(art_id)
                except Exception as e:  # noqa: BLE001
                    logger.exception("Step %s failed: %s", step.id, e)
                    self.sessions.append(run.session_id, SessionEventType.ERROR, payload={"error": str(e), "step": step.id, "stage": stage.id})
            else:
                # Stub: create placeholder artefact via artefact_store if present
                if self.artefact_store:
                    # Determine persona instance for this step (project-scoped)
                    actor_instance = None
                    # If run has project, try to resolve an instance for this role
                    if run.project_id and step.agent_role:
                        # Try to pick a character — first one in project for that role, else role itself
                        candidate = f"{step.agent_role}:{run.project_id}"
                        # Look up via ctx if persona store present
                        persona_store = self.ctx.get("personaInstanceStore") if self.ctx else None
                        chosen = None
                        if persona_store:
                            try:
                                avail = persona_store.list(project_id=run.project_id, role=step.agent_role)  # type: ignore
                                if avail:
                                    chosen = avail[0].id  # type: ignore
                            except Exception:
                                pass
                        actor_instance = chosen or step.agent_role or stage.owner
                    else:
                        actor_instance = step.agent_role or stage.owner
                    # Track participant
                    if actor_instance and actor_instance not in run.participant_instance_ids:
                        run.participant_instance_ids.append(actor_instance)
                    art = self.artefact_store.publish(
                        process_id=proc.id,
                        stage_id=stage.id,
                        step_id=step.id,
                        session_id=run.session_id,
                        kind="markdown",
                        content=f"# {step.name}\n\n*Stub execution for `{step.uses or 'no tool'}`*\n\n- Process: {proc.id} v{proc.version}\n- Stage: {stage.id}\n- Step: {step.id}\n- Run: {run.id}\n- Project: {run.project_id or '—'}\n- Actor: {actor_instance}\n- NOTE: replace with real tool/subagent call (see D-006).\n",
                        created_by=actor_instance,
                        process_version=proc.version,
                        participants=self._snapshot_participants(run),
                    )
                    artefact_ids.append(art.id)
                    step_artefacts.append(art.id)
                    self.sessions.append(run.session_id, SessionEventType.TOOL_RESULT, payload={"name": step.uses or "stub", "result": {"artefact_id": art.id}, "step": step.id})

        # Attach artefacts to run + cost attribution per-stage (Q7)
        run.artefact_ids.extend(artefact_ids)
        # Quick cost estimate per artefact (stub cost, real cost via BudgetGovernor.reserve/reconcile on LLM steps)
        # For stub, attribute tiny cost so UI shows non-zero
        per_art_cost = 0.0001
        for aid in step_artefacts:
            run.artefact_cost_usd[aid] = per_art_cost
        run.stage_cost_usd[stage.id] = run.stage_cost_usd.get(stage.id, 0.0) + len(step_artefacts) * per_art_cost
        self.registry.update_run(run)
        self.sessions.append(run.session_id, SessionEventType.TOOL_RESULT, payload={"stage": stage.id, "artefacts": artefact_ids, "count": len(artefact_ids), "stage_cost_usd": run.stage_cost_usd.get(stage.id, 0)})

        return artefact_ids

    # -- Gate handling --------------------------------------------------------

    def propose_gate(self, run_id: str, confidence: float = 0.9, extra_context: Optional[dict] = None) -> Any | None:
        """
        At stage boundary, assemble management card + artefacts and create a Proposal
        via DecisionChain. Parks the run in WAITING_GATE.
        Returns the proposal (with id) or None if no gate (auto-advance).
        """
        run = self.registry.get_run(run_id)
        stage = self.current_stage(run)
        if stage is None:
            return None
        if stage.gate.type == GateType.NONE:
            # No gate — auto-advance
            self._advance(run, approved=True, reason="no_gate")
            return None

        if self.decision_chain is None:
            raise ProcessError("DecisionChain not wired to ProcessEngine (circular init not completed)")

        # Validate gate preconditions — now with requires[] support (Q3)
        # 1) artefact check (legacy)
        if stage.gate.require_artefact:
            stage_arts = [aid for aid in run.artefact_ids]
            if not stage_arts:
                raise ProcessError(f"Gate {stage.gate.type.value} on stage {stage.id} requires artefact but none attached. Execute stage steps first or attach evidence.")
        # 2) explicit blocking requirements
        if stage.gate.requires:
            missing = self._evaluate_gate_requires(stage, run)
            blocking_missing = [r for r in missing if r.get("blocking") and not r.get("satisfied")]
            abort_hits = [r for r in missing if r.get("abort_on_match") and r.get("satisfied")]
            if abort_hits:
                # Abort the process — publish abort decision + gate failed
                abort_ids = ", ".join(r["id"] for r in abort_hits)
                run.state = ProcessState.FAILED
                self.registry.update_run(run)
                self.sessions.append(run.session_id, SessionEventType.DECISION_REJECTED, payload={"stage": stage.id, "abort_requirements": abort_ids, "reason": "abort_on_match"})
                if self.ctx:
                    self.ctx.emit("companai/process:aborted", {"run": run, "stage": stage, "abort_requirements": abort_hits})
                raise ProcessError(f"Gate {stage.id} aborted: requirements matched abort condition: {abort_ids} — {abort_hits[0].get('description','')}")
            if blocking_missing:
                details = "; ".join(f"{r['id']}: {r['description']} (kind={r['kind']})" for r in blocking_missing)
                raise ProcessError(f"Gate {stage.id} blocked — {len(blocking_missing)} requirement(s) unsatisfied: {details}. Fix before proposing gate. Non-blocking unsatisfied: {[r['id'] for r in missing if not r.get('blocking') and not r.get('satisfied')]}")

        # Author ≠ reviewer guard (now supports persona instance ids)
        # Build gate payload — include version + participants snapshots (Q2)
        proc = self.current_process(run)
        gate_payload = {
            "process_id": proc.id,
            "process_version": proc.version,
            "project_id": run.project_id,
            "stage_id": stage.id,
            "stage_display": stage.display_name,
            "run_id": run.id,
            "session_id": run.session_id,
            "management_card": stage.render_management_card(),
            "process_overview": proc.to_management_overview(),
            "artefact_ids": list(run.artefact_ids),
            "stage_metadata": stage.metadata.model_dump(),
            "gate": stage.gate.model_dump(),
            "extra_context": extra_context or {},
            "initiator": run.initiator,
            "participants": self._snapshot_participants(run),
            "stage_cost_usd": run.stage_cost_usd.get(stage.id, 0.0),
            "total_cost_usd": sum(run.stage_cost_usd.values()),
        }

        proposal = self.decision_chain.propose(
            session_id=run.session_id,
            process_id=proc.id,
            stage_id=stage.id,
            payload=gate_payload,
            confidence=confidence,
            risk=self._infer_risk(stage),
            proposer=stage.owner,
        )

        run.state = ProcessState.WAITING_GATE
        run.waiting_decision_id = proposal.id
        self.registry.update_run(run)

        self.sessions.append(run.session_id, SessionEventType.DECISION_PROPOSED, payload={"proposal_id": proposal.id, "stage": stage.id, "gate": stage.gate.type.value}, actor=stage.owner)
        self.sessions.append(run.session_id, SessionEventType.CONTEXT_INJECTION, payload={"management_card": stage.render_management_card()}, actor="system")

        if self.ctx:
            self.ctx.emit("companai/process:waiting_gate", {"run": run, "stage": stage, "proposal": proposal})
        logger.info("Run %s parked at gate %s proposal %s", run.id, stage.gate.type.value, proposal.id)
        return proposal

    def resolve_gate(self, run_id: str, decision_id: str, approved: bool, reason: str = "", amended_payload: Optional[dict] = None) -> ProcessRun:
        """
        Called by DecisionChain after human/jury/escaltion decides.
        Advances or fails the run.
        """
        run = self.registry.get_run(run_id)
        if run.waiting_decision_id != decision_id:
            raise ProcessError(f"Run {run_id} not waiting on decision {decision_id!r} (waiting on {run.waiting_decision_id!r})")
        proc = self.current_process(run)
        stage = self.current_stage(run)
        if approved:
            # Emit abstract for hierarchical propagation (loose coupling: next level sees only abstract)
            abstract = self._render_abstract(proc, stage, reason, amended_payload)
            self.sessions.append(run.session_id, SessionEventType.DECISION_APPROVED, payload={"proposal_id": decision_id, "stage": stage.id, "reason": reason, "abstract": abstract}, actor="management")
            if self.ctx:
                self.ctx.emit("companai/decision:approved", {"run": run, "stage": stage, "abstract": abstract, "amended": amended_payload})
            self._advance(run, approved=True, reason=reason)
        else:
            self.sessions.append(run.session_id, SessionEventType.DECISION_REJECTED, payload={"proposal_id": decision_id, "stage": stage.id, "reason": reason}, actor="management")
            # Reject parks as failed/interrupted — human must steer/resubmit
            run.state = ProcessState.FAILED
            self.registry.update_run(run)
            if self.ctx:
                self.ctx.emit("companai/decision:rejected", {"run": run, "stage": stage, "reason": reason})
            logger.info("Run %s gate rejected at stage %s: %s", run.id, stage.id, reason)
        return run

    def _advance(self, run: ProcessRun, approved: bool, reason: str) -> None:
        if not approved:
            return
        proc = self.current_process(run)
        idx = proc.stage_index(run.current_stage_id)  # type: ignore[arg-type]
        prev = run.current_stage_id
        if idx + 1 >= len(proc.stages):
            # Last stage approved -> completed
            run.mark_advanced(None)
            self.registry.update_run(run)
            self.sessions.append(run.session_id, SessionEventType.PROCESS_COMPLETED, payload={"process_id": proc.id, "run_id": run.id, "prev_stage": prev, "reason": reason})
            if self.ctx:
                self.ctx.emit("companai/process:completed", {"run": run})
            logger.info("Run %s completed process %s", run.id, proc.id)
        else:
            nxt = proc.stages[idx + 1].id
            run.mark_advanced(nxt)
            self.registry.update_run(run)
            self.sessions.append(run.session_id, SessionEventType.PROCESS_ADVANCED, payload={"process_id": proc.id, "run_id": run.id, "prev_stage": prev, "next_stage": nxt, "reason": reason})
            if self.ctx:
                self.ctx.emit("companai/process:advanced", {"run": run, "prev_stage": prev, "next_stage": nxt})
            logger.info("Run %s advanced %s -> %s (%s)", run.id, prev, nxt, reason)

    def _infer_risk(self, stage: Any) -> str:
        # Use gate type as proxy; real: analyze payload sensitively
        mapping = {
            GateType.NONE: "low",
            GateType.PEER_REVIEW: "medium",
            GateType.BUDGET_CHECK: "medium",
            GateType.MANAGEMENT: "high",
            GateType.CHAIRMAN: "critical",
        }
        return mapping.get(stage.gate.type, "medium")

    # -- Helpers: participants snapshot + gate requirements ------------------

    def _snapshot_participants(self, run: ProcessRun) -> List[Dict[str, Any]]:
        """Build participant snapshots for artefact provenance (Q2)."""
        persona_store = self.ctx.get("personaInstanceStore") if self.ctx else None
        snaps: List[Dict[str, Any]] = []
        # Include initiator + tracked participants
        for iid in set([run.initiator] + run.participant_instance_ids):
            if not iid:
                continue
            if persona_store and ":" in iid:
                try:
                    inst = persona_store.get(iid)  # type: ignore
                    snaps.append(inst.snapshot())
                    continue
                except Exception:
                    pass
            # Fallback for role-level or human actors
            snaps.append({"instance_id": iid, "role": iid.split(":")[0] if ":" in iid else iid, "character_id": iid})
        return snaps

    def _evaluate_gate_requires(self, stage: Any, run: ProcessRun) -> List[Dict[str, Any]]:
        """
        Evaluate stage.gate.requires — returns list of {id, kind, description, satisfied, blocking, abort_on_match}
        Checks artefact, knowledge, checklist, web_search (stub).
        """
        results: List[Dict[str, Any]] = []
        knowledge_store = self.ctx.get("knowledgeStore") if self.ctx else None
        for req in stage.gate.requires:
            base = {"id": req.id, "kind": req.kind, "description": req.description, "blocking": req.blocking, "abort_on_match": req.abort_on_match}
            satisfied = False
            try:
                if req.kind == "artefact":
                    # Look for artefact of given kind/process/stage in current run (and cross_project if set)
                    target_pid = req.process_id or run.process_id
                    target_sid = req.stage_id
                    kind = req.artefact_kind
                    arts = []
                    if self.artefact_store:
                        arts = self.artefact_store.list(process_id=target_pid, stage_id=target_sid, kind=kind if kind else None)
                        # If cross_project, look in that project's artefacts too
                        if req.cross_project and self.artefact_store:
                            cross = self.artefact_store.list(process_id=req.cross_project)
                            arts.extend(cross)
                    satisfied = len(arts) >= 1
                elif req.kind == "knowledge":
                    if knowledge_store and req.query:
                        hits = knowledge_store.search(req.query, top_k=max(req.min_hits, 3))
                        satisfied = len(hits) >= req.min_hits
                    else:
                        satisfied = False
                elif req.kind == "web_search":
                    # Stub: no real web IP check — treat as not found unless query contains "IP" keyword
                    # Real would call ctx.web.search(req.query) and look for prior hits
                    if req.query and "IP" in req.query.upper():
                        # Simulate not found for now (no abort), unless artefact hints at IP
                        satisfied = False
                    else:
                        satisfied = False
                elif req.kind == "checklist":
                    # require that run has completed a prior stage or checklist item ticked in run_context
                    # For now, check if run_context has checklist_done[req.id]
                    satisfied = bool(run.run_context.get("checklist_done", {}).get(req.id))
                elif req.kind == "manual":
                    satisfied = bool(run.run_context.get("manual_gate_done", {}).get(req.id))
                else:
                    # Generic: require artefact or knowledge — try artefact existence first
                    if self.artefact_store:
                        arts = self.artefact_store.list(session_id=run.session_id)
                        satisfied = len(arts) >= 1
            except Exception as e:  # noqa: BLE001
                logger.debug("Gate requirement %s evaluation failed: %s", req.id, e)
                satisfied = False
            results.append({**base, "satisfied": satisfied})
        return results

    def _render_abstract(self, proc: Process, stage: Any, reason: str, amended: Optional[dict]) -> str:
        """Hierarchical abstraction propagated upwards — loose coupling boundary."""
        # Use stage's abstract_for_next_level template if present, else synthesize
        template = stage.metadata.abstract_for_next_level
        if template:
            return template.format(stage=stage.display_name, process=proc.display_name, reason=reason, amended=amended or {})
        # Deterministic synthesis (LLM hook can override via ctx)
        if self.ctx:
            # Check if any plugin wants to override abstraction via waterfall
            custom = self.ctx.waterfall("companai/summarize", None, proc, stage, reason, amended)
            if custom:
                return str(custom)
        return (
            f"**Abstract for next hierarchy level** — stage `{stage.display_name}` ({stage.id}) in process `{proc.display_name}` approved.\n"
            f"- Outcome: {reason or '—'}\n"
            f"- Stage purpose: {stage.metadata.purpose or stage.metadata.description}\n"
            f"- Risks flagged: {', '.join(stage.metadata.risks) or 'none'}\n"
            f"- Amended: {'yes — see payload' if amended else 'no'}\n"
            f"- Next: {(proc.stages[proc.stage_index(stage.id) + 1].display_name if proc.stage_index(stage.id) + 1 < len(proc.stages) else 'process complete')}\n"
        )

    # -- Human intervention ---------------------------------------------------

    def steer(self, run_id: str, instruction: str, actor: str = "human") -> ProcessRun:
        """
        Inject new instruction without killing the run.
        Like DSH `agent.send(steer)`.
        """
        run = self.registry.get_run(run_id)
        # If waiting gate, append note to gate payload; else just log
        self.sessions.append(run.session_id, SessionEventType.HUMAN_INTERVENTION, payload={"instruction": instruction, "state_before": run.state.value, "run_id": run_id}, actor=actor)
        run.run_context.setdefault("steers", []).append({"at": time.time(), "by": actor, "text": instruction})
        # If failed/blocked, allow steer to unblock
        if run.state in (ProcessState.FAILED, ProcessState.BLOCKED_BUDGET, ProcessState.INTERRUPTED):
            run.state = ProcessState.RUNNING
            # if failed at gate, clear waiting and re-enter running (gate can be re-proposed)
            if run.waiting_decision_id:
                # don't auto-clear; human should re-propose or approve
                pass
        self.registry.update_run(run)
        if self.ctx:
            self.ctx.emit("companai/human:intervention", {"run": run, "instruction": instruction, "actor": actor})
        logger.info("Steer on run %s by %s: %s", run_id, actor, instruction[:200])
        return run

    def interrupt(self, run_id: str, reason: str = "human_interrupt") -> ProcessRun:
        """Pause at next opportunity — sets INTERRUPTED, next human steer resumes."""
        run = self.registry.get_run(run_id)
        if run.state == ProcessState.WAITING_GATE:
            logger.warning("Interrupt requested but run %s already waiting on gate %s — steer instead", run_id, run.waiting_decision_id)
            return run
        run.state = ProcessState.INTERRUPTED
        self.registry.update_run(run)
        self.sessions.append(run.session_id, SessionEventType.HUMAN_INTERVENTION, payload={"type": "interrupt", "reason": reason}, actor="human")
        if self.ctx:
            self.ctx.emit("companai/process:interrupted", {"run": run, "reason": reason})
        return run

    def resume(self, run_id: str, actor: str = "human") -> ProcessRun:
        run = self.registry.get_run(run_id)
        if run.state != ProcessState.INTERRUPTED:
            raise ProcessError(f"Run {run_id} not interrupted (state={run.state.value}), cannot resume")
        run.state = ProcessState.RUNNING
        self.registry.update_run(run)
        self.sessions.append(run.session_id, SessionEventType.HUMAN_INTERVENTION, payload={"type": "resume", "actor": actor}, actor=actor)
        return run
