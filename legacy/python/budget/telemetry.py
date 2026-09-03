"""
BudgetTelemetry — per-step fine-grained telemetry that feeds BudgetGovernor.

Wraps tool executions + LLM hops, records wall_ms and rss_mb (via psutil if present).
No hard dependency on psutil — falls back to resource+os fallback.
"""

from __future__ import annotations

import time
from typing import Any, Dict, Optional


def _mem_mb() -> float:
    try:
        import psutil  # type: ignore

        return psutil.Process().memory_info().rss / 1024 / 1024
    except Exception:
        try:
            import resource  # type: ignore

            return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
        except Exception:
            return 0.0


class BudgetTelemetry:
    name = "budgetTelemetry"

    def __init__(self, ctx: Any | None = None) -> None:  # type: ignore
        self.ctx = ctx
        self._marks: Dict[str, float] = {}

    def mark_start(self, key: str) -> None:
        self._marks[key] = time.time()
        if self.ctx:
            self.ctx.emit("companai/telemetry:mark", {"key": key})

    def mark_end(self, key: str) -> Dict[str, Any]:
        t0 = self._marks.pop(key, time.time())
        wall_ms = (time.time() - t0) * 1000.0
        mem = _mem_mb()
        rec = {"key": key, "wall_ms": round(wall_ms, 1), "memory_mb": round(mem, 1)}
        if self.ctx:
            self.ctx.emit("companai/telemetry:record", rec)
        return rec

    def wrap(self, key: str, fn: Any, *args: Any, **kwargs: Any) -> Any:  # type: ignore
        self.mark_start(key)
        try:
            out = fn(*args, **kwargs)
            return out
        finally:
            self.mark_end(key)
