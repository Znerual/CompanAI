"""Sprint-2 features: persona instances, artefact participants, gate requires, budget rollup, jury interactive, process mutation."""

import tempfile
import yaml
from fastapi.testclient import TestClient
from companai.console.api import app
from companai.app import reset_app_state


def _client(tmp=None):
    if tmp is None:
        import tempfile as _t; tmp = _t.mkdtemp()
    reset_app_state(sessions_dir=tmp + "/s", artefacts_dir=tmp + "/a")
    return TestClient(app)


def test_persona_hierarchy_role_x_project_x_character():
    c = _client()
    # Project
    assert c.post("/api/projects", json={"id": "proj-a", "display_name": "Proj A"}).status_code == 200
    # Multiple scientists per project (Q1)
    r1 = c.post("/api/personas", json={"role": "scientific", "project_id": "proj-a", "character_id": "dr-aris", "seniority": 3}).json()
    r2 = c.post("/api/personas", json={"role": "scientific", "project_id": "proj-a", "character_id": "dr-chen", "seniority": 1}).json()
    r3 = c.post("/api/personas", json={"role": "engineering", "project_id": "proj-a", "character_id": "mira", "seniority": 2}).json()
    assert r1["id"] == "scientific:proj-a:dr-aris"
    assert r2["id"] == "scientific:proj-a:dr-chen"
    # Peers: junior interacts with senior, senior sees all juniors
    peers_junior = c.get("/api/personas/scientific:proj-a:dr-chen/peers").json()
    assert any(p["id"] == "scientific:proj-a:dr-aris" for p in peers_junior)
    # Project isolation: same character in different project is distinct instance
    c.post("/api/projects", json={"id": "proj-b", "display_name": "Proj B"})
    r4 = c.post("/api/personas", json={"role": "scientific", "project_id": "proj-b", "character_id": "dr-aris", "seniority": 1}).json()
    assert r4["id"] == "scientific:proj-b:dr-aris"
    assert r4["project_id"] == "proj-b"
    # Instance memory + shared pool
    c.post("/api/personas/scientific:proj-a:dr-chen/memory", json={"title": "qwen bench", "content": "12% lift on MMLU", "kind": "finding", "tags": ["qwen"]})
    # recall includes instance + project + shared
    rec = c.get("/api/personas/scientific:proj-a:dr-aris/memory?query=qwen%20bench").json()
    assert "recall" in rec
    # promotion
    item_id = c.post("/api/personas/scientific:proj-a:dr-chen/memory", json={"title": "insight", "content": "shared insight"}).json()["id"]
    promo = c.post("/api/personas/scientific:proj-a:dr-chen/promote", json={"knowledge_item_id": item_id, "promoted_by": "management"}).json()
    assert promo["title"]


def test_artefact_participants_and_version_pinning():
    c = _client()
    c.post("/api/projects", json={"id": "qwen-eval", "display_name": "Qwen Eval"})
    c.post("/api/personas", json={"role": "scientific", "project_id": "qwen-eval", "character_id": "dr-aris", "seniority": 2})
    run = c.post("/api/processes/research-to-product/runs", json={"initiator": "scientific:qwen-eval:dr-aris", "run_context": {"project_id": "qwen-eval"}}).json()
    # steps publish artefacts with participants snapshot and process_version
    c.post(f"/api/runs/{run['id']}/steps/execute")
    arts = c.get(f"/api/artefacts?session_id={run['session_id']}").json()
    assert len(arts) >= 1
    a = arts[0]
    assert a["process_version"]  # version pinning Q6
    assert a["participants"]  # Q2 snapshot
    assert any(p.get("instance_id") == "scientific:qwen-eval:dr-aris" for p in a["participants"])


def test_gate_blocking_requires():
    c = _client()
    # Followup process has blocking artefact requirement from research-to-product/validation
    # Without prior arts, gate should be blocked
    run = c.post("/api/processes/qwen-eval-followup/runs", json={"initiator": "scientific"}).json()
    c.post(f"/api/runs/{run['id']}/steps/execute")
    # This stage's gate requires artefact from research-to-product/validation which doesn't exist yet in this tmp
    # So propose should 409 (blocked)
    r = c.post(f"/api/runs/{run['id']}/gate/propose", json={"confidence": 0.9})
    assert r.status_code == 409
    assert "blocked" in r.json()["detail"].lower() or "requirement" in r.json()["detail"].lower()
    # Now create prior artefact by running research-to-product via API and then retry
    prior = c.post("/api/processes/research-to-product/runs", json={}).json()
    # run through ideation+validation to generate validation artefacts
    for _ in range(2):
        c.post(f"/api/runs/{prior['id']}/steps/execute")
        p = c.post(f"/api/runs/{prior['id']}/gate/propose", json={"confidence": 0.9}).json()
        pid = p["proposal"]["id"]
        c.post(f"/api/approvals/{pid}/approve", json={"decided_by": "chairman", "reason": "ok"})
    # Now followup gate should succeed (blocking artefact now exists)
    # Need fresh followup run after prior completed so ArtefactStore has the artefact
    run2 = c.post("/api/processes/qwen-eval-followup/runs", json={}).json()
    c.post(f"/api/runs/{run2['id']}/steps/execute")
    r2 = c.post(f"/api/runs/{run2['id']}/gate/propose", json={"confidence": 0.9})
    assert r2.status_code == 200
    assert r2.json().get("proposal")


def test_budget_per_stage_and_artefact_cost():
    c = _client()
    run = c.post("/api/processes/research-to-product/runs", json={}).json()
    c.post(f"/api/runs/{run['id']}/steps/execute")
    # check budget endpoint per-stage
    b = c.get(f"/api/runs/{run['id']}/budget").json()
    assert "stage_cost_usd" in b
    assert "total_stage_cost_usd" in b
    # check costed artefacts
    ca = c.get(f"/api/runs/{run['id']}/artefacts/costed").json()
    assert len(ca) >= 1
    assert any(a.get("cost_usd") is not None or "run_cost" in a for a in ca)


def test_jury_interactive_short_and_visual_worker():
    c = _client()
    run = c.post("/api/processes/research-to-product/runs", json={}).json()
    c.post(f"/api/runs/{run['id']}/steps/execute")
    prop = c.post(f"/api/runs/{run['id']}/gate/propose", json={"confidence": 0.9}).json()["proposal"]
    pid = prop["id"]
    # jury ask short answer
    ans = c.post(f"/api/approvals/{pid}/jury/ask", json={"question": "Is threshold falsifiable?", "to_role": "scientific"}).json()
    assert len(ans["answer"]) <= 400  # short per Q4
    # ask with visual worker spawn
    ans2 = c.post(f"/api/approvals/{pid}/jury/ask", json={"question": "Show risk chart", "to_role": "engineering", "spawn_visual": True}).json()
    assert ans2["visual_artefact_id"]
    # deep-think subagent
    deep = c.post(f"/api/approvals/{pid}/jury/deep-think", json={"question": "What resources support this?" }).json()
    assert deep["artefact_id"]


def test_process_mutation_meta_gate():
    # Protect canonical YAML — apply-edit writes to processes/<id>.yaml in the repo.
    from pathlib import Path as _P
    _yaml_path = _P("processes/research-to-product.yaml"); _backup = _yaml_path.read_text(encoding="utf-8")
    try:
        _run_process_mutation_meta_gate()
    finally:
        _yaml_path.write_text(_backup, encoding="utf-8")


def _run_process_mutation_meta_gate():
    c = _client()
    # Fetch existing process
    proc = c.get("/api/processes/research-to-product").json()
    old_ver = proc["version"]
    # bump version deterministically to avoid clashing with prior test's on-disk mutation
    import time
    new_ver = f"9.9.{int(time.time()) % 100000}"
    proc["version"] = new_ver
    proc["display_name"] = proc["display_name"] + " (edited)"
    # Propose edit
    r = c.post("/api/processes/research-to-product/propose-edit", json={"yaml_content": yaml.safe_dump(proc), "reason": "test edit"})
    assert r.status_code == 200
    pid = r.json()["proposal_id"]
    diff_aid = r.json()["diff_artefact_id"]
    assert pid and diff_aid
    # Need jury+approve before apply (management gate)
    c.post(f"/api/approvals/{pid}/jury", json={})
    c.post(f"/api/approvals/{pid}/approve", json={"decided_by": "chairman", "reason": "approve edit"})
    # Apply
    r2 = c.post(f"/api/processes/research-to-product/apply-edit/{pid}", json={})
    assert r2.status_code == 200
    # Verify version bump
    proc2 = c.get("/api/processes/research-to-product").json()
    assert proc2["version"] == new_ver
