---
id: meeting-protocol
version: 1.0.0
title: Meeting protocol
roles: []
processes: []
stages: []
---
# Meeting Protocol

How to run an effective CompanAI meeting:

- **Before:** Agenda markdown required. Each AI participant prepares a 1-paragraph briefing (presenter). Deck auto-generated + attached as artefact.
- **During:** Fast, informal chat with streamed replies. Every turn is audited. Use markers `GUIDELINE:`, `ADAPTATION:`, `ACTION:`, `IDEA:` to signal delta extraction.
- **After:** Transcribed → minutes + guideline deltas are extracted; accepting a delta appends it to `guidelines/meeting_deltas.md` and refreshes all specialists.

Meeting templates auto-selected by agenda keywords (or `template: <name>` in the agenda): status_review, design_review, sprint_planning, brainstorming, decision, retrospective, research, market. Replies are short (≤2 sentences, one point); real work goes to `companai_spawn_worker`.
