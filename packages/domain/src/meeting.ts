import type { Priority } from './run.ts'
/** Meetings — agenda → preparation → live facilitated conversation → transcript → guideline deltas. */
import { z } from 'zod'

export const MeetingStatus = z.enum(['scheduled', 'preparing', 'ready', 'live', 'closing', 'done', 'cancelled'])
export type MeetingStatus = z.infer<typeof MeetingStatus>

export const MeetingTemplate = z.enum(['status_review', 'design_review', 'sprint_planning', 'brainstorming', 'decision', 'retrospective', 'research', 'market'])
export type MeetingTemplate = z.infer<typeof MeetingTemplate>

export const MeetingParticipant = z.object({
  /** Persona instance id (`role:project:character`) or bare role. */
  actor: z.string(),
  display_name: z.string(),
  role: z.string(),
  /** Harness session id of the participant's live meeting agent. */
  agent_session_id: z.string().optional(),
  /** The participant's Pre-read: one artefact, revised in place round after round. */
  pre_read_artefact_id: z.string().optional(),
  /** The old name of `pre_read_artefact_id`; still read for meetings prepared before rounds existed. */
  brief_artefact_id: z.string().optional(),
})
export type MeetingParticipant = z.infer<typeof MeetingParticipant>

/**
 * What a preparation has done and spent. Lives on the meeting, not in memory, so a restart on day three resumes at
 * round seven instead of preparing from zero.
 */
export const MeetingPrep = z.object({
  /** Rounds already run. */
  round: z.number().int().default(0),
  /** Rounds the window carries, as planned when preparation started. */
  rounds: z.number().int().default(1),
  /** Wall-clock time of the next round; absent when preparation is over. */
  next_at: z.number().optional(),
  /** Spend booked to this meeting when the last round ended, and turns taken across all rounds. */
  spend_usd: z.number().default(0),
  turns: z.number().int().default(0),
  /** Consecutive `no_change` rounds per actor; an actor that reaches the configured number is left out. */
  no_change: z.record(z.string(), z.number()).default({}),
  converged: z.array(z.string()).default([]),
  /** Why preparation stopped: the last round, the Spend ceiling, the turn ceiling, or everybody converged. */
  stopped: z.enum(['rounds', 'spend', 'turns', 'converged']).optional(),
  /** When the last round ended: what a participant's messages are "new" since. */
  last_round_at: z.number().optional(),
  /** The meeting's Spend when it went live, so live turns are not booked against the preparation budget. */
  live_baseline_usd: z.number().optional(),
  /** Refresh rounds run after the meeting time passed unused. */
  refreshes: z.number().int().default(0),
  last_refresh_at: z.number().optional(),
})
export type MeetingPrep = z.infer<typeof MeetingPrep>

/** A participant's Pre-read, whichever field name it was stored under (`brief_artefact_id` predates prep rounds). */
export function preReadArtefactId(p: { pre_read_artefact_id?: string | undefined; brief_artefact_id?: string | undefined }): string | undefined {
  return p.pre_read_artefact_id ?? p.brief_artefact_id
}

export const MeetingPurpose = z.enum(['status', 'gate', 'process_change', 'new_project', 'guideline_change', 'template_change', 'general'])
export type MeetingPurpose = z.infer<typeof MeetingPurpose>

/**
 * Work a meeting committed the company to: a process to run, or a task for one persona. A meeting that talks and
 * hands nothing on is a meeting that produced a document; these are what it produced instead. A commitment is made
 * during the meeting (`companai_propose_run`, `companai_assign_task`) and started at once when the room already
 * knows it is needed, or when the meeting is closed — never later, and never by the human.
 */
export const Commitment = z.object({
  id: z.string(),
  kind: z.enum(['run', 'task']),
  status: z.enum(['proposed', 'started', 'failed']).default('proposed'),
  by: z.string(),
  at: z.number(),
  rationale: z.string().default(''),
  /** `run`: the process to start, the brief its first stage works from, what it may spend and who should staff it. */
  process_id: z.string().optional(),
  brief: z.string().optional(),
  budget_cap_usd: z.number().optional(),
  staffing: z.array(z.string()).default([]),
  /** `task`: the persona that owes the work, and what it is. */
  to: z.string().optional(),
  task: z.string().optional(),
  /** What it became: the run that was created, or the request the persona was sent. */
  run_id: z.string().optional(),
  message_id: z.string().optional(),
  error: z.string().optional(),
  started_at: z.number().optional(),
})
export type Commitment = z.infer<typeof Commitment>

export const Meeting = z.object({
  id: z.string(),
  title: z.string(),
  purpose: MeetingPurpose.default('general'),
  agenda_md: z.string(),
  template: MeetingTemplate,
  status: MeetingStatus,
  participants: z.array(MeetingParticipant).default([]),
  /** Participants removed from the meeting; kept so their earlier turns still show a name and can be re-invited. */
  former_participants: z.array(MeetingParticipant).default([]),
  /**
   * Contributors: roles on call during the preparation window. They write no Pre-read and never take the floor; they
   * answer the messages participants send them while preparing.
   */
  contributors: z.array(MeetingParticipant).default([]),
  prep: MeetingPrep.optional(),
  created_by: z.string().default('human'),
  scheduled_at: z.number().optional(),
  linked_run_id: z.string().optional(),
  linked_process_id: z.string().optional(),
  linked_stage_id: z.string().optional(),
  linked_proposal_id: z.string().optional(),
  linked_guideline_id: z.string().optional(),
  linked_template_id: z.string().optional(),
  project_id: z.string().optional(),
  /** What this meeting committed the company to. Started during the meeting or, at the latest, when it is closed. */
  commitments: z.array(Commitment).default([]),
  deck_artefact_id: z.string().optional(),
  summary_artefact_id: z.string().optional(),
  /** Facilitator settings. */
  settings: z.object({
    max_speakers_per_turn: z.number().int().min(1).max(4).default(2),
    reply_sentences: z.number().int().min(1).max(5).default(2),
    allow_crosstalk: z.boolean().default(true),
    /** Overrides `meeting.prepRounds` for this meeting; 0 or absent = the configured behaviour. */
    prep_rounds: z.number().int().min(0).max(200).optional(),
  }).default(() => ({ max_speakers_per_turn: 2, reply_sentences: 2, allow_crosstalk: true })),
  cost_usd: z.number().default(0),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Meeting = z.infer<typeof Meeting>

export const TurnKind = z.enum(['user', 'agent', 'facilitator', 'question', 'system', 'worker', 'crosstalk'])
export type TurnKind = z.infer<typeof TurnKind>

export const MeetingTurn = z.object({
  id: z.string(),
  meeting_id: z.string(),
  seq: z.number().int(),
  kind: TurnKind,
  speaker: z.string(),
  /** Who this turn addresses (agent actor or 'user'). */
  addressed_to: z.string().optional(),
  text: z.string(),
  agent_session_id: z.string().optional(),
  artefact_ids: z.array(z.string()).default([]),
  cost_usd: z.number().optional(),
  /** Private turns are a direct message between the human and one participant; other participants never see them. */
  private: z.boolean().default(false),
  /** Round groups the agent replies triggered by one user message. */
  round: z.number().int(),
  created_at: z.number(),
})
export type MeetingTurn = z.infer<typeof MeetingTurn>

export const DeltaKind = z.enum(['guideline', 'adaptation', 'action', 'idea', 'decision'])
export type DeltaKind = z.infer<typeof DeltaKind>

export const GuidelineDelta = z.object({
  id: z.string(),
  meeting_id: z.string(),
  kind: DeltaKind,
  title: z.string(),
  content: z.string(),
  targets: z.array(z.string()).default([]),
  /** Guideline this delta changes; absent = a new guideline. */
  guideline_id: z.string().optional(),
  /** `submitted`: handed to management as a guideline-change run (`run_id`); `applied`/`rejected` follow that run's gate. */
  status: z.enum(['proposed', 'submitted', 'accepted', 'rejected', 'applied']).default('proposed'),
  run_id: z.string().optional(),
  source_turn_id: z.string().optional(),
  created_at: z.number(),
})
export type GuidelineDelta = z.infer<typeof GuidelineDelta>

const TEMPLATE_KEYWORDS: Record<MeetingTemplate, string[]> = {
  status_review: ['status', 'progress', 'standup', 'update'],
  design_review: ['design', 'architecture', 'contract', 'interface'],
  sprint_planning: ['sprint', 'backlog', 'priorit', 'roadmap'],
  brainstorming: ['brainstorm', 'ideas', 'explore', 'options', 'alternative'],
  decision: ['decision', 'gate', 'approve', 'choose', 'go/no-go'],
  retrospective: ['retrospective', 'retro', 'learned', 'incident', 'post-mortem'],
  research: ['research', 'paper', 'experiment', 'benchmark', 'ablation', 'evidence'],
  market: ['market', 'customer', 'pricing', 'gtm', 'exploitation', 'revenue'],
}

export const TEMPLATE_SECTIONS: Record<MeetingTemplate, string[]> = {
  status_review: ['Progress', 'Blockers & Risks', 'Next steps', 'Questions for management'],
  design_review: ['Context & Goals', 'Proposed Design', 'Alternatives', 'Trade-offs & Risks', 'Decision'],
  sprint_planning: ['Objectives', 'Backlog & Prioritization', 'Capacity & Budget', 'Plan', 'Risks'],
  brainstorming: ['Problem framing', 'Ideas', 'Clustering', 'Evaluation criteria', 'Next experiment'],
  decision: ['Context & Options', 'Evidence per option', 'Risks & Cost', 'Recommendation', 'Decision & Owner'],
  retrospective: ['What happened', 'What went well', "What didn't", 'Root cause', 'Action items'],
  research: ['Research question', 'Method & Papers', 'Results & Benchmarks', 'Interpretation', 'Next hypothesis'],
  market: ['Market & ICP', 'Positioning', 'Pricing & Packaging', 'GTM motion', 'Ask'],
}

export function detectTemplate(agenda: string): MeetingTemplate {
  const explicit = /template:\s*([a-z_]+)/i.exec(agenda)?.[1]
  if (explicit && (MeetingTemplate.options as string[]).includes(explicit)) return explicit as MeetingTemplate
  const low = agenda.toLowerCase()
  for (const [name, kws] of Object.entries(TEMPLATE_KEYWORDS) as [MeetingTemplate, string[]][]) {
    if (kws.some(k => low.includes(k))) return name
  }
  return 'decision'
}

const DELTA_MARKERS: [DeltaKind, RegExp][] = [
  ['guideline', /(?:^|\n|\s)(?:GUIDELINE|NEW GUIDELINE|RULE)\s*:\s*(.+)/gi],
  ['adaptation', /(?:^|\n|\s)(?:ADAPTATION|UPDATE|CHANGE|ADAPT)\s*:\s*(.+)/gi],
  ['action', /(?:^|\n|\s)(?:ACTION|TODO|NEXT STEP)\s*:\s*(.+)/gi],
  ['idea', /(?:^|\n|\s)(?:IDEA|PROPOSAL)\s*:\s*(.+)/gi],
  ['decision', /(?:^|\n|\s)(?:DECISION|DECIDED)\s*:\s*(.+)/gi],
]

/** Marker-based delta extraction from transcript text. The LLM summariser adds semantic ones on top. */
export function extractMarkedDeltas(text: string): { kind: DeltaKind; content: string }[] {
  const out: { kind: DeltaKind; content: string }[] = []
  for (const [kind, re] of DELTA_MARKERS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const content = (m[1] ?? '').split('\n')[0]!.trim()
      if (content.length >= 8) out.push({ kind, content })
    }
  }
  return out
}

export function renderTranscript(turns: MeetingTurn[]): string {
  return turns.map(t => `**${t.speaker}**${t.addressed_to ? ` → ${t.addressed_to}` : ''}: ${t.text}`).join('\n\n')
}

/**
 * A meeting's Priority: a dated meeting prepares inside a window that ends on a real date, and a live meeting has
 * people waiting on it, so both are foreground. A meeting with no date prepares once, whenever there is room.
 */
export function meetingPriority(m: Pick<Meeting, 'status' | 'scheduled_at'>): Priority {
  return m.status === 'live' || m.scheduled_at ? 'foreground' : 'background'
}
