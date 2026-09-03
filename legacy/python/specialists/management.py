"""Management specialist — synthesizes jury, owns the gate."""

from __future__ import annotations

from typing import Any, Dict


class ManagementSpecialist:
    role = "management"
    display_name = "Management & Strategy Council"
    tool_allowlist = ["decision_review", "synthesis", "roadmap", "risk_model"]  # type: ignore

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
            self.tool_allowlist = ["decision_review"]  # type: ignore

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
        parts.append(
            "You own the gate. Synthesize specialist votes (budget, scientific, engineering, business), "
            "weigh risks, check budget+strategy fit, produce a crisp recommendation with next steps. "
            "You may request missing artefacts. You never approve without evidence."
        )
        return "\n\n".join(parts)

    def advise(self, proposal: Any, context: Any = None) -> Dict[str, Any]:  # type: ignore
        # Management synthesis: if proposal carries _jury, summarize it
        payload = proposal.payload if hasattr(proposal, "payload") else proposal  # type: ignore
        jury = payload.get("_jury", {}) if isinstance(payload, dict) else {}  # type: ignore
        votes = jury.get("votes", {}) if isinstance(jury, dict) else {}  # type: ignore
        synthesis = jury.get("synthesis", {}) if isinstance(jury, dict) else {}  # type: ignore

        if not votes:
            # No jury run yet → defer to jury
            return {
                "vote": "needs_discussion",
                "rationale": f"Stage `{getattr(proposal,'stage_id','?')}` reached management gate without jury. Run jury (budget/scientific/engineering/business) before management decides.",
                "role": self.role,
                "next": "run_jury",
            }

        rec = synthesis.get("recommendation", "needs_discussion")  # type: ignore
        if rec == "approve":
            return {
                "vote": "approve",
                "rationale": f"Management synthesis: jury recommends approve ({len(votes)} specialists). Tallies: {synthesis.get('tallies',{})}.",  # type: ignore
                "role": self.role,
                "jury": jury,
            }
        if rec == "reject":
            return {
                "vote": "reject",
                "rationale": f"Management synthesis: jury recommends reject. Review budget/scientific dissent.",
                "role": self.role,
                "jury": jury,
            }
        return {
            "vote": "needs_discussion",
            "rationale": f"Management synthesis: jury split ({synthesis.get('tallies',{})}), needs discussion. Ask for missing evidence and re-run gate.",
            "role": self.role,
            "jury": jury,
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
