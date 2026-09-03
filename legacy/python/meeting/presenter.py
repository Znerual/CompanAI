"""
Presenter — builds human-readable slide decks from agenda + specialist briefs.

Output is markdown-first (HTMX-friendly), optional HTML slide rendering.
Auto-selects meeting type by agenda keywords (ForgeFlow 8 templates, Six Hats/DACI).
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional


MEETING_TEMPLATES = {
    "status_review": ["status", "progress", "standup", "update", "sota"],
    "design_review": ["design", "architecture", "contract", "interface", "review"],
    "sprint_planning": ["sprint", "backlog", "priorit", "roadmap"],
    "brainstorming": ["brainstorm", "ideas", "explore", "options", "alternative"],
    "decision": ["decision", "gate", "approve", "choose", "path"],
    "retrospective": ["retrospective", "retro", "learned", "incident", "post-mortem"],
    "research": ["research", "paper", "experiment", "benchmark", "ablation"],
    "market": ["market", "customer", "pricing", "gtm", "exploitation", "revenue"],
}


def _detect_template(agenda: str) -> str:
    low = agenda.lower()
    for name, kws in MEETING_TEMPLATES.items():
        if any(k in low for k in kws):
            return name
    return "decision"


TEMPLATE_STRUCTURE: Dict[str, List[str]] = {
    "status_review": ["Progress", "SOTA", "Blockers & Risks", "Next steps", "Questions for management"],
    "design_review": ["Context & Goals", "Proposed Design", "Alternatives considered", "Trade-offs & Risks", "Decision / Action items"],
    "sprint_planning": ["Objectives", "Backlog & Prioritization", "Capacity & Budget", "Plan for next sprint", "Risks"],
    "brainstorming": ["Problem framing", "Ideas (diverge)", "Clustering", "Evaluation criteria", "Next experiment"],
    "decision": ["Context & Options", "Evidence per option", "Risks & Cost", "Recommendation", "Decision & Owner"],
    "retrospective": ["What happened", "What went well", "What didn't", "Root cause", "Action items"],
    "research": ["Research question", "Method & Papers", "Results & Benchmarks", "Interpretation", "Next hypothesis"],
    "market": ["Market & ICP", "Positioning", "Pricing & Packaging", "GTM motion", "Ask"],
}


class Presenter:
    name = "presenter"

    def build_deck(
        self,
        agenda_md: str,
        participants: List[str],
        briefs: Optional[Dict[str, str]] = None,
        linked_context: Optional[str] = None,
    ) -> str:
        """
        Return markdown deck.
        - Header with detected template + agenda
        - Per-participant brief blocks (AI prepared)
        - Structured sections per template
        - Linked process context if present
        """
        template = _detect_template(agenda_md)
        sections = TEMPLATE_STRUCTURE.get(template, TEMPLATE_STRUCTURE["decision"])
        briefs = briefs or {}

        lines: List[str] = []
        lines.append(f"# Meeting deck — {template.replace('_',' ').title()}")
        lines.append("")
        lines.append(f"**Agenda:** {agenda_md[:500]}")
        lines.append("")
        lines.append(f"**Participants:** {', '.join(participants)}")
        lines.append(f"**Template:** `{template}` (auto-selected by keywords; override with `template: <name>` in agenda)")
        lines.append("")

        # Top-level management summary box
        lines.append("> **For management:** this deck was auto-generated from agenda + specialist briefs + linked session context. "
                     "Slides that follow are the evidence pack that will be logged/transcribed. Management gate viewers see this before the live discussion.")
        lines.append("")

        if linked_context:
            lines.append("---")
            lines.append("## Linked session / process context")
            lines.append("```")
            lines.append(linked_context[:2500])
            lines.append("```")
            lines.append("")

        # Participant briefs
        if briefs:
            lines.append("## Pre-read: specialist perspectives")
            lines.append("")
            for role, text in briefs.items():
                lines.append(text)
                lines.append("")
            lines.append("---")
            lines.append("")

        # Template sections — each is a slide
        lines.append(f"## Structure — {len(sections)} slides")
        lines.append("")
        for i, s in enumerate(sections, 1):
            lines.append(f"{i}. **{s}**")
        lines.append("")
        lines.append("---")
        lines.append("")

        for i, title in enumerate(sections, 1):
            lines.append(f"## Slide {i}: {title}")
            lines.append("")
            # Heuristic content hint per slide kind
            if "Evidence" in title or "Results" in title or "Benchmark" in title:
                lines.append("*Insert: tables, plots, or mermaid diagrams. Artefacts from the stage's evidence pack go here.*")
                lines.append("")
                lines.append("```mermaid")
                lines.append("flowchart LR")
                lines.append("  A[Raw data] --> B[Validation]")
                lines.append("  B --> C[Benchmark]")
                lines.append("  C --> D[Decision-ready chart]")
                lines.append("```")
            elif "Progress" in title or "SOTA" in title:
                lines.append(f"- **Progress:** summarise closed steps since last gate (pull from `ProcessRun.completed_stages`).")
                lines.append(f"- **SOTA:** link to relevant papers/findings via `KnowledgeStore.search('SOTA for: {agenda_md[:40]}')`.")
                lines.append(f"- **Problems:** surface open risks + budget burn (from `BudgetGovernor.report_for_management()`).")
            elif "Risk" in title:
                lines.append("- List risks from `stage.metadata.risks` verbatim.")
                lines.append("- Add budget risk: token/compute/memoryhead.")
                lines.append("- Tag each risk *mitigated / accepted / needs decision*.")
            elif "Decision" in title or "Recommendation" in title:
                lines.append("> **Management action needed here.** Phrase as a selectable option:")
                lines.append(">")
                lines.append("> - Option A — ... (cost X, risk Y)")
                lines.append("> - Option B — ...")
                lines.append("> - `Approve` / `Amend` / `Reject`  — with reason field.")
            elif "Questions" in title:
                lines.append(f"**Key questions from stage metadata (must answer):** include `stage.metadata.key_questions` checklist.")
            else:
                lines.append(f"*Prompt for presenter:* Fill this slide with narrative, evidence, or a figure that best conveys **{title}** for the agenda.")
            lines.append("")
            lines.append(f"*Speaker: rotate among participants; default owner speaks, but any specialist may add 1–2 bullets.*")
            lines.append("")
            lines.append("---")
            lines.append("")

        lines.append("## Appendix")
        lines.append("")
        lines.append("- Full session transcript link (after live segment): `GET /meetings/{id}/transcript`")
        lines.append("- Artefacts: `GET /artefacts?meeting_id={id}`")
        lines.append("- Guideline deltas (post-meeting): `GET /meetings/{id}/deltas`")
        lines.append("- Replicate: `GET /sessions/{linked_session_id}/replay`")
        lines.append("")
        lines.append("---")
        lines.append("*This deck is versioned; edits before going LIVE create a new hash. Post-meeting, the transcript + deltas push to relevant actors via `companai/guideline:updated`.*")

        return "\n".join(lines)

    def build_html(self, deck_markdown: str, title: str = "Meeting deck") -> str:
        """
        Minimal HTML wrapper — real would use markdown→html + reveal.js.
        """
        import html

        safe = html.escape(deck_markdown)
        # Quick markdown headings rendering
        # Keep simple: wrap in <pre> + basic replacements
        html_body = safe.replace("\n", "<br>\n")
        # Bold
        html_body = re.sub(r"\*\*(.*?)\*\*", r"<b>\1</b>", html_body)
        return f"<!doctype html><html><head><meta charset='utf-8'><title>{html.escape(title)}</title><style>body{{font-family:system-ui, sans-serif; max-width:900px; margin:2rem auto; padding:1rem; line-height:1.5}} pre{{white-space:pre-wrap}} h1,h2{{border-bottom:1px solid #eee; padding-bottom:.4rem}}</style></head><body><h1>{html.escape(title)}</h1><pre>{html_body}</pre></body></html>"
