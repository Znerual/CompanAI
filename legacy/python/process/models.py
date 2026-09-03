"""
Process > Stage > Step domain models.

Every Stage carries rich metadata+comments for management — this is the
human-readable decision context that gates require.

Validation is strict: Pydantic rejects missing gate metadata, unknown gate types,
and duplicate ids. Fail loud beats shipping a malformed process (D-003).
"""

from __future__ import annotations

from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field, field_validator


class GateType(str, Enum):
    NONE = "none"
    PEER_REVIEW = "peer_review"
    BUDGET_CHECK = "budget_check"
    MANAGEMENT = "management"
    CHAIRMAN = "chairman"


class Escalation(str, Enum):
    ESCALATE = "escalate"
    AUTO_APPROVE = "auto_approve"
    AUTO_REJECT = "auto_reject"


class GateRequirement(BaseModel):
    """
    One blocking requirement that must be satisfied before the gate can open.

    Multiple requirements are ANDed — all must pass. A requirement with
    `abort_on_match=True` inverts the logic: if the described condition is
    found (e.g. existing IP via web search), the gate aborts the process
    instead of just blocking.
    """

    id: str = Field(description="unique within gate, e.g. 'doc-missing'")
    kind: str = Field(description="artefact | knowledge | web_search | checklist | manual")
    description: str = Field(description="Human-readable: what management must see to unblock")
    blocking: bool = Field(default=True, description="If True, gate stays closed until satisfied")
    abort_on_match: bool = Field(default=False, description="If True, a match aborts the process (e.g. IP found)")
    # Optional filters / linkage
    process_id: Optional[str] = Field(default=None, description="Process to look up (omit = current process)")
    stage_id: Optional[str] = Field(default=None, description="Stage to look up")
    artefact_kind: Optional[str] = Field(default=None, description="Expected artefact kind: markdown|table|image|…")
    # For knowledge gates: query + min hits
    query: Optional[str] = Field(default=None, description="Search query for knowledge/vector web gates")
    min_hits: int = Field(default=1, ge=0)
    # For cross-process edges
    cross_project: Optional[str] = Field(default=None, description="Cross-process edge: another process's artefact satisfies this")
    # Human override hint
    allow_human_override: bool = Field(default=True, description="Chairman sudo may bypass")


class StageGate(BaseModel):
    """
    Gate controls exit from a stage.
    Management must explicitly approve; SLA decides what happens if nobody does.
    """

    type: GateType = GateType.NONE
    # Reviewers may be role ("scientific"), instance ("scientific:project:dr-aris"), or human ("human:alice")
    reviewers: List[str] = Field(default_factory=list, description="Roles, persona instance ids, or human ids expected to review")
    sla_seconds: int = Field(default=3600, ge=1, description="Time before escalation fires")
    escalation: Escalation = Escalation.ESCALATE
    # Which persona instances / roles must sit on jury at this gate (role × project × characterId allowed)
    jury: List[str] = Field(default_factory=list, description="Persona ids or roles for jury synthesis")
    require_artefact: bool = Field(default=True, description="Gate rejects if no artefact attached")
    confidence_threshold: float = Field(default=0.85, ge=0.0, le=1.0)
    # Multiple blocking requirements — all must be satisfied (AND) before gate can open
    requires: List[GateRequirement] = Field(default_factory=list, description="Blocking requirements; empty = only artefact check")


class StageMetadata(BaseModel):
    """
    Rich comments + metadata management needs to decide.

    This is the novel part vs thin BPMN: every stage explains itself.
    Rendered verbatim in the approval console.
    """

    description: str = Field(..., description="1-3 sentence purpose of this stage")
    purpose: Optional[str] = Field(default=None, description="Why this stage exists; business/scientific rationale")
    comments: Optional[str] = Field(default=None, description="Free-form markdown notes, caveats, tips for management. This is the 'comments' field the user requested.")
    key_questions: List[str] = Field(default_factory=list, description="Questions management must answer to approve")
    expected_artefacts: List[str] = Field(default_factory=list, description="Human-readable artefacts expected: 'markdown report + 2 plots' etc.")
    inputs: List[str] = Field(default_factory=list, description="What must be present to enter stage")
    outputs: List[str] = Field(default_factory=list, description="What this stage produces")
    risks: List[str] = Field(default_factory=list, description="Known risks / failure modes at this stage")
    links: List[str] = Field(default_factory=list, description="Relevant papers, guidelines, dashboards")
    checklist: List[str] = Field(default_factory=list, description="Checklist the grunts (engineers/researchers) tick before gating")
    budget_hint: Optional[str] = Field(default=None, description="Rough token/compute/memory expectation for Budget expert")
    owner_notes: Optional[str] = Field(default=None, description="Notes from stage owner to management")
    abstract_for_next_level: Optional[str] = Field(default=None, description="Template/tip for summarizer that propagates to next hierarchy level")


class Step(BaseModel):
    id: str
    name: str
    description: Optional[str] = None
    uses: Optional[str] = Field(default=None, description="Tool or subagent reference, e.g. 'tool:paper_search' or 'subagent:benchmark'")
    agent_role: Optional[str] = Field(default=None, description="Which specialist executes this step")
    inputs: List[str] = Field(default_factory=list)
    outputs: List[str] = Field(default_factory=list)
    timeout_seconds: int = Field(default=600, ge=1)
    retry: int = Field(default=0, ge=0)
    # Per-step guard: restrict tools
    allowed_tools: List[str] = Field(default_factory=list)


class Stage(BaseModel):
    id: str
    display_name: str = Field(..., description="Human-readable name shown to management")
    owner: str = Field(..., description="Primary specialist role: scientific|engineering|business|budget|management")
    metadata: StageMetadata
    gate: StageGate = Field(default_factory=StageGate)
    steps: List[Step] = Field(default_factory=list)
    # Entry/exit criteria narrative
    entry_criteria: Optional[str] = None
    exit_criteria: Optional[str] = None

    @field_validator("owner")
    @classmethod
    def validate_owner(cls, v: str) -> str:
        allowed = {"scientific", "engineering", "business", "budget", "management", "chairman", "research", "general"}
        if v not in allowed:
            raise ValueError(f"owner {v!r} must be one of {allowed}")
        return v

    def gate_summary_for_management(self) -> str:
        """Concise string for logs/notifications."""
        return f"{self.display_name} [{self.id}] owner={self.owner} gate={self.gate.type.value} reviewers={self.gate.reviewers or ['auto']} sla={self.gate.sla_seconds}s"

    def render_management_card(self) -> str:
        """Full markdown card rendered to management on gate."""
        md = self.metadata
        # Reviewers may be persona-specific — show instance ids verbatim
        reviewers_str = ", ".join(self.gate.reviewers) if self.gate.reviewers else "— (auto/jury)"
        jury_str = ", ".join(self.gate.jury) if self.gate.jury else "—"
        lines = [
            f"# Stage: {self.display_name} (`{self.id}`)",
            f"**Owner:** `{self.owner}`  |  **Gate:** `{self.gate.type.value}`  |  **SLA:** {self.gate.sla_seconds}s → `{self.gate.escalation.value}`",
            f"**Reviewers:** {reviewers_str}  |  **Jury:** {jury_str}",
            "",
            f"**Description:** {md.description}",
        ]
        if md.purpose:
            lines += ["", f"**Purpose (why this stage exists):** {md.purpose}"]
        if md.comments:
            lines += ["", "> **Comments / Caveats for Management**", f"> {md.comments.replace(chr(10), chr(10)+'> ')}"]
        if md.key_questions:
            lines += ["", "**Key questions management must answer before approving:**"]
            for i, q in enumerate(md.key_questions, 1):
                lines.append(f"{i}. {q}")
        if md.expected_artefacts:
            lines += ["", f"**Expected artefacts (human-readable):** {', '.join(md.expected_artefacts)}"]
        if md.inputs or md.outputs:
            lines += ["", f"**Inputs:** {', '.join(md.inputs) or '—'}  |  **Outputs:** {', '.join(md.outputs) or '—'}"]
        if md.risks:
            lines += ["", "**Risks / Failure modes:**"]
            for r in md.risks:
                lines.append(f"- {r}")
        if self.steps:
            lines += ["", "**Steps (grunt work inside stage, tightly coupled locally):**"]
            for s in self.steps:
                lines.append(f"- `{s.id}` {s.name} — {s.description or ''} `uses={s.uses or '—'}`")
        if md.checklist:
            lines += ["", "**Pre-gate checklist (must tick before proposing decision):**"]
            for c in md.checklist:
                lines.append(f"- [ ] {c}")
        if self.entry_criteria:
            lines += ["", f"**Entry criteria:** {self.entry_criteria}"]
        if self.exit_criteria:
            lines += ["", f"**Exit criteria:** {self.exit_criteria}"]
        if md.links:
            lines += ["", "**Links:**"]
            for link in md.links:
                lines.append(f"- {link}")
        if md.budget_hint:
            lines += ["", f"**Budget hint (Budget expert):** {md.budget_hint}"]
        if md.owner_notes:
            lines += ["", f"**Owner notes to management:** {md.owner_notes}"]
        if self.gate.requires:
            lines += ["", "**Blocking requirements (all must be satisfied before gate can open):**"]
            for r in self.gate.requires:
                flag = "🔴 BLOCKING" if r.blocking else "⚪ advisory"
                abort = " — ⚠️ ABORT if matched" if r.abort_on_match else ""
                cross = f" cross_project `{r.cross_project}`" if r.cross_project else ""
                lines.append(f"- `{r.id}` [{r.kind}]{cross} — {r.description} ({flag}{abort})")
        lines += ["", "---", "*This card is attached to the gate proposal alongside rendered artefacts (md/table/plot/video) and the full Session transcript.*"]
        return "\n".join(lines)


class Process(BaseModel):
    """
    Top-level Process — the company procedure.

    Stages are ordered; execution is stage-sequential, step-parallelism inside a stage.
    `mission` + `display_name` appear on the console index.
    Cross-process edges are rare (Q3) — when present they are declared via
    gate.requires[].cross_project or via stage.depends_on[].
    """

    id: str
    version: str = Field(default="1.0.0")
    display_name: str = Field(..., description="Human-readable process name")
    mission: Optional[str] = Field(default=None, description="Why this process exists")
    owners: List[str] = Field(default_factory=list, description="Process owners")
    tags: List[str] = Field(default_factory=list)
    description: Optional[str] = None
    stages: List[Stage]
    # Global metadata included in every stage abstraction when propagating up hierarchy
    global_context: Optional[str] = Field(default=None, description="Company strategy context propagated to all stages")
    # Project linkage — which project cohort owns this process (for persona scoping)
    project_id: Optional[str] = Field(default=None, description="Project id for persona instances (role×project×character)")
    # Cross-process dependency — rare; most processes are isolated sequential pipelines
    depends_on: List[str] = Field(default_factory=list, description="Other process ids this process depends on (edges)")
    # Git provenance — set by ProcessRegistry on load (commit hash + diff artefact id)
    git_commit: Optional[str] = None
    git_diff_artefact_id: Optional[str] = None

    @field_validator("stages")
    @classmethod
    def validate_stages(cls, v: List[Stage]) -> List[Stage]:
        if not v:
            raise ValueError("Process must have at least one Stage")
        ids = [s.id for s in v]
        if len(ids) != len(set(ids)):
            raise ValueError(f"Duplicate stage ids: {ids}")
        return v

    def get_stage(self, stage_id: str) -> Stage:
        for s in self.stages:
            if s.id == stage_id:
                return s
        raise KeyError(f"Stage {stage_id!r} not found in process {self.id!r}")

    def stage_index(self, stage_id: str) -> int:
        for i, s in enumerate(self.stages):
            if s.id == stage_id:
                return i
        raise KeyError(stage_id)

    def to_management_overview(self) -> str:
        lines = [f"# Process: {self.display_name} (`{self.id}`) v{self.version}", ""]
        if self.mission:
            lines += [f"**Mission:** {self.mission}", ""]
        if self.description:
            lines += [self.description, ""]
        if self.global_context:
            lines += [f"> **Global strategy (propagated hierarchically):** {self.global_context}", ""]
        lines += ["## Stages overview (hierarchical loose coupling via gates)", ""]
        for i, s in enumerate(self.stages, 1):
            lines.append(f"{i}. **{s.display_name}** `{s.id}` — owner `{s.owner}` — gate `{s.gate.type.value}` — {s.metadata.description}")
        return "\n".join(lines)


class ProcessState(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    WAITING_GATE = "waiting_gate"  # blocked at management approval
    BLOCKED_BUDGET = "blocked_budget"
    FAILED = "failed"
    COMPLETED = "completed"
    INTERRUPTED = "interrupted"


class ProcessRun(BaseModel):
    """
    A live execution of a Process — the `Run` in Task→Run→Step provenance.

    Mutable; stored in ProcessRegistry. Session linkage for replay.
    Carries process_version at start so gate decisions are version-pinned (Q6).
    """

    id: str
    process_id: str
    process_version: str
    session_id: str
    state: ProcessState = ProcessState.PENDING
    current_stage_id: Optional[str] = None
    completed_stages: List[str] = Field(default_factory=list)
    # Gate waiting bookkeeping
    waiting_decision_id: Optional[str] = None
    # Per-stage artefact refs
    artefact_ids: List[str] = Field(default_factory=list)
    # Stage-scoped metadata overrides injected at run creation
    run_context: Dict[str, Any] = Field(default_factory=dict)
    created_at: float = Field(default_factory=lambda: __import__("time").time())
    updated_at: float = Field(default_factory=lambda: __import__("time").time())
    # Who launched (for owner≠reviewer) — may be persona instance id
    initiator: Optional[str] = None
    # Project linkage for persona scoping
    project_id: Optional[str] = None
    # Persona participants that have acted in this run — for artefact snapshot completeness
    participant_instance_ids: List[str] = Field(default_factory=list, description="All persona instance ids that contributed to this run")
    # Per-stage + per-artefact cost attribution (filled by ProcessEngine + BudgetGovernor)
    stage_cost_usd: Dict[str, float] = Field(default_factory=dict, description="Accumulated cost per stage")
    artefact_cost_usd: Dict[str, float] = Field(default_factory=dict, description="Cost attributed per artefact")

    def mark_advanced(self, next_stage_id: Optional[str]) -> None:
        self.completed_stages.append(self.current_stage_id) if self.current_stage_id else None  # type: ignore[arg-type]
        # filter None from bad flow
        self.completed_stages = [s for s in self.completed_stages if s is not None]
        self.current_stage_id = next_stage_id
        self.waiting_decision_id = None
        self.updated_at = __import__("time").time()
        if next_stage_id is None:
            self.state = ProcessState.COMPLETED
        else:
            self.state = ProcessState.RUNNING


# Alias for gate for compatibility
Gate = StageGate
