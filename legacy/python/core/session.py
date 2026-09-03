"""
Append-only SessionEvent log — the single source of truth.

Implements DSH's `ctx.sessions` seam:
- every model view (prompt, reasoning, tool calls/results, subagent scheduling,
  context injection) is an Event
- resume / fork / search / replay operate on the same JSONL stream
- hash-chained for tamper evidence (like Sphinx's SHA3 + HMAC concept)
- in-memory projection + durable JSONL file per session

Each Event is canonicalized before hashing:
  hash = SHA256( json_canonical(event_without_hash_fields) + prev_hash )

Events are typed via SessionEventType enum; payload is free-form but validated
by callers.
"""

from __future__ import annotations

import hashlib
import json
import time
import uuid
from dataclasses import dataclass, field, asdict
from enum import Enum
from pathlib import Path
from typing import Any, Dict, List, Optional


class SessionEventType(str, Enum):
    # Core DSH-like events
    CREATED = "session/created"
    PROMPT = "session/prompt"
    ASSISTANT = "session/assistant"
    TOOL_CALL = "session/tool_call"
    TOOL_RESULT = "session/tool_result"
    SYSTEM_PROMPT = "session/system_prompt"
    CONTEXT_INJECTION = "session/context_injection"

    # Company-layer events
    PROCESS_CREATED = "companai/process:created"
    PROCESS_ADVANCED = "companai/process:advanced"
    PROCESS_COMPLETED = "companai/process:completed"
    DECISION_PROPOSED = "companai/decision:proposed"
    DECISION_APPROVED = "companai/decision:approved"
    DECISION_REJECTED = "companai/decision:rejected"
    DECISION_DELTAD = "companai/decision:deltad"
    ARTEFACT_PUBLISHED = "companai/artefact:published"
    BUDGET_RECORD = "companai/budget:record"
    SPECIALIST_INVOKED = "companai/specialist:invoked"
    MEETING_SCHEDULED = "companai/meeting:scheduled"
    MEETING_TRANSCRIBED = "companai/meeting:transcribed"
    GUIDELINE_UPDATED = "companai/guideline:updated"
    HUMAN_INTERVENTION = "companai/human:intervention"
    ERROR = "session/error"


def _canonical_json(obj: Any) -> str:
    """Deterministic JSON (sorted keys, no whitespace) for hashing."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _hash_event(event_dict: Dict[str, Any], prev_hash: str) -> str:
    payload = _canonical_json(event_dict) + (prev_hash or "")
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass
class SessionEvent:
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    session_id: str = ""
    type: str = SessionEventType.PROMPT.value
    timestamp: float = field(default_factory=time.time)
    payload: Dict[str, Any] = field(default_factory=dict)
    # Hash chain
    prev_hash: str = ""
    hash: str = ""
    # Optional actor provenance
    actor: Optional[str] = None  # e.g., "human", "scientific", "budget"
    turn: Optional[int] = None

    def to_dict(self) -> Dict[str, Any]:
        d = asdict(self)
        # keep float timestamp precision
        return d

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "SessionEvent":
        return cls(**{k: v for k, v in d.items() if k in cls.__dataclass_fields__})

    def to_jsonl(self) -> str:
        return _canonical_json(self.to_dict())

    def verify(self, prev_hash: str) -> bool:
        """Verify hash matches content + prev_hash."""
        tmp = self.to_dict().copy()
        h = tmp.pop("hash", "")
        # hash was computed over dict without hash+prev_hash? Actually we include prev_hash in canonical but not hash.
        # We compute over dict without "hash" key, including prev_hash field.
        return h == _hash_event(tmp, prev_hash)


class SessionPersistence:
    """
    Persistence seam — JSONL file per session.

    Mirrors DSH's `session-persistence-jsonl` / `session-persistence-sqlite`.
    Default dir: `sessions/`.
    """

    def __init__(self, base_dir: Path | str = "sessions"):
        self.base_dir = Path(base_dir)
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def path_for(self, session_id: str) -> Path:
        safe = session_id.replace("/", "_").replace("\\", "_")
        return self.base_dir / f"{safe}.jsonl"

    def append(self, event: SessionEvent) -> None:
        p = self.path_for(event.session_id)
        with p.open("a", encoding="utf-8") as f:
            f.write(event.to_jsonl() + "\n")

    def read_all(self, session_id: str) -> List[SessionEvent]:
        p = self.path_for(session_id)
        if not p.exists():
            return []
        events: List[SessionEvent] = []
        with p.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                d = json.loads(line)
                events.append(SessionEvent.from_dict(d))
        return events

    def list_sessions(self) -> List[str]:
        return [p.stem for p in self.base_dir.glob("*.jsonl")]

    def verify_chain(self, session_id: str) -> tuple[bool, Optional[str]]:
        """Verify hash chain; returns (ok, error_msg)."""
        events = self.read_all(session_id)
        prev = ""
        for i, ev in enumerate(events):
            if not ev.verify(prev):
                return False, f"hash mismatch at index {i} event {ev.id} type {ev.type}"
            if ev.prev_hash != prev:
                return False, f"prev_hash link broken at index {i}"
            prev = ev.hash
        return True, None


class SessionStore:
    """
    In-memory session store — the `ctx.sessions` analogue.

    Owns the append-only event log projection.
    Emits `session/event` on every append for UI/bus subscribers.
    """

    def __init__(self, persistence: Optional[SessionPersistence] = None, ctx: Any | None = None):
        self.persistence = persistence or SessionPersistence()
        self.ctx = ctx
        self._mem: Dict[str, List[SessionEvent]] = {}
        self._hash_head: Dict[str, str] = {}  # session_id -> last hash
        self._turn_counter: Dict[str, int] = defaultdict_int()  # type: ignore

    def _next_turn(self, session_id: str) -> int:
        c = self._turn_counter.get(session_id, 0) + 1
        self._turn_counter[session_id] = c
        return c

    def create_session(self, session_id: Optional[str] = None, meta: Optional[Dict[str, Any]] = None) -> str:
        sid = session_id or str(uuid.uuid4())
        if sid in self._mem:
            raise ValueError(f"Session {sid!r} already exists in memory")
        # load from disk if exists (resume)
        existing = self.persistence.read_all(sid)
        if existing:
            self._mem[sid] = existing
            if existing:
                self._hash_head[sid] = existing[-1].hash
            # derive turn counter
            self._turn_counter[sid] = max((e.turn or 0) for e in existing)
        else:
            self._mem[sid] = []
            self._hash_head[sid] = ""
        # emit created if brand new
        if not existing:
            self.append(sid, SessionEventType.CREATED, payload=meta or {"session_id": sid})
        return sid

    def append(
        self,
        session_id: str,
        type_: str | SessionEventType,
        payload: Optional[Dict[str, Any]] = None,
        actor: Optional[str] = None,
    ) -> SessionEvent:
        if session_id not in self._mem:
            # auto-create
            self.create_session(session_id)
        t = type_.value if isinstance(type_, SessionEventType) else str(type_)
        prev_hash = self._hash_head.get(session_id, "")
        turn = self._next_turn(session_id)
        ev = SessionEvent(
            session_id=session_id,
            type=t,
            payload=payload or {},
            prev_hash=prev_hash,
            actor=actor,
            turn=turn,
        )
        # compute hash over dict without hash field
        d = ev.to_dict().copy()
        d.pop("hash")
        ev.hash = _hash_event(d, prev_hash)

        self._mem[session_id].append(ev)
        self._hash_head[session_id] = ev.hash
        # durable
        try:
            self.persistence.append(ev)
        except Exception:
            pass
        # bus emit if ctx present
        if self.ctx is not None:
            try:
                self.ctx.emit("session/event", ev)
                self.ctx.emit(ev.type, ev)  # type-specific
            except Exception:
                pass
        return ev

    def events(self, session_id: str) -> List[SessionEvent]:
        return list(self._mem.get(session_id, []))

    def last(self, session_id: str) -> Optional[SessionEvent]:
        evs = self._mem.get(session_id, [])
        return evs[-1] if evs else None

    def replay_prompt(self, session_id: str) -> str:
        """
        Reconstruct a replayable prompt transcript from events (for `replicate decision`).
        Includes system_prompt, user prompts, assistant msgs, tool calls/results in order.
        """
        lines: List[str] = []
        for ev in self.events(session_id):
            p = ev.payload
            if ev.type == SessionEventType.SYSTEM_PROMPT.value:
                lines.append(f"[SYSTEM]\n{p.get('text','')}\n")
            elif ev.type == SessionEventType.PROMPT.value:
                lines.append(f"[HUMAN {ev.actor or ''} turn={ev.turn}] {p.get('text','')}")
                if "context" in p:
                    lines.append(f"  context: {_canonical_json(p['context'])}")
            elif ev.type == SessionEventType.ASSISTANT.value:
                lines.append(f"[ASSISTANT {ev.actor or ''}] {p.get('text','')}")
                if "reasoning" in p:
                    lines.append(f"  reasoning: {p['reasoning']}")
            elif ev.type == SessionEventType.TOOL_CALL.value:
                lines.append(f"[TOOL CALL {p.get('name')}] {_canonical_json(p.get('arguments',{}))}")
            elif ev.type == SessionEventType.TOOL_RESULT.value:
                lines.append(f"[TOOL RESULT {p.get('name')}] {_canonical_json(p.get('result',{}))[:500]}")
            elif ev.type.startswith("companai/"):
                lines.append(f"[{ev.type} actor={ev.actor or ''}] {_canonical_json(p)[:400]}")
        return "\n".join(lines)

    def verify(self, session_id: str) -> tuple[bool, Optional[str]]:
        return self.persistence.verify_chain(session_id)

    def snapshot(self, session_id: str) -> Dict[str, Any]:
        """Full serializable snapshot for artefact or API."""
        evs = self.events(session_id)
        return {
            "session_id": session_id,
            "events": [e.to_dict() for e in evs],
            "head_hash": self._hash_head.get(session_id, ""),
            "event_count": len(evs),
        }

    def to_json(self, session_id: str) -> str:
        return _canonical_json(self.snapshot(session_id))


# small helper to avoid import defaultdict with lambda pickling issues
class defaultdict_int(dict):  # type: ignore
    def __missing__(self, key: Any) -> int:  # type: ignore
        return 0

    def __getitem__(self, key: Any) -> int:  # type: ignore
        return super().get(key, 0)

    def __setitem__(self, key: Any, value: int) -> None:  # type: ignore
        super().__setitem__(key, value)

    def get(self, key: Any, default: int = 0) -> int:  # type: ignore
        return super().get(key, default)  # type: ignore
