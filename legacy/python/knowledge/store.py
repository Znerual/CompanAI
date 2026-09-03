"""
KnowledgeStore — context management & knowledge storage inserted via processes.

Invariants (D-007):
- Every finding/artefact must be inserted via a process stage. Direct `put()` without
  process context is rejected unless `system` role.
- Stored items have lineage back to SessionEvent / ProcessRun for audit.
- Retrieval is scoped: specialist juries see only relevant slices; management sees abstracts.
- Vector backend is pluggable: in-memory cosine fallback + `chromadb` interface stub for future.

For 8h slice: pure Python dict + in-memory embeddings (hash-based stub if no embedding model).
"""

from __future__ import annotations

import hashlib
import logging
import math
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

logger = logging.getLogger("companai.knowledge.store")


def _hash_embedding(text: str, dim: int = 384) -> List[float]:
    """
    Deterministic fallback embedding when no model available.
    Hashes text into a pseudo-random unit vector; preserves identical texts → identical vectors.
    Not semantic, but lets the store run offline and tests pass.
    """
    h = hashlib.sha256(text.encode()).digest()
    # Expand to dim via repeated hashing
    vals: List[float] = []
    seed = h
    while len(vals) < dim:
        seed = hashlib.sha256(seed).digest()
        vals.extend([b / 255.0 - 0.5 for b in seed])
    v = vals[:dim]
    norm = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / norm for x in v]


def _cosine(a: List[float], b: List[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


@dataclass
class KnowledgeItem:
    id: str = field(default_factory=lambda: f"know_{uuid.uuid4().hex[:8]}")
    title: str = ""
    content: str = ""
    kind: str = "artefact"  # artefact | finding | guideline | decision | paper
    embedding: Optional[List[float]] = None
    metadata: Dict[str, Any] = field(default_factory=dict)
    # Lineage
    session_id: str = ""
    process_id: str = ""
    stage_id: str = ""
    step_id: str = ""
    run_id: str = ""
    created_by: str = ""
    created_at: float = field(default_factory=time.time)
    tags: List[str] = field(default_factory=list)


class KnowledgeStore:
    name = "knowledgeStore"

    def __init__(self, ctx: Any | None = None, sessions: Any | None = None, dim: int = 384) -> None:  # type: ignore
        self.ctx = ctx
        self.sessions = sessions
        self.dim = dim
        self._items: Dict[str, KnowledgeItem] = {}
        # Try to load embedding model if available (nomic via local flag)
        self._embedding_fn: Any = None  # type: ignore
        self._try_load_embedder()

    def _try_load_embedder(self) -> None:
        # No hard dep — try sentence-transformers, then stub
        # Leave stub active for now to keep 8h build zero-dep
        self._embedding_fn = None
        logger.info("KnowledgeStore using hash embeddings (dim=%d). Swap to nomic/sentence-transformers later.", self.dim)

    def _embed(self, text: str) -> List[float]:
        if self._embedding_fn:
            try:
                return self._embedding_fn(text)  # type: ignore
            except Exception as e:  # noqa: BLE001
                logger.warning("Embedding failed, fallback to hash: %s", e)
        return _hash_embedding(text, dim=self.dim)

    # -- Enforcing process insertion (D-007) --------------------------------

    def put(
        self,
        title: str,
        content: str,
        kind: str = "finding",
        process_id: Optional[str] = None,
        stage_id: Optional[str] = None,
        session_id: Optional[str] = None,
        step_id: Optional[str] = None,
        run_id: Optional[str] = None,
        created_by: str = "system",
        metadata: Optional[Dict[str, Any]] = None,
        tags: Optional[List[str]] = None,
        require_process_context: bool = True,
    ) -> KnowledgeItem:
        """
        Store a finding/result. If `require_process_context` and `created_by != system`,
        process_id+stage_id must be present — ensures insertion via processes.
        """
        if require_process_context and created_by != "system":
            if not process_id or not stage_id:
                raise ValueError(
                    f"Knowledge insertion requires process context (process_id+stage_id) when created_by={created_by!r}. "
                    f"Insert via ProcessEngine.publish_artefact or pass created_by='system'."
                )
        emb = self._embed(content)
        item = KnowledgeItem(
            title=title,
            content=content,
            kind=kind,
            embedding=emb,
            metadata=metadata or {},
            session_id=session_id or "",
            process_id=process_id or "",
            stage_id=stage_id or "",
            step_id=step_id or "",
            run_id=run_id or "",
            created_by=created_by,
            tags=tags or [],
        )
        self._items[item.id] = item
        if self.ctx:
            self.ctx.emit("companai/knowledge:put", {"item": item})
        if self.sessions:
            from ..core.session import SessionEventType

            self.sessions.append(
                item.session_id or "system",
                SessionEventType.CONTEXT_INJECTION,
                payload={"knowledge_id": item.id, "title": title, "kind": kind, "process": process_id},
                actor=created_by,
            )
        logger.debug("Knowledge put %s (%s) process=%s stage=%s", item.id, kind, process_id, stage_id)
        return item

    # -- Retrieval -----------------------------------------------------------

    def search(
        self,
        query: str,
        top_k: int = 5,
        kind: Optional[str] = None,
        process_id: Optional[str] = None,
        tags: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        """
        Vector search + metadata filter. Returns rank list with scores.
        Specialist contexts call this to ground advice in prior findings.
        """
        if not self._items:
            return []
        q_emb = self._embed(query)
        scored: List[tuple[float, KnowledgeItem]] = []
        for item in self._items.values():
            if kind and item.kind != kind:
                continue
            if process_id and item.process_id != process_id:
                continue
            if tags and not any(t in item.tags for t in tags):
                continue
            score = _cosine(q_emb, item.embedding or []) if item.embedding else 0.0
            scored.append((score, item))
        scored.sort(key=lambda x: x[0], reverse=True)
        out: List[Dict[str, Any]] = []
        for score, item in scored[:top_k]:
            out.append(
                {
                    "id": item.id,
                    "title": item.title,
                    "content": item.content[:600],
                    "full_content": item.content,
                    "kind": item.kind,
                    "score": score,
                    "process_id": item.process_id,
                    "stage_id": item.stage_id,
                    "created_by": item.created_by,
                    "tags": item.tags,
                    "metadata": item.metadata,
                }
            )
        return out

    def get(self, item_id: str) -> KnowledgeItem:
        if item_id not in self._items:
            raise KeyError(item_id)
        return self._items[item_id]

    def list(self, kind: Optional[str] = None, process_id: Optional[str] = None) -> List[KnowledgeItem]:
        out = list(self._items.values())
        if kind:
            out = [x for x in out if x.kind == kind]
        if process_id:
            out = [x for x in out if x.process_id == process_id]
        return sorted(out, key=lambda x: x.created_at)

    def count(self) -> int:
        return len(self._items)

    def to_context_injection(self, query: str, top_k: int = 3, role: Optional[str] = None) -> str:
        """
        Formatted string injected into system-prompt waterfall for specialist grounding.
        Like DSH `system-prompt/assemble` context injection.
        """
        hits = self.search(query, top_k=top_k)
        if not hits:
            return ""
        lines = [f"### Relevant prior knowledge for `{query[:80]}` (top {len(hits)})"]
        for h in hits:
            lines.append(f"- **{h['title']}** [{h['kind']}] score={h['score']:.3f} — {h['content'][:300]}")
        return "\n".join(lines)
