#!/usr/bin/env python3
"""
Manual demo: boots AppState, walks one stage, prints artefacts and management card.
Run: python scripts/demo.py
"""

import tempfile
from pathlib import Path

from companai.app import reset_app_state

app = reset_app_state(sessions_dir="sessions", artefacts_dir="artefacts")

proc = app.process_registry.get("research-to-product")
print(f"Loaded process {proc.id} v{proc.version} — {len(proc.stages)} stages")
print(proc.to_management_overview())
print("\n---\n")

run = app.process_engine.create_and_start(proc.id, initiator="demo-human")
print(f"Run {run.id} session {run.session_id} at stage {run.current_stage_id}")

stage = app.process_registry.get(proc.id).get_stage(run.current_stage_id)  # type: ignore
print("\n" + stage.render_management_card() + "\n")

arts = app.process_engine.execute_current_stage_steps(run.id)
print(f"Executed {len(arts)} steps; artefacts:")
for aid in arts:
    a = app.artefact_store.get(aid)
    print(" -", a.to_management_slice())

prop = app.process_engine.propose_gate(run.id, confidence=0.91)
if prop:
    print(f"\nProposal {prop.id} ({prop.risk.value} risk) — SLA {prop.sla_seconds}s")
    print("Management snapshot:", prop.management_snapshot())
    # jury
    jury = app.decision_chain.run_jury(prop.id)
    print("\nJury synthesis:", jury["synthesis"])
    rec = app.decision_chain.decide(prop.id, outcome="approved", decided_by="chairman", reason="demo approve")
    print(f"Approved → outcome {rec.outcome.value}, delta_len={len(rec.delta)}")
    run2 = app.process_registry.get_run(run.id)
    print(f"Run now at stage {run2.current_stage_id} state {run2.state.value}")

print("\nBudget report:\n", app.budget.report_for_management())
print("\nReplay head:\n", app.sessions.replay_prompt(run.session_id)[:800])
