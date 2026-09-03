"""Scientific expert — relates academic work and papers with ideas."""

from __future__ import annotations

from typing import Any, Dict


class ScientificSpecialist:
    role = "scientific"
    display_name = "Scientific & Research Lead"
    tool_allowlist = ["paper_search", "arxiv", "knowledge_search", "benchmark", "evidence_assess"]  # type: ignore

    def __init__(self, ctx: Any = None, config: Dict[str, Any] | None = None) -> None:  # type: ignore
        from .base import Specialist as _Base  # lazy to avoid circular init complexity

        # Delegate to base storage but override behavior
        self.ctx = ctx
        self.config = config or {}
        self._guideline_texts: Dict[str, Any] = {}
        self._persona_text: str = ""
        # Load personas via helper
        try:
            base = _Base()
            base.role = self.role  # type: ignore
            base.display_name = self.display_name  # type: ignore
            base._load_persona()  # type: ignore
            self._persona_text = base._persona_text  # type: ignore
            base._load_guidelines()  # type: ignore
            self._guideline_texts = base._guideline_texts  # type: ignore
        except Exception:
            pass
        # Ensure tool_allowlist is set
        if not hasattr(self, "tool_allowlist"):
            self.tool_allowlist = ["paper_search", "arxiv", "knowledge_search"]  # type: ignore

    @property
    def system_prompt_section(self) -> Dict[str, Any]:  # type: ignore
        from .base import Specialist as _Base

        b = _Base()
        b.role = self.role  # type: ignore
        b.display_name = self.display_name  # type: ignore
        b._persona_text = self._persona_text  # type: ignore
        b._guideline_texts = self._guideline_texts  # type: ignore
        b.tool_allowlist = self.tool_allowlist  # type: ignore
        return b.system_prompt_section  # type: ignore

    def prompt_text(self) -> str:  # type: ignore
        parts = [f"# Role: {self.display_name} (`{self.role}`)"]
        if self._persona_text:
            parts.append(self._persona_text)
        parts.append("You ground every claim in evidence. Cite papers, report p-values, flag uncertain claims, demand ablations.")
        return "\n\n".join(parts)

    def advise(self, proposal: Any, context: Any = None) -> Dict[str, Any]:  # type: ignore
        payload = proposal.payload if hasattr(proposal, "payload") else proposal  # type: ignore
        if isinstance(payload, dict):
            md = payload.get("stage_metadata", {}) or {}
            risks = md.get("risks", [])  # type: ignore
            description = md.get("description", "")  # type: ignore
        else:
            risks = []
            description = ""
        # Heuristic scientific check: does stage mention evidence/benchmark/paper?
        text_blob = " ".join([str(description)] + list(map(str, risks))).lower()  # type: ignore
        has_evidence = any(k in text_blob for k in ["benchmark", "ablation", "evidence", "validation", "paper", "cite"])

        if not has_evidence and getattr(proposal, "risk", None) and str(getattr(proposal.risk, "value", proposal.risk)) in ("high", "critical"):  # type: ignore
            return {
                "vote": "needs_discussion",
                "rationale": f"Stage `{getattr(proposal,'stage_id','?')}` claims high-risk research but metadata lacks explicit evidence/benchmark criteria. Require: at least one artefact with quantitative evaluation.",
                "role": self.role,
                "missing": "evidence/benchmark",
            }

        return {
            "vote": "approve",
            "rationale": f"Scientific view: stage `{getattr(proposal,'stage_id','?')}` aligns with evidence norms. Description: '{description[:120]}...'",
            "role": self.role,
            "has_evidence": has_evidence,
        }

    def can_use_tool(self, tool_name: str) -> bool:  # type: ignore
        if not self.tool_allowlist:
            return True
        return tool_name in self.tool_allowlist or tool_name.split(":")[0] in self.tool_allowlist  # type: ignore

    def register(self, ctx: Any) -> None:  # type: ignore
        self.ctx = ctx
        if ctx and hasattr(ctx, "provide"):
            try:
                ctx.provide(self.role, self)
            except ValueError:
                pass

    def refresh_guidelines(self, guidelines_dir: str = "guidelines") -> None:  # type: ignore
        from pathlib import Path

        p = Path(guidelines_dir)
        if not p.exists():
            return
        for md in p.glob("*.md"):
            try:
                self._guideline_texts[md.name] = md.read_text(encoding="utf-8")
            except Exception:
                pass

    def to_dict(self) -> Dict[str, Any]:  # type: ignore
        return {"role": self.role, "display": self.display_name, "tools": self.tool_allowlist}  # type: ignore
