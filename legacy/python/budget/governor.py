"""
BudgetGovernor — token / compute / memory expert that enforces cost before LLM spend.

Mirrors AgentForge pre-flight (twice) pattern:
  1. Before spawning worker batch (N parallel steps), pessimistically reserve
     worst-case: N * (max_input + max_output) * price + N*overhead
  2. Before each model call, reserve conservative input headroom + max_output,
     reconcile after provider reports usage.

Pricing table is local list-price estimate (not invoice), configured via `pricing.yaml`.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Optional

import yaml

from ..core.errors import BudgetExceeded

logger = logging.getLogger("companai.budget.governor")


@dataclass
class ModelPricing:
    input_per_1k: float  # USD per 1k input tokens
    output_per_1k: float  # USD per 1k output tokens
    mem_mb_per_1k: float = 0.5  # heuristic memory
    compute_ms_per_1k: float = 80.0


@dataclass
class PricingTable:
    """
    Price list — load from `pricing.yaml` or use defaults.
    """

    models: Dict[str, ModelPricing] = field(default_factory=dict)
    default: ModelPricing = field(default_factory=lambda: ModelPricing(input_per_1k=0.002, output_per_1k=0.006))

    @classmethod
    def load(cls, path: Path | str = "pricing.yaml") -> "PricingTable":
        p = Path(path)
        if not p.exists():
            logger.info("No pricing.yaml at %s — using defaults", p)
            return cls(models={"default": ModelPricing(input_per_1k=0.002, output_per_1k=0.006)})
        data = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
        models: Dict[str, ModelPricing] = {}
        for name, spec in (data.get("models") or {}).items():
            models[name] = ModelPricing(
                input_per_1k=float(spec.get("input_per_1k", 0.002)),
                output_per_1k=float(spec.get("output_per_1k", 0.006)),
                mem_mb_per_1k=float(spec.get("mem_mb_per_1k", 0.5)),
                compute_ms_per_1k=float(spec.get("compute_ms_per_1k", 80)),
            )
        default_spec = data.get("default", {})
        default = ModelPricing(
            input_per_1k=float(default_spec.get("input_per_1k", 0.002)),
            output_per_1k=float(default_spec.get("output_per_1k", 0.006)),
        )
        return cls(models=models, default=default)

    def for_model(self, model: str) -> ModelPricing:
        return self.models.get(model, self.models.get("default", self.default))


@dataclass
class BudgetState:
    budget_usd: float = 10.0
    spent_usd: float = 0.0
    spent_input_tokens: int = 0
    spent_output_tokens: int = 0
    spent_compute_ms: float = 0.0
    peak_memory_mb: float = 0.0
    calls: int = 0

    @property
    def remaining_usd(self) -> float:
        return max(0.0, self.budget_usd - self.spent_usd)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "budget_usd": self.budget_usd,
            "spent_usd": round(self.spent_usd, 6),
            "remaining_usd": round(self.remaining_usd, 6),
            "spent_input_tokens": self.spent_input_tokens,
            "spent_output_tokens": self.spent_output_tokens,
            "spent_compute_ms": round(self.spent_compute_ms, 1),
            "peak_memory_mb": round(self.peak_memory_mb, 1),
            "calls": self.calls,
            "burn_rate": round(self.spent_usd / max(self.budget_usd, 1e-9), 3),
        }


class BudgetGovernor:
    """
    `ctx.companaiBudget` — wraps LLM calls and stage advances.
    """

    name = "budgetGovernor"

    def __init__(
        self,
        pricing: Optional[PricingTable] = None,
        state: Optional[BudgetState] = None,
        ctx: Any | None = None,  # type: ignore
        sessions: Any | None = None,  # type: ignore
        metrics: Any | None = None,  # type: ignore
    ):
        self.pricing = pricing or PricingTable.load()
        self.state = state or BudgetState()
        self.ctx = ctx
        self.sessions = sessions
        self.metrics = metrics
        # Settings mirrored after AgentForge
        self.max_input_headroom = 2000
        self.max_output_reserve = 2048
        self.per_worker_mem_overhead_mb = 50

    # -- Static price helpers ----------------------------------------------

    def cost_for(self, model: str, input_tokens: int, output_tokens: int) -> float:
        p = self.pricing.for_model(model)
        return (input_tokens / 1000.0) * p.input_per_1k + (output_tokens / 1000.0) * p.output_per_1k

    def estimate_input_tokens(self, text: str) -> int:
        """Fallback when tokenizer not available: 1 token ≈ 4 chars."""
        # Try tiktoken if present
        try:
            import tiktoken  # type: ignore

            enc = tiktoken.get_encoding("cl100k_base")
            return len(enc.encode(text))
        except Exception:
            return max(1, len(text) // 4)

    # -- Pre-flight (D-008, bite 1) ----------------------------------------

    def preflight(self, stage: Any, run: Any, model: str = "default", max_output: Optional[int] = None) -> Dict[str, Any]:  # type: ignore
        """
        Before stage execution: worst-case reserve for all steps in stage.
        Raises BudgetExceeded if not enough budget — caller must BLOCK_BUDGET.
        """
        num_workers = max(1, len(getattr(stage, "steps", []) or [1]))
        max_out = max_output or self.max_output_reserve
        # pessimistic input per worker
        # Use stage description + comments as proxy for prompt length
        desc = ""
        if hasattr(stage, "metadata"):
            desc = (stage.metadata.description or "") + " " + (stage.metadata.comments or "")  # type: ignore
        input_tokens_est = self.estimate_input_tokens(desc) + self.max_input_headroom
        p = self.pricing.for_model(model)
        worst_usd = num_workers * self.cost_for(model, input_tokens_est, max_out)
        worst_mem = num_workers * (p.mem_mb_per_1k * (input_tokens_est + max_out) / 1000.0 + self.per_worker_mem_overhead_mb)

        remaining = self.state.remaining_usd
        if worst_usd > remaining:
            raise BudgetExceeded(
                f"Budget pre-flight blocked: worst_case ${worst_usd:.4f} "
                f"(workers={num_workers}, input≈{input_tokens_est}, output={max_out}, model={model}) "
                f"> remaining ${remaining:.4f} (spent ${self.state.spent_usd:.4f}/{self.state.budget_usd:.2f}) "
                f"for stage {getattr(stage,'id','?')}."
            )
        logger.info("Budget pre-flight pass: worst $%.4f ≤ remaining $%.4f (workers=%d) stage=%s", worst_usd, remaining, num_workers, getattr(stage, "id", "?"))
        return {"worst_case_usd": round(worst_usd, 6), "remaining_usd": round(remaining, 6), "workers": num_workers, "worst_mem_mb": round(worst_mem, 1)}

    # -- Per-call reserve (bite 2) -----------------------------------------

    def reserve_for_call(self, model: str, prompt: str, max_tokens: Optional[int] = None) -> float:
        """Reserve headroom before LLM call; returns estimated cost (deduct pessimistically, then reconcile)."""
        inp = self.estimate_input_tokens(prompt)
        out = max_tokens or self.max_output_reserve
        est = self.cost_for(model, inp, out)
        if est > self.state.remaining_usd:
            raise BudgetExceeded(f"Per-call budget reserve ${est:.4f} > remaining ${self.state.remaining_usd:.4f} for model {model!r}")
        # pessimistically deduct
        self.state.spent_usd += est
        self.state.spent_input_tokens += inp
        self.state.calls += 1
        logger.debug("Budget reserved $%.5f for %s (inp=%d out=%d)", est, model, inp, out)
        return est

    def reconcile(self, model: str, reserved_usd: float, actual_input: int, actual_output: int, compute_ms: float = 0, memory_mb: float = 0) -> Dict[str, Any]:
        """
        After provider reports real usage, correct the pessimistic reservation.
        """
        actual = self.cost_for(model, actual_input, actual_output)
        delta = actual - reserved_usd  # could be negative (refund)
        self.state.spent_usd += delta
        # correct token counts (replace estimated input with actual)
        # We previously added estimated; adjust by diff — simpler: subtract est inp and add actual
        # But we didn't track per-call est inp separately; approximate by adjusting only usd
        self.state.spent_output_tokens += actual_output
        self.state.spent_compute_ms += compute_ms
        if memory_mb:
            self.state.peak_memory_mb = max(self.state.peak_memory_mb, memory_mb)
        if self.sessions:
            from ..core.session import SessionEventType

            self.sessions.append(
                "system",
                SessionEventType.BUDGET_RECORD,
                payload={
                    "model": model,
                    "actual_input": actual_input,
                    "actual_output": actual_output,
                    "usd": round(actual, 6),
                    "reserved": round(reserved_usd, 6),
                    "delta": round(delta, 6),
                    "compute_ms": compute_ms,
                    "memory_mb": memory_mb,
                },
                actor="budget",
            )
        if self.metrics:
            try:
                self.metrics.inc("companai_llm_calls_total", 1, labels={"model": model})  # type: ignore
                self.metrics.observe("companai_llm_cost_usd", actual, labels={"model": model})  # type: ignore
            except Exception:
                pass
        logger.info("Budget reconcile model=%s actual=$%.5f (reserved $%.5f Δ $%.5f) inp=%d out=%d", model, actual, reserved_usd, delta, actual_input, actual_output)
        return {"actual_usd": round(actual, 6), "delta": round(delta, 6), "state": self.state.to_dict()}

    # -- Reporting -----------------------------------------------------------

    def snapshot(self) -> Dict[str, Any]:
        return self.state.to_dict()

    def set_budget(self, usd: float) -> None:
        self.state.budget_usd = float(usd)
        logger.info("Budget set to $%.2f", usd)

    @property
    def burn_rate(self) -> float:
        return self.state.spent_usd / max(self.state.budget_usd, 1e-9)

    def report_for_management(self) -> str:
        s = self.state
        br = s.spent_usd / max(s.budget_usd, 1e-9)
        return (
            f"# Budget report\n"
            f"- Cap: ${s.budget_usd:.2f} • Spent: ${s.spent_usd:.4f} → **remaining ${s.remaining_usd:.2f}** ({br*100:.1f}% burned)\n"
            f"- Tokens in/out: {s.spent_input_tokens} / {s.spent_output_tokens}\n"
            f"- Calls: {s.calls} • Compute: {s.spent_compute_ms:.0f}ms • Peak mem: {s.peak_memory_mb:.0f}MB\n"
        )
