"""
FastAPI console — the human-in-the-loop surface.

Run:
  uvicorn companai.console.api:app --reload --port 8000
  # or
  python -m companai.console.api

Endpoints mirror the plan's §3.6 + 3.10 HITL queue: REST + WS, plus HTML debug page.
No external auth for 8h slice — 4-tier RBAC is checked via `X-Role` header if present,
defaulting to `chairman` (full capability).
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect, Header, Query, Body
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from ..app import get_app_state

logger = logging.getLogger("companai.console.api")

app = FastAPI(
    title="CompanAI Console",
    version="0.1.0",
    description="Process-native AI company OS — approvals, artefacts, meetings, sessions",
)

# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------

class CreateRunRequest(BaseModel):
    session_id: Optional[str] = None
    initiator: Optional[str] = "human"
    run_context: Optional[Dict[str, Any]] = None

class SteerRequest(BaseModel):
    instruction: str
    actor: str = "human"

class ProposalRequest(BaseModel):
    confidence: float = Field(default=0.9, ge=0.0, le=1.0)
    extra_context: Optional[Dict[str, Any]] = None

class DecideRequest(BaseModel):
    decided_by: str = "human"
    reason: str = ""
    amended_payload: Optional[Dict[str, Any]] = None

class ScheduleMeetingRequest(BaseModel):
    agenda_md: str
    participants: List[str]
    created_by: str = "human"
    linked_session_id: Optional[str] = None
    linked_process_id: Optional[str] = None
    linked_stage_id: Optional[str] = None
    scheduled_at: Optional[float] = None

class TranscriptRequest(BaseModel):
    speaker: str = "human"
    text: str

class ArtefactRequest(BaseModel):
    kind: str = "markdown"
    title: Optional[str] = None
    content: str
    step_id: Optional[str] = None
    created_by: Optional[str] = "human"

class KnowledgePutRequest(BaseModel):
    title: str
    content: str
    kind: str = "finding"
    process_id: Optional[str] = None
    stage_id: Optional[str] = None
    session_id: Optional[str] = None
    created_by: str = "human"
    tags: Optional[List[str]] = None

class CreateProjectRequest(BaseModel):
    id: str = Field(description="kebab-case project id")
    display_name: str
    description: Optional[str] = None
    process_ids: List[str] = Field(default_factory=list)

class CreatePersonaRequest(BaseModel):
    role: str
    project_id: str
    character_id: str = Field(description="e.g. 'dr-aris-2' — unique per role×project")
    display_name: Optional[str] = None
    seniority: int = Field(default=1, ge=1, le=5, description="1=junior, 5=staff/senior")
    model: Optional[str] = None

class JuryAskRequest(BaseModel):
    from_instance_id: Optional[str] = Field(default=None, description="Who asks — persona instance id or 'human'")
    to_role: Optional[str] = Field(default=None, description="Role to answer — if omitted, jury synthesis answers")
    question: str = Field(description="Short, one-point question; system prompt enforces brevity")
    spawn_visual: bool = Field(default=False, description="If true, also spawn a worker subagent to build a visual artefact")

class ProcessEditRequest(BaseModel):
    yaml_content: str = Field(description="Full new YAML for process (version must bump)")
    reason: str = Field(description="Why change; becomes diff artefact title")

class InstanceMemoryRequest(BaseModel):
    title: str
    content: str
    kind: str = "finding"
    tags: Optional[List[str]] = None

# ---------------------------------------------------------------------------
# Lazy AppState (avoid import-time FS)
# ---------------------------------------------------------------------------

def state():  # type: ignore
    return get_app_state()

# ---------------------------------------------------------------------------
# Helpers — capability check (4-tier stub)
# ---------------------------------------------------------------------------

ROLE_CAPS: Dict[str, set] = {
    "chairman": {"*"},
    "manager": {"process:run", "decision:approve", "meeting:schedule", "knowledge:read", "artefact:read"},
    "specialist": {"knowledge:read", "artefact:read", "process:run"},
    "viewer": {"knowledge:read", "artefact:read"},
}

def require_cap(role: Optional[str], cap: str) -> None:
    if role is None:
        return  # anonymous → allow in dev
    role = role.lower()
    caps = ROLE_CAPS.get(role)
    if caps is None:
        raise HTTPException(status_code=403, detail=f"Unknown role {role!r}")
    if "*" in caps or cap in caps:
        return
    raise HTTPException(status_code=403, detail=f"Role {role!r} lacks capability {cap!r}")

# ---------------------------------------------------------------------------
# HTML debug home
# ---------------------------------------------------------------------------

HOME_HTML = """<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<title>CompanAI Console</title>
<style>
body{font-family:system-ui, sans-serif; max-width:1100px; margin:1.5rem auto; padding:0 1rem; line-height:1.5}
header{border-bottom:2px solid #111; padding-bottom:.5rem; margin-bottom:1rem}
h1{margin:0; font-size:1.7rem}
h2{margin-top:1.4rem; border-bottom:1px solid #ddd; padding-bottom:.2rem}
pre{background:#f6f6f6; padding:.6rem; overflow:auto; border-radius:6px}
a{color:#0645ad}
table{border-collapse:collapse; width:100%; margin:.5rem 0}
th,td{border:1px solid #ddd; padding:.4rem; text-align:left}
th{background:#f0f0f0}
.badge{display:inline-block; padding:.1rem .4rem; border-radius:.3rem; font-size:.8rem; color:white}
.badge-pending{background:#e67e22}
.badge-approved{background:#27ae60}
.badge-rejected{background:#c0392b}
</style>
</head>
<body>
<header>
<h1>CompanAI Console <span style="font-weight:normal; font-size:1rem; color:#666">v0.1.0 — process-native company OS</span></h1>
<div><em>Live at <span id="now"></span> • <a href="/docs">/docs (Swagger)</a> • <a href="/metrics">/metrics</a> • WS: <code>ws://host:8000/ws/{session_id}</code></em></div>
</header>

<div id="state">loading…</div>

<script>
async function refresh(){
  const r = await fetch('/api/state');
  const s = await r.json();
  document.getElementById('state').innerHTML = `
    <h2>App State</h2>
    <pre>${JSON.stringify(s,null,2)}</pre>
    <h2>Quick actions</h2>
    <ul>
      <li><code>POST /api/processes/{'{id}'}/runs</code> to start a run (try <code>research-to-product</code>)</li>
      <li><code>GET /api/approvals/pending</code> → <code>POST /api/approvals/{'{id}'}/approve</code></li>
      <li><code>POST /api/meetings</code> with <code>{"agenda_md":"Q2 roadmap","participants":["scientific","business"]}</code></li>
      <li><code>GET /api/artefacts</code> • <code>GET /api/sessions/{'{sid}'}/replay</code></li>
    </ul>
    <h2>Useful curls</h2>
    <pre>curl -s http://localhost:8000/api/state | jq
curl -s http://localhost:8000/api/processes | jq
curl -s -X POST http://localhost:8000/api/processes/research-to-product/runs -H 'Content-Type: application/json' -d '{"initiator":"human"}' | jq
curl -s http://localhost:8000/api/approvals/pending | jq
</pre>
  `;
}
setInterval(()=>{ document.getElementById('now').textContent=new Date().toLocaleString(); }, 1000);
refresh(); setInterval(refresh, 3000);
</script>
</body>
</html>
"""

@app.get("/", response_class=HTMLResponse)
def home() -> str:
    # If frontend built, redirect hint to /ui
    dist = Path(__file__).resolve().parents[2] / "frontend" / "dist" / "index.html"
    extra = f'<div style="margin:.6rem 0;padding:.6rem;background:#eef2ff;border:1px solid #c7d7fe;border-radius:8px"><b>New UI:</b> <a href="/ui/">Open Process Chain console → /ui/</a> (React + mermaid, gate inspector, jury, budget)</div>' if dist.exists() else ''
    return HOME_HTML.replace('<div id="state">loading…</div>', extra + '<div id="state">loading…</div>')

# Mount React UI at /ui if built — serves harness-native panel (harness client ui-companai stub mirrors this)
_ui_dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if _ui_dist.exists():
    # Use html=True so /ui/ returns index.html, and /ui/assets/* are served
    app.mount("/ui", StaticFiles(directory=str(_ui_dist), html=True), name="ui")

@app.get("/api/state")
def api_state() -> Dict[str, Any]:
    st = state()
    return {"ok": True, "ts": time.time(), **st.to_dict()}

# ---------------------------------------------------------------------------
# Processes
# ---------------------------------------------------------------------------

@app.get("/api/processes")
def list_processes() -> List[Dict[str, Any]]:
    st = state()
    return [p.model_dump() for p in st.process_registry.list()]

@app.get("/api/processes/{process_id}")
def get_process(process_id: str) -> Dict[str, Any]:
    st = state()
    p = st.process_registry.get(process_id)
    return p.model_dump()

@app.get("/api/processes/{process_id}/overview", response_class=PlainTextResponse)
def process_overview(process_id: str) -> str:
    st = state()
    p = st.process_registry.get(process_id)
    return p.to_management_overview()

@app.get("/api/processes/{process_id}/stages/{stage_id}/card", response_class=PlainTextResponse)
def stage_card(process_id: str, stage_id: str) -> str:
    st = state()
    p = st.process_registry.get(process_id)
    s = p.get_stage(stage_id)
    return s.render_management_card()

@app.post("/api/processes/load")
def load_process_yaml(path: str = Body(..., embed=True)) -> Dict[str, Any]:
    st = state()
    p = st.process_registry.load_yaml(path)
    return {"ok": True, "process": p.model_dump()}

@app.get("/api/runs")
def list_runs(process_id: Optional[str] = Query(default=None)) -> List[Dict[str, Any]]:
    st = state()
    return [r.model_dump() for r in st.process_registry.list_runs(process_id=process_id)]

@app.get("/api/runs/{run_id}")
def get_run(run_id: str) -> Dict[str, Any]:
    st = state()
    r = st.process_registry.get_run(run_id)
    proc = st.process_registry.get(r.process_id)
    stage = proc.get_stage(r.current_stage_id) if r.current_stage_id else None
    return {**r.model_dump(), "current_stage": stage.model_dump() if stage else None, "management_card": stage.render_management_card() if stage else ""}

@app.post("/api/processes/{process_id}/runs")
def create_run(process_id: str, req: CreateRunRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_cap(x_role, "process:run")
    st = state()
    run = st.process_engine.create_and_start(process_id, session_id=req.session_id, initiator=req.initiator, run_context=req.run_context or {})
    return run.model_dump()

@app.post("/api/runs/{run_id}/steps/execute")
def execute_steps(run_id: str) -> Dict[str, Any]:
    st = state()
    try:
        arts = st.process_engine.execute_current_stage_steps(run_id)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    run = st.process_registry.get_run(run_id)
    return {"run": run.model_dump(), "artefact_ids": arts, "artefacts": [st.artefact_store.get(a).model_dump() for a in arts]}

@app.post("/api/runs/{run_id}/gate/propose")
def propose_gate(run_id: str, req: ProposalRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    st = state()
    # Any role may propose; gate decides who approves
    try:
        prop = st.process_engine.propose_gate(run_id, confidence=req.confidence, extra_context=req.extra_context or {})
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    if prop is None:
        # auto-advanced (no gate)
        run = st.process_registry.get_run(run_id)
        return {"auto_advanced": True, "run": run.model_dump(), "proposal": None}
    return {"proposal": prop.model_dump(), "management_snapshot": prop.management_snapshot()}

@app.post("/api/runs/{run_id}/steer")
def steer_run(run_id: str, req: SteerRequest) -> Dict[str, Any]:
    st = state()
    try:
        run = st.process_engine.steer(run_id, instruction=req.instruction, actor=req.actor)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    return run.model_dump()

@app.post("/api/runs/{run_id}/interrupt")
def interrupt_run(run_id: str, reason: str = Body(default="human_interrupt", embed=True)) -> Dict[str, Any]:
    st = state()
    run = st.process_engine.interrupt(run_id, reason=reason)
    return run.model_dump()

@app.post("/api/runs/{run_id}/resume")
def resume_run(run_id: str, actor: str = Body(default="human", embed=True)) -> Dict[str, Any]:
    st = state()
    try:
        run = st.process_engine.resume(run_id, actor=actor)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    return run.model_dump()

# ---------------------------------------------------------------------------
# Approvals / Decision chain
# ---------------------------------------------------------------------------

@app.get("/api/approvals/pending")
def approvals_pending() -> List[Dict[str, Any]]:
    st = state()
    return [p.model_dump() for p in st.decision_chain.pending()]

@app.get("/api/approvals/{proposal_id}")
def get_proposal(proposal_id: str) -> Dict[str, Any]:
    st = state()
    p = st.decision_chain.get_proposal(proposal_id)
    if p is None:
        raise HTTPException(status_code=404, detail="proposal not found (already resolved?)")
    # Also attach gate pack + management card
    proc = None
    stage = None
    pack = ""
    card = ""
    try:
        proc = st.process_registry.get(p.process_id)
        stage = proc.get_stage(p.stage_id)
        card = stage.render_management_card()
        pack = st.artefact_store.render_gate_pack(p.process_id, p.stage_id, session_id=p.session_id)
    except Exception:
        pass
    return {**p.model_dump(), "management_card": card, "artefact_pack": pack, "proposal_hash": p.prompt_hash}

@app.post("/api/approvals/{proposal_id}/approve")
def approve(proposal_id: str, req: DecideRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_cap(x_role, "decision:approve")
    st = state()
    try:
        rec = st.decision_chain.decide(proposal_id, outcome="approved", decided_by=req.decided_by, reason=req.reason)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    return rec.model_dump()

@app.post("/api/approvals/{proposal_id}/reject")
def reject(proposal_id: str, req: DecideRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_cap(x_role, "decision:approve")
    st = state()
    try:
        rec = st.decision_chain.decide(proposal_id, outcome="rejected", decided_by=req.decided_by, reason=req.reason)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    return rec.model_dump()

@app.post("/api/approvals/{proposal_id}/amend")
def amend(proposal_id: str, req: DecideRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_cap(x_role, "decision:approve")
    if not req.amended_payload:
        raise HTTPException(status_code=400, detail="amended_payload required for amend")
    st = state()
    try:
        rec = st.decision_chain.decide(proposal_id, outcome="amended", decided_by=req.decided_by, reason=req.reason, amended_payload=req.amended_payload)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    return rec.model_dump()

@app.post("/api/approvals/{proposal_id}/jury")
def run_jury(proposal_id: str, roles: Optional[List[str]] = Body(default=None, embed=True), notes: str = Body(default="", embed=True)) -> Dict[str, Any]:
    st = state()
    try:
        out = st.decision_chain.run_jury(proposal_id, specialist_roles=roles, synthesis_notes=notes)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=409, detail=str(e))
    return out

@app.post("/api/approvals/tick")
def tick() -> Dict[str, Any]:
    st = state()
    acts = st.decision_chain.tick()
    return {"actions": acts, "pending": st.approval_queue.pending_count()}

@app.get("/api/decisions")
def list_decisions(session_id: Optional[str] = Query(default=None)) -> List[Dict[str, Any]]:
    st = state()
    recs = st.decision_log.by_session(session_id) if session_id else st.decision_log.all()
    return [r.model_dump() for r in recs]

@app.get("/api/decisions/metrics")
def decision_metrics() -> Dict[str, Any]:
    st = state()
    return st.decision_log.governance_metrics()

@app.get("/api/decisions/verify")
def verify_decisions() -> Dict[str, Any]:
    st = state()
    ok, msg = st.decision_log.verify()
    return {"ok": ok, "msg": msg, "head_hash": st.decision_log._head_hash}

# ---------------------------------------------------------------------------
# Artefacts
# ---------------------------------------------------------------------------

@app.get("/api/artefacts")
def list_artefacts(process_id: Optional[str] = Query(default=None), stage_id: Optional[str] = Query(default=None), session_id: Optional[str] = Query(default=None)) -> List[Dict[str, Any]]:
    st = state()
    return [a.model_dump() for a in st.artefact_store.list(process_id=process_id, stage_id=stage_id, session_id=session_id)]

@app.get("/api/artefacts/{artefact_id}")
def get_artefact(artefact_id: str) -> Dict[str, Any]:
    st = state()
    return st.artefact_store.get(artefact_id).model_dump()

@app.post("/api/runs/{run_id}/artefacts")
def post_artefact(run_id: str, req: ArtefactRequest) -> Dict[str, Any]:
    st = state()
    run = st.process_registry.get_run(run_id)
    art = st.artefact_store.publish(
        process_id=run.process_id,
        stage_id=run.current_stage_id or "unknown",
        session_id=run.session_id,
        kind=req.kind,  # type: ignore
        content=req.content,
        title=req.title,
        step_id=req.step_id,
        created_by=req.created_by,
        run_id=run_id,
    )
    # attach to run
    run.artefact_ids.append(art.id)
    st.process_registry.update_run(run)
    return art.model_dump()

@app.get("/api/artefacts/pack/{process_id}/{stage_id}")
def artefact_pack(process_id: str, stage_id: str, session_id: Optional[str] = Query(default=None)) -> PlainTextResponse:
    st = state()
    pack = st.artefact_store.render_gate_pack(process_id, stage_id, session_id=session_id)
    return PlainTextResponse(pack)

# ---------------------------------------------------------------------------
# Knowledge
# ---------------------------------------------------------------------------

@app.post("/api/knowledge")
def knowledge_put(req: KnowledgePutRequest) -> Dict[str, Any]:
    st = state()
    try:
        item = st.knowledge.put(
            title=req.title,
            content=req.content,
            kind=req.kind,
            process_id=req.process_id,
            stage_id=req.stage_id,
            session_id=req.session_id,
            created_by=req.created_by,
            tags=req.tags,
        )
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(e))
    return {"id": item.id, "title": item.title, "kind": item.kind}

@app.get("/api/knowledge/search")
def knowledge_search(q: str = Query(...), top_k: int = 5, kind: Optional[str] = None) -> List[Dict[str, Any]]:
    st = state()
    return st.knowledge.search(q, top_k=top_k, kind=kind)

@app.get("/api/knowledge")
def list_knowledge(kind: Optional[str] = None, process_id: Optional[str] = None) -> List[Dict[str, Any]]:
    st = state()
    items = st.knowledge.list(kind=kind, process_id=process_id)
    return [{"id": x.id, "title": x.title, "kind": x.kind, "process_id": x.process_id, "stage_id": x.stage_id, "created_by": x.created_by, "content": x.content[:400]} for x in items]

# ---------------------------------------------------------------------------
# Budget
# ---------------------------------------------------------------------------

@app.get("/api/budget")
def budget_snapshot() -> Dict[str, Any]:
    st = state()
    return st.budget.snapshot()

@app.get("/api/budget/report", response_class=PlainTextResponse)
def budget_report() -> str:
    st = state()
    return st.budget.report_for_management()

@app.post("/api/budget/set")
def set_budget(usd: float = Body(..., embed=True)) -> Dict[str, Any]:
    st = state()
    st.budget.set_budget(usd)
    return st.budget.snapshot()

# ---------------------------------------------------------------------------
# Meetings
# ---------------------------------------------------------------------------

@app.post("/api/meetings")
def create_meeting(req: ScheduleMeetingRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    require_cap(x_role or "chairman", "meeting:schedule")
    st = state()
    m = st.meeting_scheduler.schedule(
        agenda_md=req.agenda_md,
        participants=req.participants,
        created_by=req.created_by,
        linked_session_id=req.linked_session_id,
        linked_process_id=req.linked_process_id,
        linked_stage_id=req.linked_stage_id,
        scheduled_at=req.scheduled_at,
    )
    return m.model_dump()

@app.get("/api/meetings")
def list_meetings(status: Optional[str] = Query(default=None)) -> List[Dict[str, Any]]:
    st = state()
    return [m.model_dump() for m in st.meeting_scheduler.list(status=status)]  # type: ignore

@app.get("/api/meetings/{meeting_id}")
def get_meeting(meeting_id: str) -> Dict[str, Any]:
    st = state()
    return st.meeting_scheduler.get(meeting_id).model_dump()  # type: ignore

@app.get("/api/meetings/{meeting_id}/deck", response_class=PlainTextResponse)
def get_deck(meeting_id: str) -> str:
    st = state()
    m = st.meeting_scheduler.get(meeting_id)
    if not m.deck_markdown:
        raise HTTPException(status_code=404, detail="deck not ready")
    return m.deck_markdown  # type: ignore

@app.get("/api/meetings/{meeting_id}/deck.html", response_class=HTMLResponse)
def get_deck_html(meeting_id: str) -> str:
    st = state()
    m = st.meeting_scheduler.get(meeting_id)
    if not m.deck_markdown:
        raise HTTPException(status_code=404, detail="deck not ready")
    return st.meeting_scheduler.presenter.build_html(m.deck_markdown, title=f"Meeting {meeting_id} deck")

@app.post("/api/meetings/{meeting_id}/live")
def meeting_live(meeting_id: str) -> Dict[str, Any]:
    st = state()
    m = st.meeting_scheduler.start_live(meeting_id)
    return m.model_dump()

@app.post("/api/meetings/{meeting_id}/transcript")
def append_transcript(meeting_id: str, req: TranscriptRequest) -> Dict[str, Any]:
    st = state()
    m = st.meeting_scheduler.append_transcript(meeting_id, speaker=req.speaker, text=req.text)
    return m.model_dump()

@app.post("/api/meetings/{meeting_id}/close")
def close_meeting(meeting_id: str, auto_write: bool = Query(default=False)) -> Dict[str, Any]:
    st = state()
    # Set auto_write on processor if needed
    if auto_write:
        st.guideline_processor.guidelines_dir = st.guideline_processor.guidelines_dir  # keep
    m = st.meeting_scheduler.close(meeting_id, transcriber=st.transcriber, guideline_processor=st.guideline_processor)
    if auto_write and m.guideline_deltas:
        st.guideline_processor._write_deltas(m, m.guideline_deltas)  # type: ignore
    return m.model_dump()

@app.get("/api/meetings/{meeting_id}/deltas")
def meeting_deltas(meeting_id: str) -> List[Dict[str, Any]]:
    st = state()
    m = st.meeting_scheduler.get(meeting_id)
    return m.guideline_deltas  # type: ignore

# ---------------------------------------------------------------------------
# Sessions & replay
# ---------------------------------------------------------------------------

@app.get("/api/sessions/{session_id}")
def get_session(session_id: str) -> Dict[str, Any]:
    st = state()
    evs = st.sessions.events(session_id)
    if not evs:
        raise HTTPException(status_code=404, detail="session not found")
    return st.sessions.snapshot(session_id)

@app.get("/api/sessions/{session_id}/replay", response_class=PlainTextResponse)
def replay_session(session_id: str) -> str:
    st = state()
    evs = st.sessions.events(session_id)
    if not evs:
        raise HTTPException(status_code=404, detail="session not found")
    return st.sessions.replay_prompt(session_id)

@app.get("/api/sessions/{session_id}/verify")
def verify_session(session_id: str) -> Dict[str, Any]:
    st = state()
    ok, msg = st.sessions.verify(session_id)
    return {"ok": ok, "msg": msg}

@app.get("/api/sessions")
def list_sessions() -> List[str]:
    st = state()
    return st.sessions.persistence.list_sessions()  # type: ignore

# ---------------------------------------------------------------------------
# Specialists
# ---------------------------------------------------------------------------

@app.get("/api/specialists")
def list_specialists() -> Dict[str, Any]:
    st = state()
    return st.specialist_registry.to_dict()  # type: ignore

@app.get("/api/specialists/{role}")
def get_specialist(role: str) -> Dict[str, Any]:
    st = state()
    try:
        spec = st.specialist_registry.get(role)
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return {**spec.to_dict(), "prompt_preview": spec.prompt_text()[:800]}  # type: ignore

@app.post("/api/specialists/{role}/refresh")
def refresh_specialist(role: str, guidelines_dir: str = Body(default="guidelines", embed=True)) -> Dict[str, Any]:
    st = state()
    try:
        spec = st.specialist_registry.get(role)
        spec.refresh_guidelines(guidelines_dir)  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return {"ok": True, "role": role}

@app.post("/api/specialists/refresh-all")
def refresh_all() -> Dict[str, Any]:
    st = state()
    st.specialist_registry.refresh_all_guidelines()  # type: ignore
    return {"ok": True}

# ---------------------------------------------------------------------------
# Projects & Persona Instances (Q1)
# ---------------------------------------------------------------------------

@app.get("/api/projects")
def list_projects() -> List[Dict[str, Any]]:
    st = state()
    return [p.model_dump() for p in st.persona_store.projects.list()]  # type: ignore

@app.post("/api/projects")
def create_project(req: CreateProjectRequest) -> Dict[str, Any]:
    st = state()
    from ..specialists.instance import Project

    try:
        p = st.persona_store.create_project(Project(id=req.id, display_name=req.display_name, description=req.description, process_ids=req.process_ids))  # type: ignore
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return p.model_dump()

@app.get("/api/projects/{project_id}")
def get_project(project_id: str) -> Dict[str, Any]:
    st = state()
    try:
        return st.persona_store.projects.get(project_id).model_dump()  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))

@app.get("/api/personas")
def list_personas(project_id: Optional[str] = Query(default=None), role: Optional[str] = Query(default=None)) -> List[Dict[str, Any]]:
    st = state()
    return [p.model_dump() for p in st.persona_store.list(project_id=project_id, role=role)]  # type: ignore

@app.post("/api/personas")
def create_persona(req: CreatePersonaRequest) -> Dict[str, Any]:
    st = state()
    try:
        inst = st.persona_store.create_instance(req.role, req.project_id, req.character_id, display_name=req.display_name, seniority=req.seniority, model=req.model)  # type: ignore
    except (ValueError, KeyError) as e:
        raise HTTPException(status_code=409, detail=str(e))
    return inst.model_dump()

@app.get("/api/personas/{instance_id}")
def get_persona(instance_id: str) -> Dict[str, Any]:
    st = state()
    try:
        return st.persona_store.get(instance_id).model_dump()  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))

@app.get("/api/personas/{instance_id}/memory")
def persona_memory(instance_id: str, query: Optional[str] = Query(default=None), top_k: int = Query(default=5)) -> Dict[str, Any]:
    st = state()
    try:
        inst = st.persona_store.get(instance_id)  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    if query:
        hits = st.persona_store.recall(instance_id, query, top_k=top_k)  # type: ignore
        return {"instance": inst.model_dump(), "recall": hits}
    # No query — return shared pool + instance stats
    pool = st.persona_store._shared.get(inst.role)  # type: ignore
    return {"instance": inst.model_dump(), "shared_pool": pool.model_dump() if pool else None, "instance_memory_count": inst.instance_memory_count}

@app.post("/api/personas/{instance_id}/memory")
def persona_remember(instance_id: str, req: InstanceMemoryRequest) -> Dict[str, Any]:
    st = state()
    try:
        item = st.persona_store.remember_instance(instance_id, req.title, req.content, kind=req.kind, tags=req.tags)  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return {"id": getattr(item, "id", None), "title": req.title}

@app.post("/api/personas/{instance_id}/promote")
def persona_promote(instance_id: str, knowledge_item_id: str = Body(..., embed=True), promoted_by: str = Body(default="management", embed=True)) -> Dict[str, Any]:
    st = state()
    try:
        entry = st.persona_store.promote_to_shared(instance_id, knowledge_item_id, promoted_by=promoted_by)  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return entry

@app.get("/api/personas/{instance_id}/peers")
def persona_peers(instance_id: str) -> List[Dict[str, Any]]:
    st = state()
    try:
        peers = st.persona_store.interaction_partners(instance_id)  # type: ignore
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return [p.model_dump() for p in peers]

# ---------------------------------------------------------------------------
# Budget per-stage / per-artefact (Q7)
# ---------------------------------------------------------------------------

@app.get("/api/runs/{run_id}/budget")
def run_budget(run_id: str) -> Dict[str, Any]:
    st = state()
    run = st.process_registry.get_run(run_id)
    total = sum(run.stage_cost_usd.values())  # type: ignore
    return {
        "run_id": run.id,
        "process_id": run.process_id,
        "stage_cost_usd": run.stage_cost_usd,  # type: ignore
        "artefact_cost_usd": run.artefact_cost_usd,  # type: ignore
        "total_stage_cost_usd": round(total, 6),
        "global_budget": st.budget.snapshot(),
    }

@app.get("/api/runs/{run_id}/artefacts/costed")
def run_costed_artefacts(run_id: str) -> List[Dict[str, Any]]:
    st = state()
    run = st.process_registry.get_run(run_id)
    arts = st.artefact_store.list(session_id=run.session_id)  # type: ignore
    return [{**a.model_dump(), "run_cost": run.artefact_cost_usd.get(a.id)} for a in arts]  # type: ignore

# ---------------------------------------------------------------------------
# Gate requirements inspection (Q3)
# ---------------------------------------------------------------------------

@app.get("/api/runs/{run_id}/gate/requires")
def gate_requires(run_id: str) -> Dict[str, Any]:
    st = state()
    run = st.process_registry.get_run(run_id)
    stage = st.process_engine.current_stage(run)
    if not stage:
        raise HTTPException(status_code=404, detail="no current stage (completed?)")
    evaled = st.process_engine._evaluate_gate_requires(stage, run)  # type: ignore
    return {"stage_id": stage.id, "gate_type": stage.gate.type.value, "requires": evaled, "blocking_missing": [r for r in evaled if r["blocking"] and not r["satisfied"]]}

# ---------------------------------------------------------------------------
# Interactive jury (Q4/Q6 short answers, worker subagents)
# ---------------------------------------------------------------------------

@app.post("/api/approvals/{proposal_id}/jury/ask")
def jury_ask(proposal_id: str, req: JuryAskRequest) -> Dict[str, Any]:
    """
    Jury member (or human) asks a one-point question during gate deliberation.
    System prompt enforces: answer short, precise, one point + hint at others.
    If spawn_visual, a worker subagent is spawned to build a visual artefact while the fast answer returns.
    """
    st = state()
    prop = st.decision_chain.get_proposal(proposal_id)
    if not prop:
        raise HTTPException(status_code=404, detail="proposal not found")
    # Resolve responder: specific role or synthesis
    if req.to_role:
        try:
            spec = st.specialist_registry.get(req.to_role)  # type: ignore
            # Simulate short answer: specialist advise-style, capped to 2 sentences
            raw = spec.advise(prop)  # type: ignore
            short = raw.get("rationale", "")[:320]
            # Enforce brevity hint
            if len(short) > 320:
                short = short[:317] + "..."
            answer = f"[{req.to_role}] {short} — (one point; other facets: budget/market/tests — ask follow-up for detail)"
        except KeyError as e:
            raise HTTPException(status_code=404, detail=str(e))
    else:
        # Use jury synthesis as responder
        jury = st.decision_chain.run_jury(proposal_id) if not prop.payload.get("_jury") else {"synthesis": prop.payload["_jury"]["synthesis"], "votes": prop.payload["_jury"]["votes"]}  # type: ignore
        answer = jury["synthesis"]["rationale"][:320]  # type: ignore

    artefact_id = None
    if req.spawn_visual:
        # Spawn visual worker artefact (stub) — non-blocking
        try:
            kind, content = st.artefact_store._mem and ("markdown", f"# Visual for: {req.question}\n\n*Worker subagent stub — would be a plot/table/mermaid in full LLM run.*") or ("markdown", "visual")  # type: ignore
            # Use ArtefactStore publish directly
            art = st.artefact_store.publish(  # type: ignore
                process_id=prop.process_id,
                stage_id=prop.stage_id,
                session_id=prop.session_id,
                kind="markdown",
                content=f"# Worker visual — {req.question}\n\n{answer}\n\n*Spawned by jury while main answer returned instantly (Q4). Real worker would call matplotlib/mermaid.*",
                title=f"Jury visual: {req.question[:40]}",
                created_by=req.to_role or "jury",
                process_version=prop.payload.get("process_version") or prop.payload.get("gate", {}).get("process_version"),
                participants=[{"instance_id": req.from_instance_id or "human", "role": req.from_instance_id or "human"}] if req.from_instance_id else [],
            )
            artefact_id = art.id
        except Exception as e:  # noqa: BLE001
            artefact_id = f"error: {e}"

    # Log to session transcript for gate audit
    st.sessions.append(prop.session_id, st.sessions.persistence.__class__.__name__ and "companai/jury:ask" or "companai/jury:ask", payload={"proposal_id": proposal_id, "from": req.from_instance_id, "to": req.to_role, "question": req.question, "answer": answer, "visual_artefact_id": artefact_id}, actor=req.from_instance_id or "human")  # type: ignore
    # Fallback: also append as a real SessionEvent type we support
    try:
        from ..core.session import SessionEventType

        st.sessions.append(prop.session_id, SessionEventType.CONTEXT_INJECTION, payload={"jury_ask": req.question, "answer": answer}, actor=req.from_instance_id or "jury")  # type: ignore
    except Exception:
        pass

    return {"answer": answer, "visual_artefact_id": artefact_id, "question": req.question, "to": req.to_role or "jury"}

@app.post("/api/approvals/{proposal_id}/jury/deep-think")
def jury_deep_think(proposal_id: str, question: str = Body(..., embed=True), persona_instance_id: Optional[str] = Body(default=None, embed=True)) -> Dict[str, Any]:
    """
    Spawn a deep-think subagent that goes through resources and compiles findings.
    Returns a stub finding pack immediately; real would be async with follow-up artefact.
    """
    st = state()
    prop = st.decision_chain.get_proposal(proposal_id)
    if not prop:
        raise HTTPException(status_code=404, detail="proposal not found")
    # Gather project hits if persona available
    findings = []
    if persona_instance_id:
        try:
            recall = st.persona_store.recall(persona_instance_id, question, top_k=3)  # type: ignore
            findings = recall
        except Exception:
            pass
    # and global knowledge hits
    global_hits = st.knowledge.search(question, top_k=3) if hasattr(st.knowledge, "search") else []  # type: ignore
    summary = f"Deep-think pack for: '{question[:120]}' — {len(global_hits)} global hits, {sum(len(v) for v in findings.values()) if isinstance(findings, dict) else 0} persona hits. (Real subagent would synthesize resources in background.)"
    art = st.artefact_store.publish(  # type: ignore
        process_id=prop.process_id,
        stage_id=prop.stage_id,
        session_id=prop.session_id,
        kind="markdown",
        content=f"# Deep-think: {question}\n\n{summary}\n\n## Global hits\n{global_hits[:1]}\n\n## Persona hits\n{findings}\n",
        title=f"Deep-think: {question[:40]}",
        created_by=persona_instance_id or "deep-think",
        participants=[{"instance_id": persona_instance_id or "system", "role": "deep-think"}] if persona_instance_id else [],
    )
    return {"summary": summary, "artefact_id": art.id, "findings": {"global": global_hits, "persona": findings}}

# ---------------------------------------------------------------------------
# Process mutation meta-gate (Q6 — git versioned, management gate)
# ---------------------------------------------------------------------------

@app.post("/api/processes/{process_id}/propose-edit")
def propose_process_edit(process_id: str, req: ProcessEditRequest, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    """
    Agents (or human sudo) propose a process edit. Requires management gate.
    Produces a diff artefact + proposal; apply only after jury+management approve.
    Human chairman (sudo) may bypass via X-Role: chairman + bypass header.
    """
    st = state()
    # Validate YAML parses + version bump
    import yaml

    existing = st.process_registry.get(process_id)
    try:
        new_data = yaml.safe_load(req.yaml_content)
        from ..process.models import Process

        new_proc = Process.model_validate(new_data)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"Invalid YAML/Process: {e}")
    if new_proc.id != process_id:
        raise HTTPException(status_code=400, detail=f"Edited process id {new_proc.id!r} != URL {process_id!r}")
    if new_proc.version == existing.version:
        raise HTTPException(status_code=400, detail=f"Version must bump from {existing.version!r}; got {new_proc.version!r}")
    # Build git-style diff text (simple unified diff of yaml dumps)
    import difflib

    old_yaml = yaml.safe_dump(existing.model_dump(mode="json"), sort_keys=False)
    new_yaml = yaml.safe_dump(new_proc.model_dump(mode="json"), sort_keys=False)
    diff_lines = list(difflib.unified_diff(old_yaml.splitlines(), new_yaml.splitlines(), fromfile=f"{process_id}@{existing.version}", tofile=f"{process_id}@{new_proc.version}", lineterm=""))
    diff_text = "\n".join(diff_lines)[:12000] or "(no diff — only version bump?)"
    # Publish diff artefact (always, for audit)
    art = st.artefact_store.publish(  # type: ignore
        process_id=process_id,
        stage_id="meta-edit",
        session_id=f"process-edit-{process_id}",
        kind="markdown",
        content=f"# Process edit proposal — {process_id} {existing.version} → {new_proc.version}\n\n**Reason:** {req.reason}\n\n```diff\n{diff_text}\n```\n\n*Diff artefact — undo via `git checkout` or by re-applying prior YAML version.*",
        title=f"Diff {process_id} {existing.version}→{new_proc.version}",
        created_by=x_role or "human",
        process_version=new_proc.version,
        participants=[{"instance_id": x_role or "human", "role": x_role or "human"}],
    )
    # Create management-grade proposal for the edit (jury = business+management)
    payload = {
        "process_id": process_id,
        "stage_id": "meta-edit",
        "management_card": f"# Process edit — {process_id} {existing.version}→{new_proc.version}\n\n**Reason:** {req.reason}\n\n**Diff artefact:** {art.id}\n\n**New YAML preview:**\n```yaml\n{req.yaml_content[:4000]}\n```",
        "artefact_ids": [art.id],
        "gate": {"type": "management", "jury": ["business", "management"], "reviewers": ["management"], "sla_seconds": 7200, "escalation": "escalate"},
        "new_yaml": req.yaml_content,
        "new_process": new_proc.model_dump(),
        "old_version": existing.version,
        "new_version": new_proc.version,
        "diff_artefact_id": art.id,
    }
    # Use a synthetic session for the meta-gate so it appears in decisions
    meta_sid = f"process-edit-{process_id}-{new_proc.version}"
    prop = st.decision_chain.propose(session_id=meta_sid, process_id=process_id, stage_id="meta-edit", payload=payload, confidence=0.85, risk="high", proposer=x_role or "human", gate_type="management")
    return {"proposal_id": prop.id, "diff_artefact_id": art.id, "diff_preview": diff_text[:2000]}

@app.post("/api/processes/{process_id}/apply-edit/{proposal_id}")
def apply_process_edit(process_id: str, proposal_id: str, x_role: Optional[str] = Header(default=None)) -> Dict[str, Any]:
    """
    Apply an approved process edit proposal. Requires the proposal to be in approved/amended state.
    Writes the new YAML to processes/{process_id}.yaml and reloads registry.
    """
    st = state()
    # Check decision record
    rec = st.decision_log.by_proposal(proposal_id)
    if not rec or rec.outcome.value not in ("approved", "amended", "auto_approved"):
        raise HTTPException(status_code=409, detail=f"Proposal {proposal_id!r} not approved (outcome={getattr(rec, 'outcome', None)})")
    payload = rec.approved_payload or {}
    new_yaml = payload.get("new_yaml")
    if not new_yaml:
        # fallback: fetch from proposal still in queue or log
        prop = st.decision_chain.get_proposal(proposal_id)
        if prop:
            new_yaml = prop.payload.get("new_yaml")
    if not new_yaml:
        raise HTTPException(status_code=404, detail="No new_yaml in proposal payload")
    # Write to disk + reload
    out_path = Path(f"processes/{process_id}.yaml")
    out_path.write_text(new_yaml, encoding="utf-8")
    # Reload
    st.process_registry.load_yaml(out_path)
    return {"ok": True, "written_to": str(out_path), "process_id": process_id}

# ---------------------------------------------------------------------------
# Metrics
# ---------------------------------------------------------------------------

@app.get("/metrics", response_class=PlainTextResponse)
def metrics() -> str:
    st = state()
    return st.metrics.render_prometheus()

@app.get("/api/metrics")
def metrics_json() -> Dict[str, Any]:
    st = state()
    return st.metrics.snapshot()

# ---------------------------------------------------------------------------
# WebSocket — live session event fanout
# ---------------------------------------------------------------------------

# Simple in-memory WS pool
_ws_clients: Dict[str, List[WebSocket]] = {}

@app.websocket("/ws/{session_id}")
async def ws_session(session_id: str, websocket: WebSocket) -> None:
    await websocket.accept()
    _ws_clients.setdefault(session_id, []).append(websocket)
    st = state()
    # Attach listener that forwards session/event to this WS
    def forward(ev: Any) -> None:  # type: ignore
        # only if ev.session_id == session_id or broadcast
        target = getattr(ev, "session_id", None)
        if target != session_id and target is not None:
            # also allow `system` fanout to any room that subscribed to "*"
            pass
            # For now only echo if matches
            return
        try:
            loop = asyncio.get_event_loop()
            # schedule send (we're in sync emit context — can't await)
            # Instead, use create_task via running loop if available
            try:
                asyncio.create_task(websocket.send_text(json.dumps({"type": ev.type, "payload": ev.payload, "actor": getattr(ev,"actor",None)}, default=str)))
            except RuntimeError:
                pass
        except Exception:
            pass
    disposer = st.ctx.on("session/event", forward)
    try:
        # Send initial snapshot
        evs = st.sessions.events(session_id)
        await websocket.send_text(json.dumps({"type": "hello", "session_id": session_id, "events": len(evs)}))
        # Also push pending approvals
        pend = [p.management_snapshot() for p in st.decision_chain.pending()]
        await websocket.send_text(json.dumps({"type": "approvals", "pending": pend}))
        while True:
            data = await websocket.receive_text()
            # Client may send {type:"ping"} or transcript segments for live meeting
            try:
                msg = json.loads(data)
                if msg.get("type") == "ping":
                    await websocket.send_text(json.dumps({"type": "pong"}))
                elif msg.get("type") == "transcript":
                    # meeting live chat via WS
                    mid = msg.get("meeting_id")
                    if mid:
                        try:
                            st.meeting_scheduler.append_transcript(mid, speaker=msg.get("speaker","ws"), text=msg.get("text",""))
                            await websocket.send_text(json.dumps({"type":"ack","ok":True}))
                        except Exception as e:  # noqa: BLE001
                            await websocket.send_text(json.dumps({"type":"error","msg":str(e)}))
                else:
                    await websocket.send_text(json.dumps({"type":"echo","data":msg}))
            except json.JSONDecodeError:
                await websocket.send_text(json.dumps({"type":"echo","text":data}))
    except WebSocketDisconnect:
        pass
    finally:
        # cleanup
        try:
            disposer()  # type: ignore
        except Exception:
            pass
        lst = _ws_clients.get(session_id, [])
        if websocket in lst:
            lst.remove(websocket)

# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------

def main() -> None:
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)

if __name__ == "__main__":
    main()
