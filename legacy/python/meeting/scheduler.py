"""
MeetingScheduler — CRUD + lifecycle for meetings.

Stored in-memory map + optional audit via SessionStore.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from ..core.session import SessionEventType
from .models import Meeting, MeetingStatus
from .presenter import Presenter

logger = logging.getLogger("companai.meeting.scheduler")


class MeetingStore:
    """In-memory meeting persistence (add SQLite later if needed)."""

    def __init__(self) -> None:
        self._meetings: Dict[str, Meeting] = {}

    def put(self, m: Meeting) -> None:
        self._meetings[m.id] = m

    def get(self, meeting_id: str) -> Meeting:
        if meeting_id not in self._meetings:
            raise KeyError(f"Meeting {meeting_id!r} not found")
        return self._meetings[meeting_id]

    def list(self, status: Optional[str] = None, participant: Optional[str] = None) -> List[Meeting]:
        out = list(self._meetings.values())
        if status:
            out = [m for m in out if m.status.value == status]
        if participant:
            out = [m for m in out if participant in m.participants]
        return sorted(out, key=lambda m: m.created_at, reverse=True)


class MeetingScheduler:
    name = "meetingScheduler"

    def __init__(
        self,
        store: Optional[MeetingStore] = None,
        presenter: Optional[Presenter] = None,
        ctx: Any | None = None,  # type: ignore
        sessions: Any | None = None,  # type: ignore
        specialist_registry: Any | None = None,  # type: ignore
        artefact_store: Any | None = None,  # type: ignore
    ):
        self.store = store or MeetingStore()
        self.presenter = presenter or Presenter()
        self.ctx = ctx
        self.sessions = sessions
        self.specialist_registry = specialist_registry
        self.artefact_store = artefact_store

    def schedule(
        self,
        agenda_md: str,
        participants: List[str],
        created_by: str = "human",
        linked_session_id: Optional[str] = None,
        linked_process_id: Optional[str] = None,
        linked_stage_id: Optional[str] = None,
        scheduled_at: Optional[float] = None,
    ) -> Meeting:
        """
        Human schedules a meeting with any (single or multiple) AIs.
        Immediately triggers async deck preparation (synchronous for 8h slice).
        """
        # Validate participants
        if not participants:
            raise ValueError("Need at least one participant")
        # Normalize: allow ["scientific,business"] as well
        flat: List[str] = []
        for p in participants:
            flat.extend([x.strip() for x in p.split(",") if x.strip()])
        participants = flat

        m = Meeting(
            agenda_md=agenda_md,
            participants=participants,
            created_by=created_by,
            linked_session_id=linked_session_id,
            linked_process_id=linked_process_id,
            linked_stage_id=linked_stage_id,
            scheduled_at=scheduled_at,
        )
        # Validate participant roles exist (warn, don't fail for human:*)
        if self.specialist_registry:
            for p in participants:
                if p.startswith("human:"):
                    continue
                try:
                    self.specialist_registry.get(p)
                except KeyError:
                    logger.warning("Meeting %s participant %r not a known specialist — will still invite as stub", m.id, p)

        self.store.put(m)
        if self.sessions:
            self.sessions.append(
                linked_session_id or "system",
                SessionEventType.MEETING_SCHEDULED,
                payload={"meeting_id": m.id, "agenda": agenda_md[:300], "participants": participants},
                actor=created_by,
            )
        if self.ctx:
            self.ctx.emit("companai/meeting:scheduled", {"meeting": m})

        # Auto-prepare deck
        try:
            self.prepare_deck(m.id)
        except Exception as e:  # noqa: BLE001
            logger.exception("Deck prep failed for %s: %s", m.id, e)
            m.status = MeetingStatus.SCHEDULED  # rollback
            m.touch()
            self.store.put(m)

        return m

    def prepare_deck(self, meeting_id: str) -> Meeting:
        """
        Each AI prepares a presentation according to agenda + their process context.
        Generates `deck_markdown` + optional html artefact.
        """
        m = self.store.get(meeting_id)
        m.status = MeetingStatus.PREPARING
        m.touch()

        # Build per-participant brief blocks
        briefs: Dict[str, str] = {}
        if self.specialist_registry:
            for role in m.participants:
                if role.startswith("human:"):
                    continue
                try:
                    spec = self.specialist_registry.get(role)
                    # Ask specialist to produce a 1-paragraph briefing for this agenda (stub)
                    # If specialist has advise-style hook, reuse; otherwise use persona text chunk
                    brief = f"### Briefing — {spec.display_name} (`{role}`)\n"
                    brief += f"Agenda: {m.agenda_md[:400]}\n\n"
                    # Pull recent knowledge if store injected via presenter
                    brief += f"_Perspective:_ {spec.prompt_text()[:500]}...\n"
                    briefs[role] = brief
                except Exception as e:  # noqa: BLE001
                    briefs[role] = f"### Briefing — {role} (stub)\nError loading: {e}\n"

        # Generate deck
        linked_context = ""
        if m.linked_session_id and self.sessions:
            # Include replay head for presenter grounding (truncate)
            try:
                linked_context = self.sessions.replay_prompt(m.linked_session_id)[:2000]  # type: ignore
            except Exception:
                pass

        deck = self.presenter.build_deck(agenda_md=m.agenda_md, participants=m.participants, briefs=briefs, linked_context=linked_context)
        m.deck_markdown = deck

        # Artefact persist for meeting
        if self.artefact_store and m.linked_session_id:
            try:
                # Use generic process/stage if not linked
                pid = m.linked_process_id or "meeting"
                sid_stage = m.linked_stage_id or "meeting"
                art = self.artefact_store.publish(
                    process_id=pid,
                    stage_id=sid_stage,
                    session_id=m.linked_session_id,
                    kind="markdown",
                    content=deck,
                    title=f"Meeting deck — {m.id}",
                    created_by="presenter",
                )
                m.artefact_ids.append(art.id)
            except Exception as e:  # noqa: BLE001
                logger.warning("Failed to publish deck artefact: %s", e)

        m.status = MeetingStatus.READY
        m.touch()
        self.store.put(m)
        if self.ctx:
            self.ctx.emit("companai/meeting:deck_ready", {"meeting": m})
        logger.info("Meeting %s deck ready (%d chars)", m.id, len(deck))
        return m

    def start_live(self, meeting_id: str) -> Meeting:
        m = self.store.get(meeting_id)
        if m.status not in (MeetingStatus.READY, MeetingStatus.SCHEDULED):
            raise ValueError(f"Cannot go LIVE from status {m.status.value}")
        m.status = MeetingStatus.LIVE
        m.touch()
        self.store.put(m)
        if self.ctx:
            self.ctx.emit("companai/meeting:live", {"meeting": m})
        return m

    def append_transcript(self, meeting_id: str, speaker: str, text: str) -> Meeting:
        m = self.store.get(meeting_id)
        seg = {"speaker": speaker, "text": text, "ts": __import__("time").time()}
        m.transcript_segments.append(seg)
        # keep combined view
        lines = [f"**{s['speaker']}**: {s['text']}" for s in m.transcript_segments]
        m.transcript = "\n".join(lines)
        m.touch()
        self.store.put(m)
        if self.ctx:
            self.ctx.emit("companai/meeting:transcript", {"meeting_id": meeting_id, "segment": seg})
        return m

    def close(
        self,
        meeting_id: str,
        transcriber: any = None,  # type: ignore
        guideline_processor: any = None,  # type: ignore
    ) -> Meeting:
        """
        Ends meeting → transcribe (if audio/stub) → guideline delta extraction → push to actors.
        """
        m = self.store.get(meeting_id)
        if m.status == MeetingStatus.DONE:
            return m
        m.status = MeetingStatus.TRANSCRIBING
        m.touch()
        # Transcript already maintained via append_transcript (text WS path)
        # If transcriber provided and transcript missing, run it on raw audio placeholder
        if transcriber and not m.transcript:
            try:
                m.transcript = transcriber.transcribe(meeting=m)  # type: ignore
            except Exception as e:  # noqa: BLE001
                logger.warning("Transcriber failed: %s", e)
        m.status = MeetingStatus.DONE
        m.touch()

        # Guideline delta extraction
        if guideline_processor and m.transcript:
            try:
                deltas = guideline_processor.process(transcript=m.transcript, meeting=m)  # type: ignore
                m.guideline_deltas = deltas
                if self.sessions and m.linked_session_id:
                    self.sessions.append(
                        m.linked_session_id,
                        SessionEventType.MEETING_TRANSCRIBED,
                        payload={"meeting_id": m.id, "deltas": [d.get("title", "") for d in deltas][:5]},  # type: ignore
                    )
                # Push to relevant actors via ctx event (specialists auto-refresh)
                if self.ctx:
                    self.ctx.emit("companai/guideline:updated", {"meeting_id": m.id, "deltas": deltas, "participants": m.participants})
                # If specialist_registry wired, push refresh hint
                if self.specialist_registry and deltas:
                    try:
                        # GuidelineProcessor may have written files; refresh specialists
                        self.specialist_registry.refresh_all_guidelines()  # type: ignore
                    except Exception as e:  # noqa: BLE001
                        logger.warning("Failed to refresh specialists after meeting: %s", e)
            except Exception as e:  # noqa: BLE001
                logger.exception("Guideline processing failed for %s: %s", m.id, e)

        self.store.put(m)
        if self.ctx:
            self.ctx.emit("companai/meeting:done", {"meeting": m})
        if self.sessions and m.linked_session_id:
            self.sessions.append(m.linked_session_id, SessionEventType.MEETING_TRANSCRIBED, payload={"meeting_id": m.id, "status": "done", "segments": len(m.transcript_segments)}, actor="system")
        return m

    def cancel(self, meeting_id: str, reason: str = "") -> Meeting:
        m = self.store.get(meeting_id)
        m.status = MeetingStatus.CANCELLED
        m.touch()
        self.store.put(m)
        if self.sessions and m.linked_session_id:
            self.sessions.append(m.linked_session_id, SessionEventType.MEETING_TRANSCRIBED, payload={"meeting_id": m.id, "cancelled": True, "reason": reason}, actor="system")
        return m

    def list(self, **filters: Any) -> list[Meeting]:  # type: ignore
        return self.store.list(**filters)  # type: ignore

    def get(self, meeting_id: str) -> Meeting:
        return self.store.get(meeting_id)
