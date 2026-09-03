"""
Meeting domain — agenda → deck → live → transcribe → guideline delta.

Requirement:
- Human can schedule meeting with any (single or multiple) AIs.
- AIs prepare a presentation according to agenda.
- Fast/informal live interaction after deck.
- Transcribed + logged.
- Post-meeting processed into either new guidelines, adaptations, pushed to relevant actors.
"""

from __future__ import annotations

import time
import uuid
from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field


class MeetingStatus(str, Enum):
    SCHEDULED = "scheduled"
    PREPARING = "preparing"
    READY = "ready"
    LIVE = "live"
    TRANSCRIBING = "transcribing"
    DONE = "done"
    CANCELLED = "cancelled"


class Meeting(BaseModel):
    id: str = Field(default_factory=lambda: f"mtg_{uuid.uuid4().hex[:8]}")
    agenda_md: str = Field(description="Markdown agenda supplied by human; drives deck generation")
    participants: List[str] = Field(description="Specialist roles or 'human:<id>'", default_factory=list)
    scheduled_at: Optional[float] = Field(default=None, description="Unix ts when meeting is scheduled; None=now")
    created_by: str = "human"
    linked_session_id: Optional[str] = Field(default=None, description="Session context for which meeting was called")
    linked_process_id: Optional[str] = None
    linked_stage_id: Optional[str] = None
    # Lifecycle
    status: MeetingStatus = MeetingStatus.SCHEDULED
    deck_markdown: Optional[str] = None
    deck_html_path: Optional[str] = None
    transcript: Optional[str] = None  # raw transcript (WS chat log)
    transcript_segments: List[Dict[str, Any]] = Field(default_factory=list)  # [{speaker, text, ts}]
    # Guideline deltas produced after meeting (new guidelines / adaptations)
    guideline_deltas: List[Dict[str, Any]] = Field(default_factory=list)
    # Artefacts produced for meeting (deck etc)
    artefact_ids: List[str] = Field(default_factory=list)
    created_at: float = Field(default_factory=time.time)
    updated_at: float = Field(default_factory=time.time)

    def touch(self) -> None:
        self.updated_at = time.time()

    def to_card(self) -> str:
        return (
            f"# Meeting `{self.id}`\n"
            f"- **Agenda:** {self.agenda_md[:140]}...\n"
            f"- **Participants:** {', '.join(self.participants)}\n"
            f"- **Status:** {self.status.value} • scheduled_at={self.scheduled_at or 'now'} • by {self.created_by}\n"
            f"- **Linked:** process `{self.linked_process_id or '—'}` stage `{self.linked_stage_id or '—'}` session `{self.linked_session_id or '—'}`\n"
        )

    def is_live(self) -> bool:
        return self.status == MeetingStatus.LIVE
