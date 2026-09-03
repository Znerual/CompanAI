"""
App wiring — the composition root.

Creates the Cordis-like Context and mounts all Services in dependency order,
mirroring `dsh` profile composition.

`get_app_state()` is the singleton used by console + tests. Safe to call multiple
times — returns same wired tree.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Optional

from .core.context import Context
from .core.session import SessionStore, SessionPersistence
from .process.registry import ProcessRegistry
from .process.engine import ProcessEngine
from .decision.approval import ApprovalQueue
from .decision.audit import DecisionLog
from .decision.chain import DecisionChain
from .decision.models import Policy
from .specialists.registry import SpecialistRegistry
from .specialists.budget import BudgetSpecialist
from .specialists.engineering import EngineeringSpecialist
from .specialists.business import BusinessSpecialist
from .specialists.management import ManagementSpecialist
from .specialists.scientific import ScientificSpecialist
from .knowledge.store import KnowledgeStore
from .knowledge.artefacts import ArtefactStore
from .budget.governor import BudgetGovernor, PricingTable, BudgetState
from .budget.telemetry import BudgetTelemetry
from .telemetry.metrics import MetricsRegistry
from .meeting.scheduler import MeetingScheduler, MeetingStore
from .meeting.presenter import Presenter
from .meeting.transcriber import GuidelineProcessor, Transcriber
from .specialists.instance import PersonaInstanceStore

logger = logging.getLogger("companai.app")

# Singleton holder
_state: Optional["AppState"] = None


class AppState:
    """
    Holds all companai services wired together — the `ctx` + all registries.
    One instance per process.
    """

    def __init__(
        self,
        sessions_dir: str = "sessions",
        artefacts_dir: str = "artefacts",
        guidelines_dir: str = "guidelines",
        pricing_path: str = "pricing.yaml",
        session_id_prefix: Optional[str] = None,  # for tests
    ):
        # Core
        self.ctx = Context(name="companai-root")
        self.sessions = SessionStore(persistence=SessionPersistence(base_dir=sessions_dir), ctx=self.ctx)
        self.ctx.provide("sessions", self.sessions)

        # Telemetry
        self.metrics = MetricsRegistry()
        self.ctx.provide("metrics", self.metrics)
        self.telemetry = BudgetTelemetry(ctx=self.ctx)
        self.ctx.provide("telemetry", self.telemetry)

        # Process
        self.process_registry = ProcessRegistry()
        self.ctx.provide("processRegistry", self.process_registry)
        self.artefact_store = ArtefactStore(base_dir=artefacts_dir, ctx=self.ctx, sessions=self.sessions)
        self.ctx.provide("artefactStore", self.artefact_store)
        self.budget = BudgetGovernor(pricing=PricingTable.load(pricing_path), state=BudgetState(), ctx=self.ctx, sessions=self.sessions, metrics=self.metrics)
        self.ctx.provide("budgetGovernor", self.budget)
        self.knowledge = KnowledgeStore(ctx=self.ctx, sessions=self.sessions)
        self.ctx.provide("knowledgeStore", self.knowledge)

        # Decision layer (needs ctx + sessions)
        self.approval_queue = ApprovalQueue(ctx=self.ctx)
        self.ctx.provide("approvalQueue", self.approval_queue)
        self.decision_log = DecisionLog(path=Path(sessions_dir) / "decision_log.jsonl")
        self.ctx.provide("decisionLog", self.decision_log)
        self.decision_chain = DecisionChain(
            sessions=self.sessions,
            queue=self.approval_queue,
            log=self.decision_log,
            policy=Policy(),
            ctx=self.ctx,
            process_engine=None,  # patched after engine created
            specialist_registry=None,
        )
        self.ctx.provide("decisionChain", self.decision_chain)

        # Specialists — role level (shared prompt/tool pools)
        self.specialist_registry = SpecialistRegistry(ctx=self.ctx)
        self.ctx.provide("specialistRegistry", self.specialist_registry)
        for Spec in [BudgetSpecialist, ScientificSpecialist, EngineeringSpecialist, BusinessSpecialist, ManagementSpecialist]:
            try:
                spec = Spec(ctx=self.ctx)  # type: ignore
                spec.register(self.ctx)
                self.specialist_registry.register(spec)
            except Exception as e:  # noqa: BLE001
                logger.exception("Failed to register specialist %s: %s", Spec, e)
        # Patch specialist_registry into decision chain (now both exist)
        self.decision_chain.specialist_registry = self.specialist_registry

        # Persona instances — role × project × characterId (Q1)
        self.persona_store = PersonaInstanceStore(specialist_registry=self.specialist_registry, knowledge_store=self.knowledge, ctx=self.ctx)
        self.ctx.provide("personaInstanceStore", self.persona_store)

        # Process engine — needs decision_chain + artefact + budget + persona
        self.process_engine = ProcessEngine(
            registry=self.process_registry,
            sessions=self.sessions,
            ctx=self.ctx,
            decision_chain=self.decision_chain,
            artefact_store=self.artefact_store,
            budget_governor=self.budget,
        )
        self.ctx.provide("processEngine", self.process_engine)
        # Patch back
        self.decision_chain.process_engine = self.process_engine

        # Meeting
        self.meeting_store = MeetingStore()
        self.presenter = Presenter()
        self.transcriber = Transcriber()
        self.guideline_processor = GuidelineProcessor(guidelines_dir=guidelines_dir, ctx=self.ctx)
        self.meeting_scheduler = MeetingScheduler(
            store=self.meeting_store,
            presenter=self.presenter,
            ctx=self.ctx,
            sessions=self.sessions,
            specialist_registry=self.specialist_registry,
            artefact_store=self.artefact_store,
        )
        self.ctx.provide("meetingScheduler", self.meeting_scheduler)
        self.ctx.provide("guidelineProcessor", self.guideline_processor)

        # Load processes from dir + guidelines if present
        self._load_bootstrap()

    def _load_bootstrap(self) -> None:
        pdir = Path("processes")
        if pdir.exists():
            try:
                procs = self.process_registry.load_dir(pdir)
                if procs:
                    logger.info("Loaded %d processes from %s", len(procs), pdir)
            except Exception as e:  # noqa: BLE001
                logger.warning("Failed to load processes: %s", e)
        gdir = Path("guidelines")
        if gdir.exists():
            # specialist refresh already loads guidelines on init; nothing extra
            pass

    def reset(self) -> None:
        """For tests: clear ephemeral state."""
        self.process_registry._runs.clear()  # type: ignore
        self.approval_queue._pending.clear()  # type: ignore
        self.artefact_store._mem.clear()  # type: ignore
        self.knowledge._items.clear()  # type: ignore
        self.meeting_store._meetings.clear()  # type: ignore
        # Persona instances — keep projects but clear instances for test isolation
        if hasattr(self, "persona_store"):
            self.persona_store._instances.clear()  # type: ignore
            self.persona_store._shared.clear()  # type: ignore
            self.persona_store.projects.projects.clear()  # type: ignore
            self.persona_store._instance_mem_index.clear()  # type: ignore
        # Don't clear sessions files on disk in test unless asked

    def to_dict(self) -> dict:
        persona_info = {}
        if hasattr(self, "persona_store"):
            persona_info = {
                "projects": len(self.persona_store.projects.projects),  # type: ignore
                "persona_instances": len(self.persona_store._instances),  # type: ignore
                "shared_pools": len(self.persona_store._shared),  # type: ignore
            }
        return {
            "services": list(self.ctx._services.keys()),
            "processes": [p.id for p in self.process_registry.list()],
            "runs": len(self.process_registry._runs),  # type: ignore
            "pending_approvals": self.approval_queue.pending_count(),
            "artefacts": len(self.artefact_store._mem),  # type: ignore
            "knowledge_items": self.knowledge.count(),
            "budget": self.budget.snapshot(),
            "meetings": len(self.meeting_store._meetings),
            **persona_info,
        }


def get_app_state(**kwargs) -> AppState:  # type: ignore
    global _state
    if _state is None:
        _state = AppState(**kwargs)  # type: ignore
    return _state


def reset_app_state(**kwargs) -> AppState:  # type: ignore
    """Create fresh state (for tests / server reload)."""
    global _state
    if _state is not None:
        try:
            _state.ctx.dispose()
        except Exception:
            pass
    _state = AppState(**kwargs)  # type: ignore
    return _state
