"""
Persona instance model — role × project × characterId (Q1 answer: Option A expanded).

Hierarchy:
  - Role (scientific, engineering, …) defines shared `tool_allowlist` + base persona prompt.
  - Project (e.g. "qwen-eval") scopes a cohort of characters.
  - CharacterId (e.g. "dr-aris-2", "mira-junior") disambiguates multiple personas per role per project.
  - Instance ephemeral state lives per `run`.

Memory topology (instance → project → role shared → global guidelines):

  Global guidelines (companai/guidelines/*.md) — read-only doctrine, injected to all.
  Role shared pool — per-role collective insights. Any instance may propose an insight;
                    promotion to pool requires management gate or explicit `promote()`.
  Project memory — per-project findings (KnowledgeStore filtered by project_id).
  Instance memory — private episodic memory for this character on this project.
  Run transient — session transcript for this run.

We implement:
  - `PersonaInstance` (role+project+character, with scoped KnowledgeStore handles)
  - `Project` registry
  - `SharedMemoryPool` per role
  - `PersonaInstanceStore` managing creation, lookup, and prompt assembly.

Every gate decision and artefact stores a participant snapshot:
  ParticipantSnapshot { instance_id, role, characterId, projectId,
                       personaVersion (hash of prompt+guidelines), memorySnapshotId,
                       modelId }

This lets us re-instantiate the exact persona profile later for discussion (Q2).
"""

from __future__ import annotations

import hashlib
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field


def _hash_text(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:12]


# ---------------------------------------------------------------------------
# Project
# ---------------------------------------------------------------------------

class Project(BaseModel):
    id: str = Field(description="kebab-case, e.g. 'qwen-eval'")
    display_name: str
    description: Optional[str] = None
    # which processes belong to this project (DAG roots)
    process_ids: List[str] = Field(default_factory=list)
    created_at: float = Field(default_factory=time.time)
    created_by: str = "human"
    # optional: seniority ordering — higher level = more senior
    # e.g. {"scientific": {"dr-aris": 3, "dr-chen": 1}} 3=senior
    seniority: Dict[str, Dict[str, int]] = Field(default_factory=dict)


class ProjectStore(BaseModel):
    projects: Dict[str, Project] = Field(default_factory=dict)

    def create(self, project: Project) -> Project:
        if project.id in self.projects:
            raise ValueError(f"Project {project.id!r} already exists")
        self.projects[project.id] = project
        return project

    def get(self, project_id: str) -> Project:
        if project_id not in self.projects:
            raise KeyError(f"Project {project_id!r} not found")
        return self.projects[project_id]

    def list(self) -> List[Project]:
        return list(self.projects.values())

    def add_process(self, project_id: str, process_id: str) -> None:
        proj = self.get(project_id)
        if process_id not in proj.process_ids:
            proj.process_ids.append(process_id)


# ---------------------------------------------------------------------------
# Persona instance
# ---------------------------------------------------------------------------

class PersonaInstance(BaseModel):
    """
    role × project × characterId — the unit that participates in gates.
    The characterId is stable for a human-named persona (e.g. "mira-junior").
    """

    id: str = Field(description="computed as role:project:characterId")
    role: str
    project_id: str
    character_id: str
    display_name: Optional[str] = None
    # Persona version tracking
    persona_version: str = Field(default="", description="hash of role persona + guidelines at creation")
    persona_text: str = ""
    guideline_hash: str = ""
    # Seniority level: higher = more senior, influences jury weighting future
    seniority: int = 1
    created_at: float = Field(default_factory=time.time)
    created_by: str = "human"
    # Memory slices — counters for quick stats (actual content lives in KnowledgeStore)
    instance_memory_count: int = 0
    # Active run binding (optional)
    active_run_id: Optional[str] = None
    model: Optional[str] = None

    @classmethod
    def make_id(cls, role: str, project_id: str, character_id: str) -> str:
        return f"{role}:{project_id}:{character_id}"

    @classmethod
    def create(
        cls,
        role: str,
        project_id: str,
        character_id: str,
        persona_text: str,
        guideline_hash: str,
        display_name: Optional[str] = None,
        seniority: int = 1,
        created_by: str = "human",
        model: Optional[str] = None,
    ) -> "PersonaInstance":
        pid = cls.make_id(role, project_id, character_id)
        version = _hash_text(f"{role}|{persona_text}|{guideline_hash}|{model or ''}")
        return cls(
            id=pid,
            role=role,
            project_id=project_id,
            character_id=character_id,
            display_name=display_name or character_id,
            persona_text=persona_text,
            persona_version=version,
            guideline_hash=guideline_hash,
            seniority=seniority,
            created_by=created_by,
            model=model,
        )

    def snapshot(self) -> Dict[str, Any]:
        """Compact snapshot stored on artefact/decision for exact re-instantiation."""
        return {
            "instance_id": self.id,
            "role": self.role,
            "character_id": self.character_id,
            "project_id": self.project_id,
            "display_name": self.display_name,
            "persona_version": self.persona_version,
            "guideline_hash": self.guideline_hash,
            "seniority": self.seniority,
            "model": self.model,
        }


class SharedMemoryPool(BaseModel):
    """
    Per-role collective insights. Written via `promote(instance_memory_id)`.
    Reads are open to any instance of that role (or optionally any role, via project memory).
    Promotion requires management-grade gate; we track who promoted and when.
    """

    role: str
    insights: List[Dict[str, Any]] = Field(default_factory=list)

    def promote(
        self,
        source_instance_id: str,
        title: str,
        content: str,
        promoted_by: str,
        tags: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        entry = {
            "id": f"shared_{uuid.uuid4().hex[:6]}",
            "source_instance_id": source_instance_id,
            "title": title,
            "content": content,
            "promoted_by": promoted_by,
            "promoted_at": time.time(),
            "tags": tags or [],
            "role": self.role,
        }
        self.insights.append(entry)
        return entry

    def list(self, tags: Optional[List[str]] = None) -> List[Dict[str, Any]]:
        if not tags:
            return list(self.insights)
        return [i for i in self.insights if any(t in i.get("tags", []) for t in tags)]


class PersonaInstanceStore:
    """
    Manages lifecycle of PersonaInstance objects + memory routing.

    Memory routing (read priority):
      1) instance memory (character+project private)
      2) project memory (all characters in project)
      3) role shared pool (all characters of role across projects that opted to share)
      4) global guidelines

    Writes go to instance memory by default; shared pool requires explicit promote().
    """

    name = "personaInstanceStore"

    def __init__(
        self,
        specialist_registry: Any = None,  # type: ignore
        knowledge_store: Any = None,  # type: ignore
        ctx: Any = None,  # type: ignore
    ):
        self.specialist_registry = specialist_registry
        self.knowledge_store = knowledge_store
        self.ctx = ctx
        self.projects = ProjectStore()
        # instance_id -> PersonaInstance
        self._instances: Dict[str, PersonaInstance] = {}
        # role -> SharedMemoryPool
        self._shared: Dict[str, SharedMemoryPool] = {}
        # instance_id -> list[knowledge item ids] (instance-private)
        self._instance_mem_index: Dict[str, List[str]] = {}

    # -- Project -----------------------------------------------------------

    def create_project(self, project: Project) -> Project:
        return self.projects.create(project)

    def ensure_project(self, project_id: str, display_name: Optional[str] = None) -> Project:
        if project_id in self.projects.projects:
            return self.projects.get(project_id)
        return self.create_project(Project(id=project_id, display_name=display_name or project_id))

    # -- Instance CRUD -----------------------------------------------------

    def _guideline_hash(self) -> str:
        # Deterministic hash of all guideline files — version marker
        try:
            files = sorted(Path("guidelines").glob("*.md"))
            blob = "".join(f.read_text(encoding="utf-8") for f in files if f.exists())
            return _hash_text(blob)
        except Exception:
            return "no-guidelines"

    def _persona_text_for(self, role: str) -> str:
        if self.specialist_registry:
            try:
                spec = self.specialist_registry.get(role)
                # Try to get prompt_text; fallback to file
                if hasattr(spec, "prompt_text"):
                    return spec.prompt_text()  # type: ignore
                if hasattr(spec, "_persona_text"):
                    return spec._persona_text  # type: ignore
            except Exception:
                pass
        # fallback to file
        for p in [Path(f"specialists_configs/{role}.md"), Path(f"companai/specialists/personas/{role}.md")]:
            if p.exists():
                try:
                    return p.read_text(encoding="utf-8")
                except Exception:
                    pass
        return f"### {role}\nYou are a {role} specialist."

    def create_instance(
        self,
        role: str,
        project_id: str,
        character_id: str,
        display_name: Optional[str] = None,
        seniority: int = 1,
        created_by: str = "human",
        model: Optional[str] = None,
    ) -> PersonaInstance:
        self.ensure_project(project_id)
        # ensure role exists (warn not fail — allows ad-hoc roles)
        if self.specialist_registry:
            try:
                self.specialist_registry.get(role)
            except KeyError:
                pass
        persona_text = self._persona_text_for(role)
        guideline_hash = self._guideline_hash()
        inst = PersonaInstance.create(
            role=role,
            project_id=project_id,
            character_id=character_id,
            persona_text=persona_text,
            guideline_hash=guideline_hash,
            display_name=display_name,
            seniority=seniority,
            created_by=created_by,
            model=model,
        )
        if inst.id in self._instances:
            raise ValueError(f"Persona instance {inst.id!r} already exists (characterId must be unique per role×project)")
        self._instances[inst.id] = inst
        self._instance_mem_index[inst.id] = []
        if self.ctx:
            self.ctx.emit("companai/persona:created", {"instance": inst})
        # ensure shared pool exists for role
        if role not in self._shared:
            self._shared[role] = SharedMemoryPool(role=role)
            if self.ctx:
                try:
                    self.ctx.provide(f"sharedPool:{role}", self._shared[role])
                except ValueError:
                    pass
        return inst

    def get(self, instance_id: str) -> PersonaInstance:
        if instance_id not in self._instances:
            raise KeyError(f"Persona instance {instance_id!r} not found")
        return self._instances[instance_id]

    def get_or_create(
        self,
        role: str,
        project_id: str,
        character_id: str,
        **kwargs: Any,  # type: ignore
    ) -> PersonaInstance:
        iid = PersonaInstance.make_id(role, project_id, character_id)
        if iid in self._instances:
            return self._instances[iid]
        return self.create_instance(role, project_id, character_id, **kwargs)

    def list(self, project_id: Optional[str] = None, role: Optional[str] = None) -> List[PersonaInstance]:
        out = list(self._instances.values())
        if project_id:
            out = [i for i in out if i.project_id == project_id]
        if role:
            out = [i for i in out if i.role == role]
        return sorted(out, key=lambda x: (x.project_id, x.role, -x.seniority, x.character_id))

    def list_for_project_role(self, project_id: str, role: str) -> List[PersonaInstance]:
        return self.list(project_id=project_id, role=role)

    # -- Memory routing ----------------------------------------------------

    def remember_instance(
        self,
        instance_id: str,
        title: str,
        content: str,
        kind: str = "finding",
        tags: Optional[List[str]] = None,
    ) -> Any:  # type: ignore
        """Store into instance-private memory (and also into KnowledgeStore scoped by project)."""
        inst = self.get(instance_id)
        if self.knowledge_store:
            item = self.knowledge_store.put(
                title=title,
                content=content,
                kind=kind,
                process_id=None,
                stage_id=None,
                session_id=None,
                created_by=instance_id,
                tags=(tags or []) + [f"instance:{instance_id}", f"project:{inst.project_id}", f"role:{inst.role}"],
                # bypass process-context guard for raw instance memory — these are direct memories,
                # promoted artefacts go via process artefacts instead (D-007)
                require_process_context=False,  # type: ignore
            )
            self._instance_mem_index.setdefault(instance_id, []).append(item.id)  # type: ignore
            inst.instance_memory_count += 1
            return item
        return None

    def recall(
        self,
        instance_id: str,
        query: str,
        top_k: int = 5,
        include_project: bool = True,
        include_shared: bool = True,
    ) -> Dict[str, List[Dict[str, Any]]]:
        """
        Gather hits from instance, project, shared pool.
        Jury participants use this to ground answers.
        """
        inst = self.get(instance_id)
        out: Dict[str, List[Dict[str, Any]]] = {"instance": [], "project": [], "shared": []}
        if self.knowledge_store:
            # instance hits: filter by instance tag
            all_hits = self.knowledge_store.search(query, top_k=top_k * 3)
            for h in all_hits:
                tags = h.get("tags", [])
                if f"instance:{instance_id}" in tags:
                    out["instance"].append(h)
                elif f"project:{inst.project_id}" in tags and include_project:
                    out["project"].append(h)
                elif f"role:{inst.role}" in tags and include_shared:
                    # shared is subset tagged with role but also promoted — heuristic
                    out["shared"].append(h)
            # trim
            for k in out:
                out[k] = out[k][:top_k]
        # shared pool direct listing (non-vector, explicit insights)
        pool = self._shared.get(inst.role)
        if pool and include_shared:
            # naïve keyword match on shared insights
            q_low = query.lower()
            shared_hits = [
                {"id": i["id"], "title": i["title"], "content": i["content"][:600], "tags": i.get("tags", []), "score": 1.0 if q_low in i["title"].lower() or q_low in i["content"].lower() else 0.3}
                for i in pool.insights
            ]
            shared_hits = sorted([h for h in shared_hits if h["score"] > 0], key=lambda x: x["score"], reverse=True)[:top_k]
            # merge into shared bucket (prepend high-signal shared insights)
            out["shared"] = (shared_hits + out["shared"])[:top_k]
        return out

    def promote_to_shared(
        self,
        instance_id: str,
        knowledge_item_id: str,
        promoted_by: str,
        title: Optional[str] = None,
        tags: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        Promote an instance memory into the role shared pool.
        Caller should be gated (management); we do not enforce gate here but audit.
        """
        inst = self.get(instance_id)
        pool = self._shared.setdefault(inst.role, SharedMemoryPool(role=inst.role))
        # fetch source
        content = ""
        resolved_title = title or f"Promoted from {instance_id}"
        if self.knowledge_store:
            try:
                item = self.knowledge_store.get(knowledge_item_id)
                content = item.content
                resolved_title = title or item.title
            except Exception:
                content = f"(item {knowledge_item_id} not found — promote by title)"
        entry = pool.promote(source_instance_id=instance_id, title=resolved_title, content=content, promoted_by=promoted_by, tags=tags)
        if self.ctx:
            self.ctx.emit("companai/memory:promoted", {"entry": entry, "instance_id": instance_id})
        return entry

    # -- Interaction: lower-level personas collaborate ---------------------

    def interaction_partners(self, instance_id: str, project_id: Optional[str] = None) -> List[PersonaInstance]:
        """
        Find peers for interaction — lower levels interact with each other and immediate seniors.
        For now, return all peers in same project (full collaboration). Seniority filtering
        can be added later as a soft preference, not a hard gate — see Q1 hierarchy note.
        """
        inst = self.get(instance_id)
        pid = project_id or inst.project_id
        peers = [p for p in self.list(project_id=pid) if p.id != instance_id]
        return peers

    # -- Snapshot for artefact --------------------------------------------

    def snapshot_for_artefact(self, instance_ids: List[str]) -> List[Dict[str, Any]]:
        return [self.get(iid).snapshot() for iid in instance_ids if iid in self._instances]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "projects": [p.model_dump() for p in self.projects.list()],
            "instances": [i.model_dump() for i in self._instances.values()],
            "shared_pools": {role: pool.model_dump() for role, pool in self._shared.items()},
        }
