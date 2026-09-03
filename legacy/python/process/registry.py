"""
ProcessRegistry — loads YAML processes, stores live ProcessRuns.

Mirrors DSH `ctx.companaiProcess` service.
- Pure: no LLM, no side effects.
- YAML is validated via Pydantic; errors fail loud.
- In-memory for 8h; add SQLite adapter once persistence needed.
"""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Dict, List, Optional

import yaml

from ..core.errors import ProcessError
from .models import Process, ProcessRun, ProcessState


class ProcessRegistry:
    name = "processRegistry"

    def __init__(self) -> None:
        self._processes: Dict[str, Process] = {}
        self._runs: Dict[str, ProcessRun] = {}

    # -- Process definitions -------------------------------------------------

    def register(self, process: Process) -> None:
        if process.id in self._processes:
            # allow version bump: replace only if version differs
            existing = self._processes[process.id]
            if existing.version == process.version:
                raise ProcessError(f"Process {process.id!r} v{process.version!r} already registered")
        self._processes[process.id] = process

    def get(self, process_id: str) -> Process:
        if process_id not in self._processes:
            raise ProcessError(f"Process {process_id!r} not found. Available: {list(self._processes)}")
        return self._processes[process_id]

    def list(self) -> List[Process]:
        return list(self._processes.values())

    def _git_info_for(self, path: Path) -> tuple[Optional[str], Optional[str]]:
        """Return (commit_hash, diff_text) for file relative to repo root, or (None,None) if not git."""
        try:
            import subprocess

            root = path.resolve()
            # walk up to find .git
            cur = root.parent
            git_root = None
            for _ in range(6):
                if (cur / ".git").exists() or (cur / ".git").is_file():
                    git_root = cur
                    break
                if cur.parent == cur:
                    break
                cur = cur.parent
            if not git_root:
                return None, None
            commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=git_root, capture_output=True, text=True, timeout=3)
            commit_hash = commit.stdout.strip()[:12] if commit.returncode == 0 else None
            diff = subprocess.run(["git", "diff", "--", str(path)], cwd=git_root, capture_output=True, text=True, timeout=3)
            diff_text = diff.stdout if diff.returncode == 0 and diff.stdout.strip() else None
            return commit_hash, diff_text
        except Exception:
            return None, None

    def load_yaml(self, path: Path | str) -> Process:
        p = Path(path)
        if not p.exists():
            raise ProcessError(f"YAML not found: {p}")
        data = yaml.safe_load(p.read_text(encoding="utf-8"))
        proc = Process.model_validate(data)
        # Git provenance: attach commit hash and capture diff as future artefact on first run
        commit, diff = self._git_info_for(p)
        if commit:
            proc.git_commit = commit
            # Store diff text in process itself for diff artefact creation at run time
            if diff:
                # Stash on private attr via model_extra would be lost; use run_context bootstrap via attribute
                proc.git_diff_artefact_id = None  # placeholder — ProcessEngine will create diff artefact on first run
                # Keep raw diff in a sidecar dict keyed by process id
                if not hasattr(self, "_pending_git_diffs"):
                    self._pending_git_diffs: dict[str, str] = {}  # type: ignore
                self._pending_git_diffs[proc.id] = diff  # type: ignore
        self.register(proc)
        return proc

    def load_dir(self, dir_path: Path | str) -> List[Process]:
        loaded: List[Process] = []
        for y in Path(dir_path).glob("*.yaml"):
            loaded.append(self.load_yaml(y))
        for y in Path(dir_path).glob("*.yml"):
            if y not in [p for p in Path(dir_path).glob("*.yaml")]:
                loaded.append(self.load_yaml(y))
        return loaded

    # -- Live runs -----------------------------------------------------------

    def create_run(
        self,
        process_id: str,
        session_id: Optional[str] = None,
        initiator: Optional[str] = None,
        run_context: Optional[dict] = None,
        project_id: Optional[str] = None,
    ) -> ProcessRun:
        proc = self.get(process_id)
        sid = session_id or str(uuid.uuid4())
        run_id = f"run_{uuid.uuid4().hex[:8]}"
        # first stage
        first = proc.stages[0].id if proc.stages else None
        # Resolve project_id: explicit > process.project_id > run_context project
        pid = project_id or proc.project_id or (run_context or {}).get("project_id")
        run = ProcessRun(
            id=run_id,
            process_id=proc.id,
            process_version=proc.version,
            session_id=sid,
            state=ProcessState.RUNNING,
            current_stage_id=first,
            initiator=initiator,
            run_context=run_context or {},
            project_id=pid,
        )
        self._runs[run_id] = run
        return run

    def get_run(self, run_id: str) -> ProcessRun:
        if run_id not in self._runs:
            raise ProcessError(f"Run {run_id!r} not found")
        return self._runs[run_id]

    def list_runs(self, process_id: Optional[str] = None) -> List[ProcessRun]:
        if process_id is None:
            return list(self._runs.values())
        return [r for r in self._runs.values() if r.process_id == process_id]

    def update_run(self, run: ProcessRun) -> None:
        run.updated_at = __import__("time").time()
        self._runs[run.id] = run

    def run_by_session(self, session_id: str) -> Optional[ProcessRun]:
        for r in self._runs.values():
            if r.session_id == session_id:
                return r
        return None
