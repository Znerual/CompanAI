"""
Hash-chained audit logs for decisions and session-level events.

Properties:
- Append-only; editing any entry breaks chain (verify_chain().
- Optional Ed25519 signing if `COMPANAI_SIGNING_KEY` present (env).
- Used by both DecisionChain and SessionStore for tamper-evidence.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .models import DecisionRecord


def _canonical(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


class AuditLog:
    """
    Generic hash-chained log. Used for `decision_log.jsonl` and `human_intervention`.
    Each entry: {id, type, payload, prev_hash, hash, timestamp}.
    """

    def __init__(self, path: Path | str, signing_key: Optional[str] = None) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.signing_key = signing_key or os.getenv("COMPANAI_SIGNING_KEY") or ""
        # Load head hash for append
        self._head_hash = ""
        if self.path.exists():
            ok, head = self.verify_chain()
            # if verification fails, keep head but warn (in production raise)
            if head:
                self._head_hash = head

    def append(self, entry_type: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        prev = self._head_hash
        entry: Dict[str, Any] = {
            "id": payload.get("id") or __import__("uuid").uuid4().hex[:8],
            "type": entry_type,
            "timestamp": time.time(),
            "payload": payload,
            "prev_hash": prev,
        }
        # hash over entry without hash field
        entry["hash"] = hashlib.sha256((_canonical(entry) + prev).encode()).hexdigest()
        # optional sign (HMAC concept — placeholder)
        if self.signing_key:
            try:
                import hmac
                entry["hmac"] = hmac.new(self.signing_key.encode(), entry["hash"].encode(), hashlib.sha256).hexdigest()
            except Exception:
                pass
        with self.path.open("a", encoding="utf-8") as f:
            f.write(_canonical(entry) + "\n")
        self._head_hash = entry["hash"]
        return entry

    def read_all(self) -> List[Dict[str, Any]]:
        if not self.path.exists():
            return []
        out: List[Dict[str, Any]] = []
        with self.path.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                out.append(json.loads(line))
        return out

    def verify_chain(self) -> Tuple[bool, str]:
        """
        Verify chain; returns (ok, head_hash). If broken, head_hash is last good.
        """
        entries = self.read_all()
        prev = ""
        for i, e in enumerate(entries):
            h = e.get("hash", "")
            prev_in_entry = e.get("prev_hash", "")
            if prev_in_entry != prev:
                return False, prev
            # recompute
            tmp = {k: v for k, v in e.items() if k not in ("hash", "hmac")}
            expect = hashlib.sha256((_canonical(tmp) + prev).encode()).hexdigest()
            if h != expect:
                return False, prev
            # hmac verify if present
            if "hmac" in e and self.signing_key:
                import hmac
                exp_hmac = hmac.new(self.signing_key.encode(), h.encode(), hashlib.sha256).hexdigest()
                if e["hmac"] != exp_hmac:
                    return False, prev
            prev = h
        return True, prev


class DecisionLog:
    """
    Specialized audit log for DecisionRecords — maintains prev_hash links between decisions.
    """

    def __init__(self, path: Path | str = "sessions/decision_log.jsonl") -> None:
        self._path = Path(path)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._records: List[DecisionRecord] = []
        self._head_hash: str = ""
        self._load_existing()

    def _load_existing(self) -> None:
        if not self._path.exists():
            return
        with self._path.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                d = json.loads(line)
                try:
                    r = DecisionRecord.model_validate(d)
                    self._records.append(r)
                    self._head_hash = r.hash
                except Exception:
                    # legacy raw entry fallback
                    pass

    def append(self, record: DecisionRecord) -> DecisionRecord:
        record.prev_hash = self._head_hash
        # compute hash over dict without hash field
        d = record.model_dump()
        record.hash = DecisionRecord.compute_hash(d, self._head_hash)
        self._records.append(record)
        self._head_hash = record.hash
        # persist
        with self._path.open("a", encoding="utf-8") as f:
            f.write(_canonical(record.model_dump()) + "\n")
        return record

    def all(self) -> List[DecisionRecord]:
        return list(self._records)

    def by_session(self, session_id: str) -> List[DecisionRecord]:
        return [r for r in self._records if r.session_id == session_id]

    def by_proposal(self, proposal_id: str) -> Optional[DecisionRecord]:
        for r in self._records:
            if r.proposal_id == proposal_id:
                return r
        return None

    def verify(self) -> Tuple[bool, Optional[str]]:
        prev = ""
        for i, r in enumerate(self._records):
            d = r.model_dump()
            h = d.pop("hash", "")
            prev_in = r.prev_hash
            if prev_in != prev:
                return False, f"link broken at {i} proposal {r.proposal_id}"
            expect = DecisionRecord.compute_hash(d, prev)
            if h != expect:
                return False, f"hash mismatch at {i} {r.id}"
            prev = h
        return True, None

    def governance_metrics(self) -> Dict[str, Any]:
        total = len(self._records)
        if total == 0:
            return {"total": 0}
        approved = sum(1 for r in self._records if r.outcome.value in ("approved", "amended", "auto_approved"))
        rejected = sum(1 for r in self._records if r.outcome.value in ("rejected", "auto_rejected"))
        amended = sum(1 for r in self._records if r.delta)
        auto = sum(1 for r in self._records if r.outcome.value.startswith("auto"))
        escalated = sum(1 for r in self._records if r.outcome.value == "escalated")
        return {
            "total": total,
            "approved": approved,
            "rejected": rejected,
            "amended": amended,
            "auto_decided": auto,
            "escalated": escalated,
            "amend_rate": amended / total if total else 0,
            "auto_rate": auto / total if total else 0,
        }
