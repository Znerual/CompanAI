"""Engineering expert — real-world implementation."""

from __future__ import annotations

from typing import Any, Dict


class EngineeringSpecialist:
    role = "engineering"
    display_name = "Engineering & Implementation Lead"
    tool_allowlist = ["code_search", "sandbox", "test_runner", "ci", "deploy_check", "fs"]  # type: ignore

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
            self.tool_allowlist = ["sandbox", "test_runner"]  # type: ignore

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
        parts.append("You ship reliable systems. Challenge hand-wavy specs, demand interfaces, test plans, and rollback stories.")
        return "\n\n".join(parts)

    def advise(self, proposal: Any, context: Any = None) -> Dict[str, Any]:  # type: ignore
        payload = proposal.payload if hasattr(proposal, "payload") else proposal  # type: ignore
        md = payload.get("stage_metadata", {}) if isinstance(payload, dict) else {}  # type: ignore
        checklist = md.get("checklist", []) if isinstance(md, dict) else []  # type: ignore
        outputs = md.get("outputs", []) if isinstance(md, dict) else []  # type: ignore
        description = md.get("description", "") if isinstance(md, dict) else ""  # type: ignore

        # Flag missing engineering due diligence
        has_tests = any("test" in str(x).lower() for x in checklist + outputs)  # type: ignore
        has_contract = any(k in str(description).lower() for k in ["interface", "api", "spec", "contract"])  # type: ignore

        if not has_tests and getattr(proposal, "gate_type", "") == "management":  # type: ignore
            return {
                "vote": "needs_discussion",
                "rationale": f"Stage `{getattr(proposal, 'stage_id','?')}` lacks test/contract evidence for a management gate. Require before approval: interface spec or test plan artefact.",
                "role": self.role,
                "missing": "test/interface",
            }

        return {
            "vote": "approve",
            "rationale": f"Engineering view: stage `{getattr(proposal,'stage_id','?')}` implementable. Tests: {has_tests}, Interface: {has_contract}.",
            "role": self.role,
            "has_tests": has_tests,
            "has_contract": has_contract,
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
