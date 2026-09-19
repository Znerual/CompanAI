"""
Record a hyperparameter search into CompanAI from a training script.

A detector sweep is not an agent: it holds no tool set and no session, so it records its candidates over the same
HTTP API the console speaks. Nothing here imports CompanAI, and the only dependency is the standard library, so
this file can be copied next to a training script on a machine that has nothing else installed.

Two ways in.

Live, while a sweep runs:

    from companai_search import Search

    search = Search.open("detector config at 120 m", metric="map50_95", direction="max", project_id="drones")
    a, b = search.propose([
        {"move": "yolov8s @ 640", "config": {"model": "yolov8s", "imgsz": 640}},
        {"move": "yolov8s @ 1280", "config": {"model": "yolov8s", "imgsz": 1280}},
    ])
    for epoch, m in enumerate(train(a.config)):
        a.progress(f"epoch {epoch}", m["map50_95"], gpu_ms=m["gpu_ms_so_far"])
    a.scored(0.512, gpu_ms=2_400_000)
    b.abandoned("below its sibling at epoch 5", gpu_ms=400_000)

`progress` is what makes an early stop priceable later: without `gpu_ms` on it, a replay charges the whole run and
says its saving is conservative. Report what the run had actually spent at that point, never a share of the total.

After the fact, for sweeps that finished before any of this existed, use `import_search` — see `backfill.py`.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Iterable

DEFAULT_URL = os.environ.get("COMPANAI_URL", "http://127.0.0.1:3080")
DEFAULT_TOKEN = os.environ.get("COMPANAI_TOKEN", "")


class CompanaiError(RuntimeError):
    pass


def call(op: str, params: dict[str, Any] | None = None, *, url: str = DEFAULT_URL, token: str = DEFAULT_TOKEN, timeout: float = 30.0) -> Any:
    """One API call. Raises rather than returning a half-written record."""
    body = json.dumps({"op": op, "params": params or {}}).encode()
    request = urllib.request.Request(f"{url.rstrip('/')}/api", data=body, method="POST")
    request.add_header("content-type", "application/json")
    if token:
        request.add_header("authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            answer = json.loads(response.read().decode())
    except urllib.error.HTTPError as e:  # the server said no, and said why
        raise CompanaiError(f"{op}: HTTP {e.code} {e.read().decode()[:400]}") from e
    except urllib.error.URLError as e:
        raise CompanaiError(f"{op}: {e.reason}") from e
    if isinstance(answer, dict) and answer.get("error"):
        raise CompanaiError(f"{op}: {answer['error']}")
    return answer.get("result", answer) if isinstance(answer, dict) else answer


@dataclass
class Candidate:
    """One configuration under test. Methods mirror what the company records about it."""

    id: str
    move: str
    config: dict[str, Any] = field(default_factory=dict)
    _url: str = DEFAULT_URL
    _token: str = DEFAULT_TOKEN

    def progress(self, at_step: str, value: float, *, gpu_ms: float | None = None, wall_ms: float | None = None) -> None:
        """The objective measured part-way through, with what the run had spent by then."""
        self._signal("progress", at_step=at_step, value=value, gpu_ms=gpu_ms, wall_ms=wall_ms)

    def error(self, text: str, *, at_step: str | None = None) -> None:
        """What it died on, in the evaluator's own words. Do not reword it: a repair is diagnosed from this."""
        self._signal("error", at_step=at_step, text=text)

    def diagnostic(self, text: str, *, at_step: str | None = None) -> None:
        self._signal("diagnostic", at_step=at_step, text=text)

    def scored(self, score: float, *, gpu_ms: float | None = None, wall_ms: float | None = None, evaluations: int = 1) -> None:
        self._settle("scored", score=score, gpu_ms=gpu_ms, wall_ms=wall_ms, evaluations=evaluations)

    def abandoned(self, reason: str, *, gpu_ms: float | None = None, wall_ms: float | None = None, evaluations: int = 1) -> None:
        """Stopped on purpose. Report the cost: an early stop is only a saving if what it cost is on the record."""
        self._settle("abandoned", reason=reason, gpu_ms=gpu_ms, wall_ms=wall_ms, evaluations=evaluations)

    def failed(self, *, gpu_ms: float | None = None, wall_ms: float | None = None, evaluations: int = 1) -> None:
        """It broke. Record an `error` signal first, or nothing can repair it."""
        self._settle("failed", gpu_ms=gpu_ms, wall_ms=wall_ms, evaluations=evaluations)

    def _signal(self, kind: str, **kw: Any) -> None:
        params = {"candidate_id": self.id, "kind": kind}
        for name, value in (("at_step", kw.get("at_step")), ("text", kw.get("text")), ("value", kw.get("value")),
                            ("spent_gpu_ms", kw.get("gpu_ms")), ("spent_wall_ms", kw.get("wall_ms"))):
            if value is not None:
                params[name] = value
        call("search.signal", params, url=self._url, token=self._token)

    def _settle(self, outcome: str, **kw: Any) -> None:
        params: dict[str, Any] = {"candidate_id": self.id, "outcome": outcome}
        for name in ("score", "reason", "gpu_ms", "wall_ms", "evaluations"):
            if kw.get(name) is not None:
                params[name] = kw[name]
        call("search.settle", params, url=self._url, token=self._token)


@dataclass
class Search:
    id: str
    url: str = DEFAULT_URL
    token: str = DEFAULT_TOKEN

    @classmethod
    def open(cls, question: str, *, metric: str, direction: str = "max", project_id: str | None = None,
             floor: float | None = None, url: str = DEFAULT_URL, token: str = DEFAULT_TOKEN) -> "Search":
        params: dict[str, Any] = {"question": question, "metric": metric, "direction": direction}
        if project_id:
            params["project_id"] = project_id
        if floor is not None:
            params["floor"] = floor
        tree = call("search.open", params, url=url, token=token)
        return cls(id=tree["id"], url=url, token=token)

    def propose(self, candidates: Iterable[dict[str, Any]], *, parent: Candidate | None = None) -> list[Candidate]:
        """
        Record every configuration being chosen between, together and before any of them runs.

        Together matters. A sweep that reports one candidate at a time reports no choice at all, and the whole
        point of the record is what the winner was chosen over.
        """
        rows = [{"move": c["move"], **({"config": c["config"]} if c.get("config") else {})} for c in candidates]
        params: dict[str, Any] = {"search_id": self.id, "candidates": rows}
        if parent is not None:
            params["parent_id"] = parent.id
        made = call("search.propose", params, url=self.url, token=self.token)
        return [Candidate(id=n["id"], move=n["move"], config=n.get("config", {}), _url=self.url, _token=self.token) for n in made]

    def close(self, reason: str = "the sweep finished") -> None:
        call("search.close", {"id": self.id, "reason": reason}, url=self.url, token=self.token)


def import_search(payload: dict[str, Any], *, url: str = DEFAULT_URL, token: str = DEFAULT_TOKEN) -> dict[str, Any]:
    """Write down a sweep that already happened. See `backfill.py` for the shape of `payload`."""
    return call("search.import", payload, url=url, token=token)
