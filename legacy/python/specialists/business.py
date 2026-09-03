"""Business expert — exploitation and marketability."""

from __future__ import annotations

from typing import Any, Dict


class BusinessSpecialist:
    role = "business"
    display_name = "Business & Market Strategist"
    tool_allowlist = ["market_search", "pricing", "crm", "exploitation_model", "roi_estimate"]  # type: ignore

    def __init__(self, ctx: Any = None, config: Dict[str, Any] | None = None) -> None:  # type: ignore
        from .base import Specialist as _Base

        self.ctx = ctx
        self.config = config or {}
        self._guideline_texts: Dict[str, Any] = {}
        self._persona_text: str = ""
        try:
            b = _Base()
            b.role = self.role  # type: ignore
            b.display_name = self.display_name  # type: ignore
            b._load_persona()  # type: ignore
            self._persona_text = b._persona_text  # type: ignore
            b._load_guidelines()  # type: ignore
            self._guideline_texts = b._guideline_texts  # type: ignore
        except Exception:
            pass
        if not hasattr(self, "tool_allowlist"):
            self.tool_allowlist = ["market_search"]  # type: ignore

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
        parts.append("You focus on exploitation: market fit, pricing, GTM, defensibility, ROI. Demand evidence of customer pull, not tech push.")
        return "\n\n".join(parts)

    def advise(self, proposal: Any, context: Any = None) -> Dict[str, Any]:  # type: ignore
        payload = proposal.payload if hasattr(proposal, "payload") else proposal  # type: ignore
        md = payload.get("stage_metadata", {}) if isinstance(payload, dict) else {}  # type: ignore
        description = (md.get("description", "") or "").lower() if isinstance(md, dict) else ""  # type: ignore
        risks = md.get("risks", []) if isinstance(md, dict) else []  # type: ignore

        # Flag: exploitation stage without market evidence
        stage_id = getattr(proposal, "stage_id", "?")  # type: ignore
        is_exploitation = "exploit" in stage_id.lower() or "market" in description or "gtm" in description  # type: ignore
        has_market = any(k in description for k in ["market", "customer", "pricing", "gtm", "roi", "revenue"])  # type: ignore

        if is_exploitation and not has_market:
            return {
                "vote": "needs_discussion",
                "rationale": f"Stage `{stage_id}` is exploitation-facing but metadata lacks market/customer/ROI grounding. Require at least one exploitation artefact.",
                "role": self.role,
                "missing": "market evidence",
            }

        # Surface risk if high cost without revenue story
        cost_risk = any("cost" in str(r).lower() and "revenue" not in str(r).lower() for r in risks)  # type: ignore

        return {
            "vote": "approve",
            "rationale": f"Business view: stage `{stage_id}` market story {'present' if has_market else 'deferred — acceptable for early stage'}. Cost/Revenue risk flagged: {cost_risk}.",
            "role": self.role,
            "has_market": has_market,
            "stage_type": "exploitation" if is_exploitation else "other",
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
