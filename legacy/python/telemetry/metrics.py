"""
Lightweight metrics — Prometheus-style counters/histograms via in-memory dicts.
No external dependency required; `GET /metrics` renders text exposition format.
"""

from __future__ import annotations

import time
from collections import defaultdict, Counter
from typing import Dict


class MetricsRegistry:
    def __init__(self) -> None:
        self._counters: Counter = Counter()
        self._histograms: Dict[str, list[float]] = defaultdict(list)
        self._gauges: Dict[str, float] = {}

    def inc(self, name: str, amount: float = 1, labels: Dict[str, str] | None = None) -> None:
        key = self._key(name, labels)
        self._counters[key] += amount

    def observe(self, name: str, value: float, labels: Dict[str, str] | None = None) -> None:
        key = self._key(name, labels)
        self._histograms[key].append(value)

    def gauge_set(self, name: str, value: float, labels: Dict[str, str] | None = None) -> None:
        key = self._key(name, labels)
        self._gauges[key] = value

    def _key(self, name: str, labels: Dict[str, str] | None) -> str:
        if not labels:
            return name
        parts = ",".join(f'{k}="{v}"' for k, v in sorted(labels.items()))
        return f"{name}{{{parts}}}"

    def render_prometheus(self) -> str:
        lines: list[str] = []
        for k, v in self._counters.items():
            lines.append(f"# TYPE {k.split('{')[0]} counter")
            lines.append(f"{k} {v}")
        for k, v in self._gauges.items():
            lines.append(f"# TYPE {k.split('{')[0]} gauge")
            lines.append(f"{k} {v}")
        for k, vs in self._histograms.items():
            base = k.split("{")[0]
            lines.append(f"# TYPE {base} histogram")
            for val in vs:
                lines.append(f"{k} {val}")
            if vs:
                lines.append(f"{k}_count {len(vs)}")
                lines.append(f"{k}_sum {sum(vs)}")
        return "\n".join(lines) + "\n" if lines else ""

    def snapshot(self) -> Dict[str, object]:
        return {
            "counters": dict(self._counters),
            "gauges": dict(self._gauges),
            "histograms": {k: {"count": len(v), "sum": sum(v), "avg": (sum(v)/len(v) if v else 0)} for k, v in self._histograms.items()},
        }
