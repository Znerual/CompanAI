"""
Transcriber + GuidelineProcessor — post-meeting pipeline.

Transcript → (optional Whisper) → Guideline deltas (new guidelines / adaptations)
pushed to relevant actors.

For 8h slice: transcript is WS chat segments joined; GuidelineProcessor runs a
heuristic LLM-or-rule extractor: finds "ACTION:", "GUIDELINE:", "UPDATE:" markers,
splits into deltas. Real would call LLM to summarize meeting into structured patches.
"""

from __future__ import annotations

import logging
import re
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from .models import Meeting

logger = logging.getLogger("companai.meeting.transcriber")


class Transcriber:
    name = "transcriber"

    def transcribe(self, meeting: Meeting, audio_path: Optional[str] = None) -> str:
        """
        If audio present and Whisper available (or API key), transcribe.
        Otherwise join existing transcript_segments (text WS path already has transcript).
        """
        if meeting.transcript:
            return meeting.transcript
        if audio_path:
            # Try openai/whisper local
            try:
                import whisper  # type: ignore

                model = whisper.load_model("base")  # type: ignore
                result = model.transcribe(audio_path)  # type: ignore
                return result.get("text", "")  # type: ignore
            except Exception as e:  # noqa: BLE001
                logger.warning("Whisper not available (%s) — returning stub transcript", e)
                return f"*Transcription unavailable (whisper not installed): {e}. Agenda was: {meeting.agenda_md[:200]}*"
        # fallback: synthesize from agenda
        return f"# Transcript (stub) — {meeting.id}\nAgenda: {meeting.agenda_md}\nParticipants: {', '.join(meeting.participants)}\n\n*(No audio — transcript was collected via WS chat segments above. This stub would be replaced by Whisper in production.)*\n"


GUIDELINE_MARKERS = {
    "guideline": re.compile(r"(?:GUIDELINE|NEW GUIDELINE|RULE)\s*:\s*(.+)", re.IGNORECASE),
    "adaptation": re.compile(r"(?:ADAPTATION|UPDATE|CHANGE|ADAPT)\s*:\s*(.+)", re.IGNORECASE),
    "action": re.compile(r"(?:ACTION|TODO|NEXT STEP)\s*:\s*(.+)", re.IGNORECASE),
    "idea": re.compile(r"(?:IDEA|PROPOSAL|BRAINSTORM)\s*:\s*(.+)", re.IGNORECASE),
}


class GuidelineProcessor:
    """
    Extracts guideline deltas from transcript and writes them as markdown files
    (PR-style) for later human approval.

    Deltas shape:
      {id, title, kind: guideline|adaptation|action|idea, content: md, targets: [roles/stages], source_meeting_id}
    """

    name = "guidelineProcessor"

    def __init__(self, guidelines_dir: str = "guidelines", ctx: Any | None = None) -> None:  # type: ignore
        self.guidelines_dir = Path(guidelines_dir)
        self.ctx = ctx

    def process(self, transcript: str, meeting: Meeting, auto_write: bool = False) -> List[Dict[str, Any]]:
        """
        Rule-based extractor. Real would delegate to LLM with PROMPT:
          "Extract from transcript: new guidelines, adaptations of approaches, owners/push targets."
        For 8h: regex markers + fallback to summarizer stub.
        If auto_write True, write each delta to `guidelines/_deltas/meeting_<id>_<delta>.md`.
        """
        deltas: List[Dict[str, Any]] = []

        # 1. Marker-based extraction
        for kind, pat in GUIDELINE_MARKERS.items():
            for m in pat.finditer(transcript):
                raw = m.group(1).strip().split("\n")[0].strip()  # first line
                if not raw or len(raw) < 10:
                    continue
                deltas.append(
                    {
                        "id": f"delta_{uuid.uuid4().hex[:6]}",
                        "title": raw[:80],
                        "kind": kind,
                        "content": raw,
                        "summary": raw,
                        "targets": self._infer_targets(transcript, meeting),
                        "source_meeting_id": meeting.id,
                        "created_at": time.time(),
                        "status": "proposed",
                    }
                )

        # 2. If markers none, heuristic: split transcript into sentences that look like decisions
        if not deltas:
            # Split on sentence boundaries that contain "should", "must", "decided"
            sentences = re.split(r"[.\n]+", transcript)
            candidates = [s.strip() for s in sentences if any(w in s.lower() for w in ["should", "must", "decided", "agree", "will", "let's"])]
            for s in candidates[:5]:
                if len(s) < 20 or len(s) > 300:
                    continue
                deltas.append(
                    {
                        "id": f"delta_{uuid.uuid4().hex[:6]}",
                        "title": s[:80],
                        "kind": "action",
                        "content": s,
                        "summary": s,
                        "targets": self._infer_targets(transcript, meeting),
                        "source_meeting_id": meeting.id,
                        "created_at": time.time(),
                        "status": "proposed",
                    }
                )

        # 3. Always add a meta-delta summarizing meeting outcome
        if transcript and not any(d["kind"] == "guideline" for d in deltas):
            deltas.append(
                {
                    "id": f"delta_{uuid.uuid4().hex[:6]}",
                    "title": f"Meeting {meeting.id} — summary",
                    "kind": "idea",
                    "content": f"Transcript summary (stub): meeting {meeting.id} with {', '.join(meeting.participants)} on agenda `{meeting.agenda_md[:120]}`. Transcript length {len(transcript)} chars.",
                    "summary": f"Meeting outcome needs human review — no explicit guideline markers were found. Transcript was auto-summarized.",
                    "targets": self._infer_targets(transcript, meeting),
                    "source_meeting_id": meeting.id,
                    "created_at": time.time(),
                    "status": "proposed",
                }
            )

        if auto_write and deltas:
            self._write_deltas(meeting, deltas)
        if self.ctx:
            self.ctx.emit("companai/guideline:deltas", {"meeting_id": meeting.id, "deltas": deltas})
        logger.info("GuidelineProcessor %s: %d deltas extracted", meeting.id, len(deltas))
        return deltas

    def _infer_targets(self, transcript: str, meeting: Meeting) -> List[str]:
        # Targets = participants plus any stage/process mentions
        targets = list(meeting.participants)
        # Quick keyword → role inference
        low = transcript.lower()
        if "budget" in low and "budget" not in targets:
            targets.append("budget")
        if "paper" in low and "scientific" not in targets:
            targets.append("scientific")
        if "market" in low and "business" not in targets:
            targets.append("business")
        return targets

    def _write_deltas(self, meeting: Meeting, deltas: List[Dict[str, Any]]) -> None:
        out_dir = self.guidelines_dir / "_deltas" / meeting.id
        out_dir.mkdir(parents=True, exist_ok=True)
        for d in deltas:
            fp = out_dir / f"{d['id']}_{d['kind']}.md"
            fp.write_text(
                f"# {d['title']}\n\n**Kind:** {d['kind']}  \n**Meeting:** {meeting.id}  \n**Targets:** {', '.join(d['targets'])}  \n**Status:** {d['status']}\n\n{d['content']}\n\n---\n*Source transcript excerpt:*\n\n```\n{meeting.transcript[:1000] if meeting.transcript else ''}\n```\n",
                encoding="utf-8",
            )

    def push_to_actors(self, deltas: List[Dict[str, Any]], specialist_registry: Any) -> Dict[str, Any]:  # type: ignore
        """
        Push deltas to relevant actors — refresh specialists that are targets.
        Returns per-actor summary.
        """
        pushed: Dict[str, Any] = {}
        for d in deltas:
            for target in d.get("targets", []):
                try:
                    spec = specialist_registry.get(target)
                    # In real, would apply guideline patch to spec's prompt/context
                    # For now, just call refresh
                    if hasattr(spec, "refresh_guidelines"):
                        spec.refresh_guidelines(str(self.guidelines_dir))
                    pushed.setdefault(target, []).append(d["id"])
                except Exception as e:  # noqa: BLE001
                    logger.warning("Failed to push delta %s to %s: %s", d["id"], target, e)
        return pushed
