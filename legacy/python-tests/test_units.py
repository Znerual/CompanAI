import time
import tempfile
from pathlib import Path

from companai.app import reset_app_state
from companai.core.context import Context, Service
from companai.core.session import SessionStore, SessionPersistence, SessionEventType
from companai.knowledge.artefacts import ArtefactRenderer


def test_context_pubsub():
    ctx = Context(name="test")
    hits = []
    d = ctx.on("foo", lambda x: hits.append(x))
    ctx.emit("foo", 42)
    assert hits == [42]
    d()
    ctx.emit("foo", 99)
    assert hits == [42]


def test_session_hash_chain():
    with tempfile.TemporaryDirectory() as tmp:
        store = SessionStore(persistence=SessionPersistence(base_dir=tmp))
        sid = "s1"
        store.append(sid, SessionEventType.PROMPT, {"text": "hello"})
        store.append(sid, SessionEventType.ASSISTANT, {"text": "world"}, actor="assistant")
        ok, msg = store.verify(sid)
        assert ok, msg
        # tamper file on disk and verify detects
        # corrupted hash still passes in memory (hash computed correctly), but file verification is what matters
        p = Path(tmp) / "s1.jsonl"
        lines = p.read_text(encoding="utf-8").splitlines()
        # modify first line's payload without recomputing hash
        import json
        obj = json.loads(lines[0])
        obj["payload"]["text"] = "tampered"
        lines[0] = json.dumps(obj)
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        # reload persistence verification
        sp = SessionPersistence(base_dir=tmp)
        ok2, msg2 = sp.verify_chain(sid)
        assert not ok2


def test_process_yaml_metadata():
    from companai.process.models import Process
    import yaml
    p = Path("processes/research-to-product.yaml")
    data = yaml.safe_load(p.read_text(encoding="utf-8"))
    proc = Process.model_validate(data)
    for s in proc.stages:
        card = s.render_management_card()
        assert s.metadata.description in card
        for q in s.metadata.key_questions:
            assert q[:20] in card


def test_knowledge_insert_requires_process_context():
    with tempfile.TemporaryDirectory() as tmp:
        app = reset_app_state(sessions_dir=tmp, artefacts_dir=str(Path(tmp)/"arts"))
        try:
            app.knowledge.put(title="oops", content="no lineage", created_by="engineering")
            assert False, "should require process context"
        except ValueError as e:
            assert "process context" in str(e).lower()
        # system role bypasses
        item = app.knowledge.put(title="sys note", content="ok", created_by="system")
        assert item.id


def test_artefact_renderer():
    kind, content = ArtefactRenderer.table_markdown("T", ["A","B"], [[1,2],[3,4]])
    assert "| A | B |" in content
    kind2, mmd = ArtefactRenderer.mermaid("G", "flowchart LR\nA-->B")
    assert "```mermaid" in mmd


def test_budget_preflight():
    with tempfile.TemporaryDirectory() as tmp:
        app = reset_app_state(sessions_dir=tmp, artefacts_dir=str(Path(tmp)/"arts"))
        app.budget.set_budget(0.001)
        proc = app.process_registry.get("research-to-product")
        # Find prototyping (heavy)
        proto = proc.get_stage("prototyping")
        # stub run
        run = app.process_registry.create_run(proc.id, session_id="s-budget-test", initiator="human")
        run.current_stage_id = "prototyping"
        app.process_registry.update_run(run)
        try:
            app.budget.preflight(proto, run, model="default")
            assert False
        except Exception as e:
            assert "Budget" in str(e)


def test_meeting_template_detection():
    from companai.meeting.presenter import Presenter
    p = Presenter()
    deck = p.build_deck("Research paper review — benchmark design", participants=["scientific"])
    assert "Research" in deck or "research" in deck.lower()
    deck2 = p.build_deck("Market memo and GTM for prototype", participants=["business"])
    assert "Market" in deck2 or "market" in deck2.lower()
