#!/usr/bin/env python3
"""
Write finished training runs into CompanAI as a `Search tree`, from the logs they left behind.

The company has GPU-months of detector runs on disk that predate any of this. They are the corpus a replay needs,
and none of them called a tool while they ran, so the only way in is afterwards. This reads a directory of runs,
reconstructs one search out of them, and posts it to `search.import`.

    python3 scripts/backfill_searches.py /path/to/runs --question "detector config at 120 m" --project drones
    python3 scripts/backfill_searches.py /path/to/runs ... --commit

Without `--commit` it prints what it would write and posts nothing. Read that output before committing: every run
it could not read is named, and so is every value it refused to guess.

## What it refuses to invent

The one number that decides whether a replay can price an early stop is what a run had spent by the epoch it was
stopped at. Ultralytics records elapsed wall-clock per epoch (`time`), and does not record GPU time at all. So
wall-clock goes in and `gpu_ms` stays absent, rather than being derived from it — a run that shared a GPU or sat
in a loader did not spend the wall clock on the GPU, and a replay told otherwise would report a saving nobody
made. A tree imported without `gpu_ms` still replays; it charges stops in full and says its numbers are
conservative, which is the honest answer rather than a flattering one.

Likewise a run whose logs are unreadable is reported and skipped. It is not imported as `failed`: failed means
the company watched it break, and "we cannot read this directory" is a different fact.

## Layouts it understands

* **Ultralytics YOLO** — a run directory holding `args.yaml` and `results.csv`. The config comes from `args.yaml`,
  the per-epoch objective from the `metrics/mAP50-95(B)` column, elapsed time from `time` where present.
* **Manifest** — a `runs.json` in the root, for anything else: a list of
  `{"key", "move", "config", "outcome", "score", "epochs": [{"at_step", "value", "wall_ms"}], "cost": {...}}`.
  Written by hand or by a one-off adapter, and the same shape this script builds internally.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from companai_search import CompanaiError, import_search  # noqa: E402

# Ultralytics writes the objective under one of these, depending on the version and the task.
MAP_COLUMNS = ("metrics/mAP50-95(B)", "metrics/mAP50-95", "metrics/mAP_0.5:0.95", "metrics/mAP50-95(M)")
TIME_COLUMNS = ("time",)


def read_yaml_ish(path: Path) -> dict[str, Any]:
    """
    `args.yaml` without a YAML dependency: it is a flat `key: value` dump, which is all this needs.

    Anything that is not flat is left as the raw string rather than parsed loosely — the config is evidence about
    what was run, and half-parsing it would put a wrong value on the record.
    """
    out: dict[str, Any] = {}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.split("#", 1)[0].rstrip()
        if not line or line.startswith((" ", "\t", "-")) or ":" not in line:
            continue
        key, _, value = line.partition(":")
        value = value.strip()
        if value in ("", "null", "None"):
            out[key.strip()] = None
        elif value in ("true", "True"):
            out[key.strip()] = True
        elif value in ("false", "False"):
            out[key.strip()] = False
        else:
            try:
                out[key.strip()] = int(value)
            except ValueError:
                try:
                    out[key.strip()] = float(value)
                except ValueError:
                    out[key.strip()] = value.strip("'\"")
    return out


def read_results(path: Path) -> tuple[list[dict[str, float]], str | None]:
    """Per-epoch rows as (epoch, objective, elapsed seconds). Returns the rows and which column the objective came from."""
    rows: list[dict[str, float]] = []
    column: str | None = None
    with path.open(newline="", encoding="utf-8", errors="replace") as handle:
        for raw in csv.DictReader(handle):
            clean = {(k or "").strip(): (v or "").strip() for k, v in raw.items()}
            if column is None:
                column = next((c for c in MAP_COLUMNS if c in clean), None)
            if column is None:
                continue
            try:
                value = float(clean[column])
            except (KeyError, ValueError):
                continue
            row: dict[str, float] = {"epoch": float(clean.get("epoch", len(rows))), "value": value}
            for time_column in TIME_COLUMNS:
                if clean.get(time_column):
                    try:
                        row["elapsed_s"] = float(clean[time_column])
                    except ValueError:
                        pass
            rows.append(row)
    return rows, column


def candidate_from_run(directory: Path, *, direction: str) -> tuple[dict[str, Any] | None, str | None]:
    """One run directory as an imported candidate, or a reason it could not be read."""
    args_path = directory / "args.yaml"
    results_path = directory / "results.csv"
    if not args_path.exists():
        return None, f"{directory.name}: no args.yaml"
    config = read_yaml_ish(args_path)
    if not results_path.exists():
        # Trained nothing, or died before its first epoch. Either way the log says it started and stopped.
        return {
            "key": directory.name,
            "move": directory.name,
            "config": config,
            "outcome": "failed",
            "signals": [{"kind": "error", "text": "no results.csv: the run produced no epoch"}],
        }, None

    rows, column = read_results(results_path)
    if not rows:
        return None, f"{directory.name}: results.csv holds no readable objective column ({', '.join(MAP_COLUMNS)})"

    signals = []
    for row in rows:
        signal: dict[str, Any] = {"kind": "progress", "at_step": f"epoch {int(row['epoch'])}", "value": row["value"]}
        if "elapsed_s" in row:
            # Wall clock only. Ultralytics does not record GPU time, and deriving it from this would invent the
            # one number a replay uses to price an early stop.
            signal["cost_so_far"] = {"wall_ms": row["elapsed_s"] * 1000}
        signals.append(signal)

    best = max(r["value"] for r in rows) if direction == "max" else min(r["value"] for r in rows)
    cost: dict[str, Any] = {"evaluations": 1}
    if "elapsed_s" in rows[-1]:
        cost["wall_ms"] = rows[-1]["elapsed_s"] * 1000
    return {
        "key": directory.name,
        "move": directory.name,
        "config": config,
        "outcome": "scored",
        "score": best,
        "cost": cost,
        "signals": signals,
        "at": int(args_path.stat().st_mtime * 1000),
        "settled_at": int(results_path.stat().st_mtime * 1000),
    }, None


def collect(root: Path, *, direction: str) -> tuple[list[dict[str, Any]], list[str]]:
    manifest = root / "runs.json"
    if manifest.exists():
        return json.loads(manifest.read_text()), []
    candidates, skipped = [], []
    for directory in sorted(p for p in root.iterdir() if p.is_dir()):
        candidate, why = candidate_from_run(directory, direction=direction)
        if candidate:
            candidates.append(candidate)
        elif why:
            skipped.append(why)
    return candidates, skipped


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("root", type=Path, help="directory holding one subdirectory per run, or a runs.json")
    parser.add_argument("--question", required=True, help="what this sweep was searching for, in one line")
    parser.add_argument("--metric", default="map50_95")
    parser.add_argument("--direction", default="max", choices=["max", "min"])
    parser.add_argument("--project", default=None, help="project id to book the search to")
    parser.add_argument("--url", default=None)
    parser.add_argument("--commit", action="store_true", help="actually post it; without this, nothing is written")
    args = parser.parse_args()

    if not args.root.is_dir():
        print(f"{args.root} is not a directory", file=sys.stderr)
        return 2

    candidates, skipped = collect(args.root, direction=args.direction)
    if not candidates:
        print("nothing to import", file=sys.stderr)
        for why in skipped:
            print(f"  skipped {why}", file=sys.stderr)
        return 1

    scored = [c for c in candidates if c.get("outcome") == "scored"]
    priced = [c for c in candidates if any(s.get("cost_so_far") for s in c.get("signals", []))]
    print(f"{len(candidates)} candidate(s): {len(scored)} scored, {len(candidates) - len(scored)} without a result")
    print(f"{len(priced)} carry what they had spent per epoch; the rest will be charged in full when replayed")
    for why in skipped:
        print(f"  skipped {why}")
    if len(candidates) == 1:
        print("warning: one candidate is not a search. A replay needs to see what the winner was chosen over.")

    payload = {
        "question": args.question,
        "metric": args.metric,
        "direction": args.direction,
        "candidates": candidates,
        "source": str(args.root),
        "closed_reason": "imported from logs of a sweep that had already finished",
        **({"project_id": args.project} if args.project else {}),
    }
    if not args.commit:
        print("\ndry run: pass --commit to write it")
        return 0
    try:
        result = import_search(payload, **({"url": args.url} if args.url else {}))
    except CompanaiError as e:
        print(f"import failed: {e}", file=sys.stderr)
        return 1
    print(f"imported {result['candidates']} candidate(s) as {result['tree']['id']}")
    for defect in result.get("defects", []):
        print(f"  not replayable: {defect}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
