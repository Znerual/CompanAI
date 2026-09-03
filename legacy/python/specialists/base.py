"""
Specialist base — each role contributes a scoped prompt section, tool allowlist,
and an `advise(proposal)` jury method.

Mirrors DSH `scope` primitive: persona shadows global deployment persona for
agents in that specialist's realm.

Guidelines reinitialization: `refresh_guidelines()` reloads `guidelines/*.md` +
specialist markdown without restarting the process.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

logger = logging.getLogger("companai.specialists.base")


@dataclass
class SpecialistContext:
    """Per-specialist context injection — what the specialist sees that others don't."""

    budget_snapshot: Optional[Dict[str, Any]] = None
    knowledge_hits: List[Dict[str, Any]] = field(default_factory=list)
    guideline_summaries: List[str] = field(default_factory=list)


class Specialist:
    """
    Base class for 5 roles: budget, scientific, engineering, business, management.

    Subclasses override `persona_md`, `tool_allowlist`, and `advise()`.
    """

    role: str = "general"
    display_name: str = "Generalist"
    persona_file: Optional[str] = None  # path under specialists_configs/
    tool_allowlist: List[str] = field(default_factory=list)  # type: ignore

    def __init__(self, ctx: any = None, config: Optional[Dict[str, Any]] = None):  # type: ignore
        self.ctx = ctx
        self.config = config or {}
        self._guideline_texts: Dict[str, str] = {}
        self._persona_text: str = ""
        self._load_persona()
        self._load_guidelines()

    # -- Prompt section -----------------------------------------------------

    @property
    def system_prompt_section(self) -> Dict[str, Any]:
        """Shape expected by `ctx.systemPrompt.section({name, order, text})`."""
        return {
            "name": f"specialist:{self.role}",
            "order": 10,  # after identity (0) but before tool guidance (100)
            "text": self.prompt_text(),
        }

    def prompt_text(self) -> str:
        parts = [f"# Role: {self.display_name} (`{self.role}`)"]
        if self._persona_text:
            parts.append(self._persona_text)
        if self._guideline_texts:
            parts.append("\n## Company Guidelines (injected)\n")
            for fname, txt in self._guideline_texts.items():
                parts.append(f"### {fname}\n{txt[:2000]}")
        parts.append(self._role_guidance())
        return "\n\n".join(parts)

    def _role_guidance(self) -> str:
        return f"You are the {self.display_name}. Stay in character. Only use tools: {', '.join(self.tool_allowlist) or 'any'}.\nProvide concise, evidence-backed reasoning."

    # -- Loading persona / guidelines ---------------------------------------

    def _load_persona(self) -> None:
        candidates = [
            Path(self.persona_file) if self.persona_file else None,
            Path(f"specialists_configs/{self.role}.md"),
            Path(f"companai/specialists/personas/{self.role}.md"),
            Path(__file__).parent / "personas" / f"{self.role}.md",
        ]
        for p in candidates:
            if p and p.exists():
                self._persona_text = p.read_text(encoding="utf-8")
                logger.info("Loaded persona for %s from %s", self.role, p)
                return
        logger.debug("No persona file found for %s — using fallback", self.role)
        self._persona_text = f"### {self.display_name}\nYou are responsible for {self.role} concerns. Be rigorous, auditable, and concise."

    def _load_guidelines(self, guidelines_dir: str = "guidelines") -> None:
        gdir = Path(guidelines_dir)
        if not gdir.exists():
            return
        for md in gdir.glob("*.md"):
            try:
                self._guideline_texts[md.name] = md.read_text(encoding="utf-8")
            except Exception as e:  # noqa: BLE001
                logger.warning("Failed to load guideline %s: %s", md, e)

    def refresh_guidelines(self, guidelines_dir: str = "guidelines") -> None:
        """Re-initialize specialist with latest guidelines (D-005)."""
        self._guideline_texts.clear()
        self._load_guidelines(guidelines_dir)
        logger.info("Specialist %s refreshed guidelines (%d files)", self.role, len(self._guideline_texts))

    # -- Jury advise --------------------------------------------------------

    def advise(self, proposal: any, context: Optional[SpecialistContext] = None) -> Dict[str, Any]:  # type: ignore
        """
        Called by DecisionChain.run_jury(). Must return:
          {vote: approve|reject|abstain, rationale, confidence_adjustment?, artefacts?}
        Base implementation provides a heuristic stub; subclasses override.
        """
        raise NotImplementedError

    # -- Tool gate ----------------------------------------------------------

    def can_use_tool(self, tool_name: str) -> bool:
        if not self.tool_allowlist:
            return True  # no restriction
        return tool_name in self.tool_allowlist or tool_name.split(":")[0] in self.tool_allowlist

    # -- Lifecycle ----------------------------------------------------------

    def register(self, ctx: any) -> None:  # type: ignore
        """Hook to register as service on ctx (called by registry)."""
        self.ctx = ctx
        if ctx and hasattr(ctx, "provide"):
            try:
                ctx.provide(self.role, self)
            except ValueError:
                pass  # already provided
        logger.info("Specialist %s registered (tools=%s)", self.role, self.tool_allowlist)

    def to_dict(self) -> Dict[str, Any]:
        return {"role": self.role, "display": self.display_name, "tools": getattr(self, "tool_allowlist", [])}
