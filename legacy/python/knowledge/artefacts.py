"""
Artefacts — human-readable outputs that accompany every gate.

Kinds: text | markdown | html | image (base64 png) | table (markdown) | mermaid | json

Each artefact has provenance linking Task → Run → Step → Artefact (Keviq pattern)
and is inserted ONLY via ProcessEngine.publish_artefact (D-007).
"""

from __future__ import annotations

import base64
import hashlib
import json
import time
import uuid
from enum import Enum
from pathlib import Path
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field


class ArtefactKind(str, Enum):
    TEXT = "text"
    MARKDOWN = "markdown"
    HTML = "html"
    IMAGE = "image"
    TABLE = "table"
    MERMAID = "mermaid"
    JSON = "json"
    VIDEO = "video"  # stub: holds frames manifest


def _content_hash(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()[:16]


class Artefact(BaseModel):
    id: str = Field(default_factory=lambda: f"art_{uuid.uuid4().hex[:8]}")
    process_id: str
    stage_id: str
    step_id: Optional[str] = None
    session_id: str = ""
    run_id: Optional[str] = None
    kind: ArtefactKind = ArtefactKind.MARKDOWN
    title: Optional[str] = None
    content: str = Field(description="Rendered content; for image: base64 png; for table: markdown table")
    content_hash: str = ""
    # Provenance — extended for Q2/Q7: full participant graph + persona snapshots
    created_by: Optional[str] = None  # primary owner instance_id (role:project:character)
    model: Optional[str] = None
    prompt_hash: Optional[str] = None
    lineage: List[str] = Field(default_factory=list, description="Parent artefact ids this derives from")
    created_at: float = Field(default_factory=time.time)
    # Version pinning — which process definition produced this artefact
    process_version: Optional[str] = None
    # Participants: everybody who contributed to this artefact (scientist + manager at gate, etc.)
    # Each entry is a ParticipantSnapshot matching PersonaInstance.snapshot() plus contribution note.
    participants: List[Dict[str, Any]] = Field(default_factory=list, description="Snapshots of all personas involved, for exact re-instantiation")
    # Cost attribution (filled by BudgetGovernor per-stage rollup)
    cost_usd: Optional[float] = None
    cost_tokens_in: Optional[int] = None
    cost_tokens_out: Optional[int] = None
    # File persistence hint
    file_path: Optional[str] = None

    def model_post_init(self, __context: Any) -> None:  # type: ignore
        if not self.content_hash:
            self.content_hash = _content_hash(self.content)

    def to_management_slice(self) -> str:
        """Short slice shown in management gate list."""
        preview = self.content[:240].replace("\n", " ")
        part = f" by {self.created_by or '—'}" if self.created_by else ""
        cost = f" ${self.cost_usd:.4f}" if self.cost_usd is not None else ""
        return f"[{self.kind.value}] {self.title or self.id}{part}{cost} — {preview}... (hash {self.content_hash})"


class ArtefactStore:
    """
    `ctx.companaiArtefact` — stores artefacts with lineage, optional file persistence.
    """

    name = "artefactStore"

    def __init__(
        self,
        base_dir: Path | str = "artefacts",
        ctx: Any | None = None,
        sessions: Any | None = None,
    ):
        self.base_dir = Path(base_dir)
        self.base_dir.mkdir(parents=True, exist_ok=True)
        self.ctx = ctx
        self.sessions = sessions
        self._mem: Dict[str, Artefact] = {}

    def publish(
        self,
        process_id: str,
        stage_id: str,
        session_id: str,
        kind: str | ArtefactKind,
        content: str,
        title: Optional[str] = None,
        step_id: Optional[str] = None,
        created_by: Optional[str] = None,
        lineage: Optional[List[str]] = None,
        model: Optional[str] = None,
        prompt_hash: Optional[str] = None,
        run_id: Optional[str] = None,
        persist: bool = True,
        process_version: Optional[str] = None,
        participants: Optional[List[Dict[str, Any]]] = None,
        cost_usd: Optional[float] = None,
        cost_tokens_in: Optional[int] = None,
        cost_tokens_out: Optional[int] = None,
    ) -> Artefact:
        """
        Canonical publish path. Enforces provenance fields.
        """
        k = kind if isinstance(kind, ArtefactKind) else ArtefactKind(kind)
        art = Artefact(
            process_id=process_id,
            stage_id=stage_id,
            step_id=step_id,
            session_id=session_id,
            run_id=run_id,
            kind=k,
            title=title,
            content=content,
            created_by=created_by,
            lineage=lineage or [],
            model=model,
            prompt_hash=prompt_hash,
            process_version=process_version,
            participants=participants or [],
            cost_usd=cost_usd,
            cost_tokens_in=cost_tokens_in,
            cost_tokens_out=cost_tokens_out,
        )

        # Persist to file for human browsing + replay
        if persist:
            sub = self.base_dir / process_id / stage_id
            sub.mkdir(parents=True, exist_ok=True)
            ext = {"markdown": "md", "text": "txt", "html": "html", "json": "json", "image": "png.b64", "table": "md", "mermaid": "mmd", "video": "json"}.get(k.value, "txt")
            fp = sub / f"{art.id}.{ext}"
            if k == ArtefactKind.IMAGE and content.startswith("data:image"):
                # already data uri — store raw base64
                fp.write_text(content, encoding="utf-8")
            else:
                fp.write_text(content, encoding="utf-8")
            art.file_path = str(fp)

        self._mem[art.id] = art

        # Emit + session trace — now includes participants + version for Q2
        if self.ctx:
            self.ctx.emit("companai/artefact:published", {"artefact": art})
        if self.sessions:
            from ..core.session import SessionEventType

            self.sessions.append(
                art.session_id,
                SessionEventType.ARTEFACT_PUBLISHED,
                payload={
                    "artefact_id": art.id,
                    "kind": art.kind.value,
                    "title": art.title,
                    "hash": art.content_hash,
                    "stage": stage_id,
                    "process_version": process_version,
                    "participants": participants or [],
                    "cost_usd": cost_usd,
                },
                actor=created_by,
            )
        return art

    def get(self, artefact_id: str) -> Artefact:
        if artefact_id not in self._mem:
            raise KeyError(f"Artefact {artefact_id!r} not found")
        return self._mem[artefact_id]

    def list(
        self,
        process_id: Optional[str] = None,
        stage_id: Optional[str] = None,
        session_id: Optional[str] = None,
        kind: Optional[str] = None,
    ) -> List[Artefact]:
        out = list(self._mem.values())
        if process_id:
            out = [a for a in out if a.process_id == process_id]
        if stage_id:
            out = [a for a in out if a.stage_id == stage_id]
        if session_id:
            out = [a for a in out if a.session_id == session_id]
        if kind:
            out = [a for a in out if a.kind.value == kind]
        return sorted(out, key=lambda a: a.created_at)

    def render_gate_pack(
        self,
        process_id: str,
        stage_id: str,
        session_id: Optional[str] = None,
        max_artefacts: int = 10,
    ) -> str:
        """
        Human-readable pack rendered at gate — management sees this plus management_card.
        Combines all artefacts for that stage+session into a single markdown bundle.
        """
        arts = self.list(process_id=process_id, stage_id=stage_id, session_id=session_id)
        arts = arts[:max_artefacts]
        if not arts:
            return "*No artefacts attached — gate will reject (require_artefact=true). Attach evidence before proposing.*"
        lines = [f"# Artefact pack — `{stage_id}` ({len(arts)} items)", ""]
        for art in arts:
            part_str = ", ".join(p.get("instance_id", "?") for p in (art.participants or [])) if art.participants else (art.created_by or "—")
            ver = f" v{art.process_version}" if art.process_version else ""
            cost_str = f" • cost ${art.cost_usd:.4f}" if art.cost_usd is not None else ""
            lines.append(f"## {art.title or art.id} `[{art.kind.value}]` by `{part_str}`{ver}{cost_str}")
            lines.append(f"*Hash `{art.content_hash}` • lineage `{', '.join(art.lineage) or 'root'}` • file `{art.file_path or '—'}`*")
            if art.participants:
                lines.append(f"*Participants snapshots: {len(art.participants)} — {', '.join(p.get('character_id','?') for p in art.participants[:4])}*")
            lines.append("")
            if art.kind == ArtefactKind.IMAGE:
                lines.append(art.content[:500] + ("..." if len(art.content) > 500 else "") + " *(image base64 truncated)*")
            else:
                lines.append(art.content)
            lines.append("\n---\n")
        return "\n".join(lines)

    def verify_lineage(self, artefact_id: str) -> bool:
        """Check that all ancestors exist (provenance integrity)."""
        seen: set[str] = set()
        stack = [artefact_id]
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            if cur not in self._mem:
                return False
            art = self._mem[cur]
            stack.extend(art.lineage)
        return True


class ArtefactRenderer:
    """
    Strategy collection for human-friendly artefact types.

    Stays lightweight for 8h — markdown, table, mermaid as pure text; image via
    matplotlib (optional), html as string. No mandatory heavy deps.
    """

    @staticmethod
    def markdown(title: str, body: str) -> tuple[str, str]:
        return "markdown", f"# {title}\n\n{body}"

    @staticmethod
    def table_markdown(title: str, headers: List[str], rows: List[List[Any]]) -> tuple[str, str]:
        lines = [f"# {title}", "", "| " + " | ".join(headers) + " |", "| " + " | ".join(["---"] * len(headers)) + " |"]
        for r in rows:
            lines.append("| " + " | ".join(str(x) for x in r) + " |")
        return "table", "\n".join(lines)

    @staticmethod
    def mermaid(title: str, diagram: str) -> tuple[str, str]:
        body = f"# {title}\n\n```mermaid\n{diagram}\n```"
        return "mermaid", body

    @staticmethod
    def html(title: str, body_html: str) -> tuple[str, str]:
        doc = f"<!doctype html><html><head><meta charset='utf-8'><title>{title}</title></head><body><h1>{title}</h1>{body_html}</body></html>"
        return "html", doc

    @staticmethod
    def json_blob(title: str, obj: Any) -> tuple[str, str]:
        raw = json.dumps(obj, indent=2, ensure_ascii=False, default=str)
        return "json", f"# {title}\n\n```json\n{raw}\n```"

    @staticmethod
    def image_matplotlib(title: str, plot_fn: Any, **kwargs: Any) -> tuple[str, str]:  # type: ignore
        """
        `plot_fn(ax, **kwargs)` draws onto a matplotlib axis; we return base64 png.
        Falls back to placeholder if matplotlib missing.
        """
        try:
            import matplotlib

            matplotlib.use("Agg")
            import matplotlib.pyplot as plt
            import io
            import base64

            fig, ax = plt.subplots(figsize=(8, 4.5))
            plot_fn(ax, **kwargs)
            ax.set_title(title)
            buf = io.BytesIO()
            fig.tight_layout()
            fig.savefig(buf, format="png", dpi=140)
            plt.close(fig)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            data_uri = f"data:image/png;base64,{b64}"
            return "image", data_uri
        except Exception as e:  # noqa: BLE001
            return "markdown", f"# {title}\n\n*Image rendering unavailable ({e}). Placeholder table:*\n\n| note | {e} |"

    @staticmethod
    def evidence_pack(
        stage: Any,
        artefacts: List[Artefact],
        include_management_card: bool = True,
    ) -> str:
        """Concatenate management card + artefact bundle for gate audit trail."""
        parts: List[str] = []
        if include_management_card and hasattr(stage, "render_management_card"):
            parts.append(stage.render_management_card())
            parts.append("\n\n---\n\n## Evidence\n\n")
        for a in artefacts:
            parts.append(f"### {a.title or a.id} [{a.kind.value}]\n\n{a.content}\n")
        return "\n".join(parts)
