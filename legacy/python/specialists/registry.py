"""SpecialistRegistry — holds the 5 roles, provides `get()` + jury dispatch."""

from __future__ import annotations

import logging
from typing import Dict, List, Optional

from .base import Specialist

logger = logging.getLogger("companai.specialists.registry")


class SpecialistRegistry:
    name = "specialistRegistry"

    def __init__(self, ctx: any = None):  # type: ignore
        self.ctx = ctx
        self._specs: Dict[str, Specialist] = {}

    def register(self, spec: Specialist) -> None:
        if spec.role in self._specs:
            logger.warning("Overwriting specialist %r", spec.role)
        self._specs[spec.role] = spec
        # also provider on ctx for `ctx.get(role)` shortcut
        if self.ctx and hasattr(self.ctx, "provide"):
            try:
                self.ctx.provide(spec.role, spec)
            except ValueError:
                pass
        # also register under `specialist:<role>`
        if self.ctx and hasattr(self.ctx, "provide"):
            try:
                self.ctx.provide(f"specialist:{spec.role}", spec)
            except ValueError:
                pass

    def get(self, role: str) -> Specialist:
        if role not in self._specs:
            raise KeyError(f"Specialist role {role!r} not registered. Available: {list(self._specs)}")
        return self._specs[role]

    def all_roles(self) -> List[str]:
        return list(self._specs.keys())

    def all(self) -> List[Specialist]:
        return list(self._specs.values())

    def advise_many(self, proposal: any, roles: List[str]) -> Dict[str, any]:  # type: ignore
        out: Dict[str, any] = {}
        for r in roles:
            try:
                out[r] = self.get(r).advise(proposal)
            except Exception as e:  # noqa: BLE001
                logger.exception("advise failed for %s: %s", r, e)
                out[r] = {"vote": "abstain", "rationale": f"error: {e}", "role": r}
        return out

    def refresh_all_guidelines(self, guidelines_dir: str = "guidelines") -> None:
        for s in self._specs.values():
            s.refresh_guidelines(guidelines_dir)

    def to_dict(self) -> Dict[str, any]:
        return {role: spec.to_dict() for role, spec in self._specs.items()}  # type: ignore
