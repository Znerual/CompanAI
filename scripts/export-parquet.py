#!/usr/bin/env python3
"""Convert an Export's JSONL shard into the columnar form a training pipeline reads.

Export writes text first, on purpose: what leaves the machine should be reviewable as text before it is packed
(ADR 0014). This is the second half of that — the same rows, columnar, compressed with zstd, with float columns
encoded by BYTE_STREAM_SPLIT because that is what makes per-token logprobs compress at all (ADR 0015).

Nothing here is lossy. Logprobs stay float32; quantising them would corrupt the importance ratios they were
collected for in the first place.

Usage:
  python3 scripts/export-parquet.py <export-dir-or-jsonl.zst> [-o out.parquet] [--db <sqlite>]

Passing --db joins each row's Scoring result into the output. Token ids are left out unless --with-token-ids is
given: a token id sequence decodes straight back to the prompt, including whatever Export redacted out of it, so
including them undoes the redaction boundary this script sits behind.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq


def unzstd(blob: bytes) -> bytes:
    """Decompress with the zstd CLI: node:zlib writes one frame per record, and only a standard decoder reads a
    concatenation of frames whole."""
    return subprocess.run(["zstd", "-d", "-c"], input=blob, capture_output=True, check=True).stdout


def read_frames(path: Path) -> list[dict]:
    """An export shard is concatenated zstd frames, one JSON object each."""
    text = unzstd(path.read_bytes()).decode("utf-8")
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def scores(db_path: Path) -> dict[str, dict]:
    con = sqlite3.connect(db_path)
    try:
        rows = con.execute("SELECT trace_id, data FROM trace_scores").fetchall()
    except sqlite3.OperationalError:
        return {}
    finally:
        con.close()
    out = {}
    for trace_id, data in rows:
        try:
            out[trace_id] = json.loads(unzstd(data).decode("utf-8"))
        except Exception as error:  # a score we cannot read is a score we leave out, never a failed export
            print(f"warning: could not read the score for {trace_id}: {error}", file=sys.stderr)
    return out


def to_table(rows: list[dict], score_by_trace: dict[str, dict], with_token_ids: bool = False) -> pa.Table:
    def part_texts(row, kind):
        return "".join(p.get("text", "") for p in row["trace"].get("parts", []) if p.get("type") == kind)

    columns = {
        "id": [r["trace"]["id"] for r in rows],
        "at": [r["trace"]["at"] for r in rows],
        "provider": [r["trace"]["request"]["provider"] for r in rows],
        "model": [r["trace"]["request"]["model"] for r in rows],
        "system": [r.get("system") for r in rows],
        "tools": [r.get("tools") for r in rows],
        "messages": [r.get("messages") for r in rows],
        # The answer in its parts, and the two halves separately: thinking is not the answer, and a training set
        # that folds them together teaches the model to say its reasoning out loud.
        "parts": [json.dumps(r["trace"].get("parts", [])) for r in rows],
        "answer_text": [part_texts(r, "text") for r in rows],
        "reasoning_text": [part_texts(r, "reasoning") for r in rows],
        "finish": [r["trace"]["finish"] for r in rows],
        # The shape the record was written in. Without it a missing top_p means either "this model had none" or
        # "we were not recording it yet", and nothing can tell the two apart.
        "schema_version": [r["trace"].get("schema_version", 0) for r in rows],
        "temperature": [r["trace"]["request"].get("temperature") for r in rows],
        "top_p": [r["trace"]["request"].get("top_p") for r in rows],
        "top_k": [r["trace"]["request"].get("top_k") for r in rows],
        "seed": [r["trace"]["request"].get("seed") for r in rows],
        # Whether the company chose the sampler or left it to the server. False means these rows may come from
        # different distributions with nothing else on the record to say so.
        "sampler_pinned": [bool(r["trace"]["request"].get("sampler_pinned")) for r in rows],
        "max_tokens": [r["trace"]["request"].get("max_tokens") for r in rows],
        "input_tokens": [(r["trace"].get("usage") or {}).get("input_tokens") for r in rows],
        "output_tokens": [(r["trace"].get("usage") or {}).get("output_tokens") for r in rows],
        "run_id": [r["trace"].get("run_id") for r in rows],
        "stage_id": [r["trace"].get("stage_id") for r in rows],
        "step_run_id": [r["trace"].get("step_run_id") for r in rows],
        "meeting_id": [r["trace"].get("meeting_id") for r in rows],
        "project_id": [r["trace"].get("project_id") for r in rows],
        "actor": [r["trace"].get("actor") for r in rows],
        "role": [r["trace"].get("role") for r in rows],
        "tier": [r["trace"].get("tier") for r in rows],
        "guidelines_version": [r["trace"].get("guidelines_version") for r in rows],
        "priority": [r["trace"].get("priority") for r in rows],
        "agent_loop": [bool(r["trace"].get("agent_loop")) for r in rows],
        # Where the call stood in its turn, and where its turn stood in the Attempt's Trajectory. Wall-clock time
        # cannot order either: turns of one loop land in the same millisecond and parallel steps interleave.
        "seq": [r["trace"].get("seq") for r in rows],
        "stage_run_id": [r["trace"].get("stage_run_id") for r in rows],
        "trajectory_index": [(r.get("position") or {}).get("index") for r in rows],
        "trajectory_of": [(r.get("position") or {}).get("of") for r in rows],
        # The step run this one repeats. A repeat is not a second answer to the same question.
        "supersedes": [(r.get("position") or {}).get("supersedes") for r in rows],
        # What the Attempt was worth as a lesson. Not a scalar on purpose: the weighing changes, the facts do not.
        "attempt": [(r.get("attempt") or {}).get("attempt") for r in rows],
        "outcome": [(r.get("attempt") or {}).get("outcome") for r in rows],
        "decided_by": [(r.get("attempt") or {}).get("decided_by") for r in rows],
        "label_provenance": [(r.get("attempt") or {}).get("provenance") for r in rows],
        "decision_reason": [(r.get("attempt") or {}).get("reason") for r in rows],
        "decision_delta": [json.dumps((r.get("attempt") or {}).get("delta")) if (r.get("attempt") or {}).get("delta") else None for r in rows],
        "jury": [json.dumps((r.get("attempt") or {}).get("jury")) if (r.get("attempt") or {}).get("jury") is not None else None for r in rows],
        "ratings": [json.dumps((r.get("attempt") or {}).get("ratings")) if (r.get("attempt") or {}).get("ratings") else None for r in rows],
        "execution": [json.dumps((r.get("attempt") or {}).get("execution")) if (r.get("attempt") or {}).get("execution") else None for r in rows],
    }
    schema_fields = [
        pa.field("id", pa.string()), pa.field("at", pa.float64()),
        pa.field("provider", pa.string()), pa.field("model", pa.string()),
        pa.field("system", pa.string()), pa.field("tools", pa.string()), pa.field("messages", pa.string()),
        pa.field("parts", pa.string()), pa.field("answer_text", pa.string()), pa.field("reasoning_text", pa.string()),
        pa.field("finish", pa.string()), pa.field("schema_version", pa.int32()),
        pa.field("temperature", pa.float32()), pa.field("top_p", pa.float32()), pa.field("top_k", pa.int32()),
        pa.field("seed", pa.int64()), pa.field("sampler_pinned", pa.bool_()),
        pa.field("max_tokens", pa.int32()),
        pa.field("input_tokens", pa.int32()), pa.field("output_tokens", pa.int32()),
        pa.field("run_id", pa.string()), pa.field("stage_id", pa.string()), pa.field("step_run_id", pa.string()),
        pa.field("meeting_id", pa.string()), pa.field("project_id", pa.string()), pa.field("actor", pa.string()),
        pa.field("role", pa.string()), pa.field("tier", pa.string()),
        pa.field("guidelines_version", pa.string()), pa.field("priority", pa.string()),
        pa.field("agent_loop", pa.bool_()),
        pa.field("seq", pa.int32()), pa.field("stage_run_id", pa.string()),
        pa.field("trajectory_index", pa.int32()), pa.field("trajectory_of", pa.int32()),
        pa.field("supersedes", pa.string()),
        pa.field("attempt", pa.int32()), pa.field("outcome", pa.string()), pa.field("decided_by", pa.string()),
        pa.field("label_provenance", pa.string()), pa.field("decision_reason", pa.string()),
        pa.field("decision_delta", pa.string()), pa.field("jury", pa.string()),
        pa.field("ratings", pa.string()), pa.field("execution", pa.string()),
    ]

    if score_by_trace:
        # Token ids are the prompt in another alphabet: writing them here would carry out exactly what redaction
        # took out, which is why they are opt-in and why the flag says so.
        if with_token_ids:
            columns["token_ids"] = [score_by_trace.get(r["trace"]["id"], {}).get("token_ids") for r in rows]
        columns["logprobs"] = [score_by_trace.get(r["trace"]["id"], {}).get("logprobs") for r in rows]
        columns["answer_from"] = [score_by_trace.get(r["trace"]["id"], {}).get("answer_from") for r in rows]
        columns["answer_logprob"] = [score_by_trace.get(r["trace"]["id"], {}).get("answer_logprob") for r in rows]
        columns["reproduced"] = [score_by_trace.get(r["trace"]["id"], {}).get("reproduced") for r in rows]
        schema_fields += [
            *([pa.field("token_ids", pa.list_(pa.int32()))] if with_token_ids else []),
            pa.field("logprobs", pa.list_(pa.float32())),
            pa.field("answer_from", pa.int32()),
            pa.field("answer_logprob", pa.float32()),
            pa.field("reproduced", pa.bool_()),
        ]

    schema = pa.schema(schema_fields)
    return pa.Table.from_pydict(columns, schema=schema)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path, help="an export directory, or one traces-*.jsonl.zst file")
    parser.add_argument("-o", "--out", type=Path, default=None)
    parser.add_argument("--db", type=Path, default=None, help="companai.sqlite, to join Scoring results in")
    parser.add_argument(
        "--with-token-ids", action="store_true",
        help="also write the scored token ids. They decode back to the UNREDACTED prompt; only pass this for a set "
             "that is staying on this machine.",
    )
    args = parser.parse_args()

    path = args.source
    if path.is_dir():
        shards = sorted(path.glob("traces-*.jsonl.zst"))
        if not shards:
            print(f"no export shard in {path}", file=sys.stderr)
            return 1
        path = shards[-1]

    rows = read_frames(path)
    if not rows:
        print(f"{path} holds no rows", file=sys.stderr)
        return 1

    score_by_trace = scores(args.db) if args.db else {}
    table = to_table(rows, score_by_trace, args.with_token_ids)
    out = args.out or path.with_suffix("").with_suffix(".parquet")
    # BYTE_STREAM_SPLIT is what makes a column of float logprobs compress; on everything else it would not help.
    # Two details decide whether it is actually applied, and both fail silently when they are wrong:
    #   - it only takes effect where dictionary encoding is off, and dictionary is parquet's default, so the
    #     dictionary columns are given as a LIST (meaning: only these) rather than as a per-column map;
    #   - a float inside a list column is named by its leaf path (`logprobs.list.element`), not by the column name.
    # Check `ParquetFile(out).metadata.row_group(0).column(i).encodings` after changing any of this.
    float_columns = []
    for field in table.schema:
        if pa.types.is_floating(field.type):
            float_columns.append(field.name)
        elif pa.types.is_list(field.type) and pa.types.is_floating(field.type.value_type):
            float_columns.append(f"{field.name}.list.element")
    pq.write_table(
        table, out,
        compression="zstd", compression_level=10,
        use_dictionary=["provider", "model", "finish", "role", "tier", "priority", "guidelines_version",
                        "outcome", "decided_by", "label_provenance", "stage_run_id"],
        use_byte_stream_split=float_columns or None,
        version="2.6",
    )
    size = out.stat().st_size
    print(f"{len(rows)} rows -> {out} ({size / 1024:.1f} KiB)")
    print(f"byte_stream_split on: {', '.join(float_columns) or '(no float columns; run scoring first)'}")
    if score_by_trace:
        joined = sum(1 for r in rows if r["trace"]["id"] in score_by_trace)
        print(f"scores joined: {joined}/{len(rows)}")
        print("token ids: written (they decode to the unredacted prompt)" if args.with_token_ids else "token ids: left out")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
