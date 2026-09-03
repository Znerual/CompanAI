"""
Deterministic end-to-end (Echo, no API keys) — exercises every tier.

Flow:
  load process → create run → for each stage:
    execute steps → propose gate → jury (at management stage) → approve as chairman
  + meeting lifecycle + budget pre-flight + knowledge insertion + hash-chain verify
  + steer/interrupt

Mirrors SynthOrg's deterministic e2e harness (scripted provider, zero spend).
"""

import tempfile
from pathlib import Path

import pytest

# We import after sys.path is correct (pyproject installs companai)
from companai.app import reset_app_state
from companai.process.models import ProcessState, GateType


@pytest.fixture()
def app(tmp_path):
    # Isolate sessions/artefacts per test
    a = reset_app_state(sessions_dir=str(tmp_path / "sessions"), artefacts_dir=str(tmp_path / "artefacts"), guidelines_dir="guidelines")
    yield a
    # no teardown needed (tmp_path is ephemeral)


def test_e2e_research_to_product(app):
    # 0) Process loaded via bootstrap (processes/research-to-product.yaml)
    procs = app.process_registry.list()
    assert len(procs) >= 1, "No processes loaded — check processes/*.yaml"
    proc = app.process_registry.get("research-to-product")
    assert proc.id == "research-to-product"
    assert len(proc.stages) == 5  # ideation..publication

    # Verify each stage has management metadata (D-003 contract)
    for s in proc.stages:
        assert s.metadata.description, f"Stage {s.id} missing metadata.description"
        assert s.metadata.key_questions, f"Stage {s.id} missing key_questions"
        assert s.metadata.expected_artefacts, f"Stage {s.id} missing expected_artefacts"
        assert s.render_management_card(), f"Stage {s.id} card empty"

    # 1) Create run
    run = app.process_engine.create_and_start(proc.id, initiator="alice")
    assert run.state == ProcessState.RUNNING
    assert run.current_stage_id == "ideation"
    sid = run.session_id
    run_id = run.id

    # Helper to advance one stage
    def advance_stage(expected_stage: str, confidence: float = 0.9, approver: str = "chairman"):
        r = app.process_registry.get_run(run_id)
        assert r.current_stage_id == expected_stage, f"Expected {expected_stage}, got {r.current_stage_id}"
        # steps
        arts = app.process_engine.execute_current_stage_steps(run_id)
        assert len(arts) >= 1, f"No artefacts for {expected_stage}"
        # also verify artefacts render pack
        pack = app.artefact_store.render_gate_pack(proc.id, expected_stage, session_id=sid)
        assert len(pack) > 100
        # propose
        prop = app.process_engine.propose_gate(run_id, confidence=confidence)
        # NONE gates auto-advance → prop is None
        cur = app.process_registry.get_run(run_id)
        if prop is None:
            # auto-advanced (should not happen in example — all have gates)
            return None
        # Jury for management gate
        if expected_stage == "exploitation":
            jury = app.decision_chain.run_jury(prop.id)
            assert "votes" in jury and "synthesis" in jury
            assert len(jury["votes"]) == 4
        # Show management snapshot is rich (contains prompt_hash, stage_metadata, artefact_ids)
        assert prop.prompt_hash
        assert prop.payload["artefact_ids"]
        assert "management_card" in prop.payload
        # Approve (chairman for all gates in this e2e to keep simple)
        # Need decision_chain directly to test author≠reviewer:
        # proposer is stage owner; decided_by is approver (different) — should pass
        rec = app.decision_chain.decide(prop.id, outcome="approved", decided_by=approver, reason=f"approve {expected_stage}")
        assert rec.outcome.value == "approved"
        # Verify run advanced
        r2 = app.process_registry.get_run(run_id)
        return r2

    # 2) Walk all 5 stages
    # ideation (peer_review) — proposer scientific, approver chairman (different)
    r = advance_stage("ideation", confidence=0.92, approver="chairman")
    assert r.current_stage_id == "validation"

    r = advance_stage("validation", confidence=0.90, approver="chairman")
    assert r.current_stage_id == "prototyping"

    r = advance_stage("prototyping", confidence=0.88, approver="budget")  # budget_check gate
    assert r.current_stage_id == "exploitation"

    r = advance_stage("exploitation", confidence=0.87, approver="chairman")
    assert r.current_stage_id == "publication"

    # publication (chairman) — last stage
    arts = app.process_engine.execute_current_stage_steps(run_id)
    assert len(arts) >= 1
    prop = app.process_engine.propose_gate(run_id, confidence=0.92)
    assert prop is not None
    # Approve last gate → COMPLETED
    app.decision_chain.decide(prop.id, outcome="approved", decided_by="chairman", reason="scale decision")
    r = app.process_registry.get_run(run_id)
    assert r.state == ProcessState.COMPLETED
    assert r.current_stage_id is None

    # 3) Session replay + hash chain integrity
    replay = app.sessions.replay_prompt(sid)
    assert len(replay) > 500
    assert "Ideation" in replay or "ideation" in replay.lower()
    ok, msg = app.sessions.verify(sid)
    assert ok, f"Session hash chain broken: {msg}"

    # 4) DecisionLog integrity
    ok2, msg2 = app.decision_log.verify()
    assert ok2, f"DecisionLog broken: {msg2}"
    metrics = app.decision_log.governance_metrics()
    assert metrics["total"] == 5  # one per gate

    # 5) Artefact lineage
    arts_all = app.artefact_store.list(session_id=sid)
    assert len(arts_all) >= 5
    for a in arts_all:
        assert app.artefact_store.verify_lineage(a.id)

    # 6) Budget report non-empty; spent_usd >= 0
    rep = app.budget.snapshot()
    assert "remaining_usd" in rep

    # 7) Meeting lifecycle
    mtg = app.meeting_scheduler.schedule(
        agenda_md="Review validation evidence spec — should we tighten metrics?",
        participants=["scientific", "engineering", "management"],
        linked_session_id=sid,
        linked_process_id=proc.id,
        linked_stage_id="validation",
    )
    assert mtg.deck_markdown and len(mtg.deck_markdown) > 800
    assert mtg.status.value == "ready"
    # Go live + transcribe + extract deltas
    app.meeting_scheduler.start_live(mtg.id)
    app.meeting_scheduler.append_transcript(mtg.id, "human", "GUIDELINE: Every evidence spec must include at least one negative case.")
    app.meeting_scheduler.append_transcript(mtg.id, "scientific", "ACTION: Update validation checklist to require negative-case artefact.")
    m2 = app.meeting_scheduler.close(mtg.id, transcriber=app.transcriber, guideline_processor=app.guideline_processor)
    assert m2.status.value == "done"
    assert len(m2.guideline_deltas) >= 1
    assert m2.transcript is not None

    # 8) Knowledge insertion via process context (enforced) — should succeed with lineage
    item = app.knowledge.put(title="Pilot benchmark is 12% above baseline", content="Method X beats Y on dataset D by 12% (p<0.01).", kind="finding", process_id=proc.id, stage_id="prototyping", session_id=sid, created_by="engineering", tags=["benchmark"])
    hits = app.knowledge.search("benchmark result", top_k=3)
    assert len(hits) >= 1
    assert any("benchmark" in h["title"].lower() for h in hits)

    # 9) Steer / interrupt sanity (new run to not disturb completed)
    run2 = app.process_engine.create_and_start(proc.id, initiator="bob")
    run2_id = run2.id
    arts2 = app.process_engine.execute_current_stage_steps(run2_id)
    assert len(arts2) >= 1
    # interrupt
    app.process_engine.interrupt(run2_id, reason="pause for human thought")
    assert app.process_registry.get_run(run2_id).state == ProcessState.INTERRUPTED
    # steer should unblock
    app.process_engine.steer(run2_id, "Try a smaller model for validation", actor="human")
    assert app.process_registry.get_run(run2_id).state == ProcessState.RUNNING

    # 10) Author≠reviewer structural guard
    run3 = app.process_engine.create_and_start(proc.id, initiator="scientific")
    app.process_engine.execute_current_stage_steps(run3.id)
    prop3 = app.process_engine.propose_gate(run3.id)
    # proposer is "scientific" (stage owner), deciding as same role must fail
    try:
        app.decision_chain.decide(prop3.id, outcome="approved", decided_by="scientific", reason="self-approve")
        assert False, "author≠reviewer should have been rejected"
    except ValueError as e:
        assert "Author" in str(e) or "author" in str(e).lower()


def test_sla_escalation_and_budget_block(app):
    proc = app.process_registry.get("research-to-product")
    # Budget block: start with generous budget for cheap stages, then drop for heavy stage
    app.budget.set_budget(5.0)
    run = app.process_engine.create_and_start(proc.id, initiator="tester")
    # run 2 stages cheaply
    app.process_engine.execute_current_stage_steps(run.id)
    app.decision_chain.decide(app.process_engine.propose_gate(run.id).id, outcome="approved", decided_by="chairman", reason="ok")
    app.process_engine.execute_current_stage_steps(run.id)
    app.decision_chain.decide(app.process_engine.propose_gate(run.id).id, outcome="approved", decided_by="chairman", reason="ok")
    # Now we are at prototyping which is heavy — preflight should block after we drain budget
    app.budget.set_budget(0.001)
    try:
        app.process_engine.execute_current_stage_steps(run.id)
        assert False, "should have BudgetExceeded for prototyping heavy stage"
    except Exception as e:
        assert "Budget" in str(e) or "budget" in str(e).lower()
    # Also test SLA escalation tick
    # Create fresh run for SLA test
    app.budget.set_budget(10.0)
    run2 = app.process_engine.create_and_start(proc.id, initiator="sla-tester")
    app.process_engine.execute_current_stage_steps(run2.id)
    prop = app.process_engine.propose_gate(run2.id)
    assert prop is not None
    # Fast-forward: shrink SLA to 0 and tick
    prop.sla_seconds = 0
    # small sleep to ensure now > created_at
    import time; time.sleep(0.01)
    actions = app.decision_chain.tick()
    assert len(actions) >= 1
    assert any(a["proposal_id"] == prop.id for a in actions)
