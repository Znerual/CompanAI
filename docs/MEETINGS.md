# Meetings

A meeting is a conversation between you and the specialists involved in a process, not a report generator.

## Flow

1. **Schedule** — agenda (markdown), participants (roles or persona ids), optionally a linked run/proposal. The template
   (`status_review | design_review | sprint_planning | brainstorming | decision | retrospective | research | market`) is
   detected from keywords or forced with `template: <name>` in the agenda.
2. **Prepare** (automatic) — every participant writes a pre-read brief as an artefact; the deck bundles agenda, linked
   context and briefs. Watch progress in the meeting view (job).
3. **Start** — participants become live agents (one harness session each). The system turn lists their `@handles`.
4. **Talk** — type; the facilitator picks 1–2 speakers unless you address someone with `@handle`. Replies are short
   (`reply_sentences`, default 2), streamed live, one point each. A speaker may hand over once to a colleague
   (cross-talk). If nobody asked you anything, the facilitator asks one question to keep the agenda moving.
   Real work (a chart, a memo, an analysis, searching several places) is delegated: the participant calls
   `companai_spawn_worker`, and the result appears as a worker turn + artefact when done. Participants may do one quick
   lookup (`companai_catalogue_search`, `companai_library_index`) inside a turn; a reply has `agents.replyTimeoutMs`
   (default 240 s) of wall clock. A reply that spent the whole budget on tool calls without a sentence is not lost: the
   participant gets one wrap-up turn (60 s, every tool closed) to answer from what it found; the audit record of the
   turn carries `wrapped_up_after`. Only when that too yields nothing does the turn read "could not answer".
5. **Close** — minutes (summary, decisions, actions) plus guideline deltas: explicit markers in the conversation
6. **Remove** — a participant can be removed from the people bar (`meetings.remove`) while the meeting is not closed: their agent is disposed, the others are told, their turns and brief stay (the transcript is auditable), and they can be invited back. A meeting keeps at least one participant.
7. **Reopen** — a closed or cancelled meeting can be reopened from the console (`meetings.reopen`): participants get fresh agents briefed with the transcript so far, the meeting is live again, the earlier minutes stay as an artefact and closing again writes new minutes without resubmitting deltas already handed to management.
   (`GUIDELINE: …`, `ADAPTATION: …`, `ACTION: …`, `DECISION: …`, `IDEA: …`) and what the minute-taker model extracts.
   Accepting a guideline/adaptation appends it to `guidelines/meeting_deltas.md` and refreshes every specialist.

## Settings (`meeting.settings`, defaults from plugin config)

| key | default | meaning |
|---|---|---|
| `max_speakers_per_turn` | 2 | facilitator picks at most this many participants per user message |
| `reply_sentences` | 2 | each reply is clamped to this many sentences (+1 tolerance) |
| `allow_crosstalk` | true | one agent→agent exchange per round when a reply mentions `@colleague` |

## From the chat agent

`companai_meeting schedule|start|say|transcript|close` — the harness chat agent can hold the meeting for you; `say`
returns the replies of the round.

## Purposes

Meeting purposes are a registry in the meeting engine (`purposeRegistry`): label, default participants, agenda template
and the context the participants receive (current process, guideline or template text; available processes). The console
form reads it through `meetings.purposes`; adding a purpose is one entry plus the enum value in the domain.
