/** Process runs — the live execution of a Process, stage by stage. */
import { z } from 'zod'

/**
 * Which work yields to which. Project runs are `foreground`; work the company runs on itself (`kind: company`,
 * `auto_execute`) is `background`: it takes the back of the Endpoint queue, up to the floor that admits it anyway.
 * It never reorders the persona lock — one persona doing one thing at a time is the stronger rule. Derived from the
 * process; a run may carry an override when the human wants a company process now.
 */
export const Priority = z.enum(['foreground', 'background'])
export type Priority = z.infer<typeof Priority>

/**
 * `waiting_requirements` is the stage that did its work and cannot propose its gate yet, because a blocking
 * requirement is still open: evidence the company owes itself (it reworks) or a document only a person can hand over
 * (it is asked for, and the wait is bounded). It is not `failed`: nothing broke, and the run continues the moment the
 * requirement is met.
 */
export const RunState = z.enum(['waiting_project_start', 'held', 'running', 'executing', 'waiting_gate', 'waiting_requirements', 'blocked_budget', 'blocked_usage', 'failed', 'completed', 'interrupted', 'aborted'])
export type RunState = z.infer<typeof RunState>

/** One question a persona could not answer for itself, carried in the run context until someone answers it. */
export interface OpenQuestion {
  id: string
  text: string
  stage_id: string
  step_id: string
  actor: string
  asked_at: number
  answer?: string
  answered_by?: string
  answered_at?: number
  escalated_at?: number
  escalation_reason?: string
  forwarded_to?: string
  forwarded_at?: number
  forward_message_id?: string
  forward_note?: string
  forward_declined?: string
  /**
   * What a triage seat answered before a seat marked the question for the human anyway. The mark wins: the
   * question goes to the human, and this stays with it as the company's view rather than as the answer.
   */
  company_answer?: string
  company_answered_by?: string
  company_answered_at?: number
  /** The human set the question aside without answering it (stale, or a duplicate of another). */
  dismissed_at?: number
  dismissed_by?: string
  dismiss_reason?: string
}

/** A steer the human gave mid-run, waiting to reach the next step's prompt. */
export interface Steer { text: string; by: string; at: number; stage_id?: string }

/** What a blocked gate said, kept per stage so a rework attempt can be told what to fix. */
/**
 * One block a stage was given, and what the stage was offering when it was given. `fingerprint` is the content of
 * the stage's deliverables at that moment (see `stageFingerprint`): two blocks in a row on the same fingerprint mean
 * the rework changed nothing, which is the one case where blocking again would not help.
 */
export interface GateFeedback { at: number; by: string; proposal_id?: string; reason: string; feedback: string[]; attempt: number; fingerprint?: string; accepted?: string[] }

/**
 * A deliverable the jury finished with, and the exact bytes it finished with.
 *
 * Frozen is one-way within a stage: the next rework is told not to touch it, the publish tool refuses to
 * republish it, and the gate is not asked about it again. Recording the artefact and its hash is what lets a
 * later reader see what was accepted rather than only that something was.
 */
export interface AcceptedDeliverable { artefact_id: string; content_hash: string; title: string; by: string; at: number }

/** An effect an approved gate asked for that did not run: the run failed and this says what is still owed. */
export interface PendingEffect { effect: string; stage_id: string; decided_by: string }

/** Where a housekeeping run came from: the run, gate and decision that triggered it. */
export interface RunSource { run_id?: string; process_id?: string; stage_id?: string; proposal_id?: string; decision_id?: string }

/**
 * A run's own scratch space. The column is JSON and stays open — a company process carries its own inputs there
 * — but every key a second module reads is named here, so a shape change is a type error rather than a crash at
 * the far end. Read and write it through `runcontext.ts` in the runtime: `read`, `patch`, `questions`, `view`.
 */
/** What an `Occurrence` run knows about itself. */
export interface OccurrenceContext {
  /** The Timetable entry it answers; absent for a one-off. */
  entry_id?: string
  /** The one-off booking it answers; absent for a Timetable entry. */
  booking_id?: string
  /** The moment it was due, which is not when it started if the company caught it up after an outage. */
  due: number
  /** How many moments this entry has had, this one included — skipped ones count. */
  number: number
  /** The run the previous Occurrence of the same entry started. */
  previous_run_id?: string
}

export interface RunContext {
  // -- what the run was started for ------------------------------------------------------------
  /** One-line brief; the console titles the run with it. */
  topic?: string
  goal?: string
  prompt?: string
  project_id?: string
  /** The run, gate and decision a housekeeping run was spawned from. */
  source?: RunSource
  /** The run this one was spawned from (question triage, a process or guideline change). */
  source_run_id?: string | null
  scope?: string
  /** What a change process was asked for, with the rationale the console shows. */
  request?: { rationale?: string; [key: string]: unknown }
  target_project_id?: string | null
  target_process_id?: string
  template_id?: string | null
  guideline_id?: string | null
  /** Version the change is based on, so a stale proposal can be spotted. */
  base_version?: string | number | null
  /** `for_each: participants` fans a stage out over these actors. */
  participants?: string[]
  /** stage id → the `Stage split`: the share of this run's `Usage cap` reserved for that stage, in tokens. */
  stage_usage_caps?: Record<string, number> | undefined
  /** Which bound stopped the run at `blocked_usage`: the run's own cap, or the `Stage split` of the stage named here. */
  usage_block?: { scope: 'run' | 'stage'; stage_id?: string; used_tokens: number; cap_tokens: number } | undefined
  /** A `Hold`: the run waits before this stage until this moment; set while the run is `held`. */
  hold?: { stage_id: string; until: number } | undefined
  /** Set on a run a `Timetable` started: which Occurrence it is, so its work can say what changed since the last one. */
  occurrence?: OccurrenceContext | undefined
  /** Human override of the Priority this run's process implies (a company process that must run now); `undefined` clears it. */
  priority?: Priority | undefined

  // -- what a company process carries to its gate ----------------------------------------------
  proposed_topology?: unknown
  proposed_template?: unknown
  proposed_process?: unknown
  proposed_guideline?: unknown
  proposed_retirement?: unknown

  // -- the engine's own bookkeeping -------------------------------------------------------------
  /** Read through `questions()`: older runs stored these as `[stage/step] text` strings. */
  open_questions?: unknown
  /** The questions a triage run was created for. */
  question_ids?: string[]
  /** question id → why it needs the human, set by triage. */
  needs_human?: Record<string, string>
  /** stage id → the reworks that stage has been through. */
  gate_feedback?: Record<string, GateFeedback[]>
  /** stage id → deliverable key → what the jury accepted and will not be shown again. */
  accepted_deliverables?: Record<string, Record<string, AcceptedDeliverable>>
  /** stage id → the summary carried forward to the next stage. */
  abstracts?: Record<string, string>
  steers?: Steer[]
  /** This run waits for an idle company instead of starting on creation. */
  deferred?: boolean
  /**
   * The stage a blocked gate sent back for rework, read and cleared by that stage's next execution. It is what tells
   * the difference between the two reasons a stage runs again: a rework re-runs the stage whole, because the gate's
   * feedback is binding on all of it, while a stage resumed after falling over keeps the steps that got through.
   */
  rework_stage?: string
  /** Dead since ADR 0007: requirement id → ticked. Kept so runs written before it still parse; nothing reads them. */
  checklist_done?: Record<string, boolean>
  manual_done?: Record<string, boolean>
  web_search_done?: Record<string, boolean>
  /** How often autonomy has reworked the stage named here, because it could not satisfy its own requirements; capped. */
  autonomy_requirement_reworks?: { stage_id: string; count: number }
  /** An approved gate's effect that failed; the run is failed until it is dealt with. */
  pending_effect?: PendingEffect
  /** Why a run was interrupted, so the console can say so and a resume can undo it. */
  interrupt_reason?: string
  /** How often restart recovery has re-executed this run; capped so a crash loop cannot run forever. */
  restart_recoveries?: number

  [key: string]: unknown
}

export const ProcessRun = z.object({
  id: z.string(),
  process_id: z.string(),
  process_version: z.string(),
  project_id: z.string().optional(),
  state: RunState,
  current_stage_id: z.string().optional(),
  completed_stages: z.array(z.string()).default([]),
  waiting_proposal_id: z.string().optional(),
  initiator: z.string().optional(),
  /** Persona instance ids or actor refs that contributed to this run. */
  participants: z.array(z.string()).default([]),
  /** The run's own scratch space; see `RunContext` for the keys anything else reads. */
  run_context: z.record(z.string(), z.unknown()).default({}),
  /** Budget cap for this run in USD (falls back to the global default). */
  budget_cap_usd: z.number().optional(),
  /**
   * `Usage cap`: the tokens this run may spend before it stops, counted as `Usage` (input, output, cache read,
   * cache write) over every turn attributed to it. Unset falls back to `budget.defaultRunUsageTokens`; 0 is unlimited.
   */
  usage_cap_tokens: z.number().min(0).optional(),
  stage_attempt: z.record(z.string(), z.number()).default({}),
  last_error: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
/** The stored shape, with the run context read through its named keys rather than as a bag of unknowns. */
export type ProcessRun = Omit<z.infer<typeof ProcessRun>, 'run_context'> & { run_context: RunContext }

export const StageRunState = z.enum(['running', 'done', 'failed', 'cancelled'])
export type StageRunState = z.infer<typeof StageRunState>

export const StageRun = z.object({
  id: z.string(),
  run_id: z.string(),
  stage_id: z.string(),
  attempt: z.number().int(),
  state: StageRunState,
  artefact_ids: z.array(z.string()).default([]),
  cost_usd: z.number().default(0),
  started_at: z.number(),
  ended_at: z.number().optional(),
  error: z.string().optional(),
})
export type StageRun = z.infer<typeof StageRun>

export const StepRunState = z.enum(['running', 'done', 'failed', 'cancelled'])
export type StepRunState = z.infer<typeof StepRunState>

export const StepRun = z.object({
  id: z.string(),
  stage_run_id: z.string(),
  run_id: z.string(),
  step_id: z.string(),
  actor: z.string(),
  /** Harness session id of the agent that executed this step (for replay). */
  agent_session_id: z.string().optional(),
  state: StepRunState,
  artefact_ids: z.array(z.string()).default([]),
  cost_usd: z.number().default(0),
  input_tokens: z.number().default(0),
  output_tokens: z.number().default(0),
  /** Tool calls the agent made; the engine treats a step run with tool activity but no artefact as progress when a tool set check exists. */
  tool_calls: z.number().default(0),
  /** Tool name → calls, so a jury can see the evidence work (searches, reads) behind a step's claims. */
  tools_used: z.record(z.string(), z.number()).default({}),
  /**
   * How the persona handled its tools: calls that came back a failure, and which tools they were. A fact about the
   * work, kept because how well a persona calls tools is one of the things the company later wants to learn from,
   * and because a step that produced its artefact after ten failed calls is not the same work as one that did not.
   */
  tool_errors: z.number().int().default(0),
  tools_failed: z.record(z.string(), z.number()).default({}),
  /** Calls the company itself refused — a wrap-up, the write gate. Not the persona getting its tools wrong. */
  tool_refusals: z.number().int().default(0),
  /**
   * Whether the persona reported its result the way it was told to: `companai_submit` called with arguments matching
   * the step's output schema. Absent when the step had no structured contract, or the persona never reported at all.
   */
  submit_schema_valid: z.boolean().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  /** The answer ceiling this step ran under, in tokens, and whether the turn actually hit it (cut off mid-answer). */
  max_tokens: z.number().optional(),
  truncated: z.boolean().optional(),
  /** Turn wait: how long this step queued behind other work of the same persona before it could start. Absent on steps written before it was measured. */
  waited_ms: z.number().optional(),
  /** Endpoint queue: how long the Endpoint made this step's turn wait once the persona was free. */
  queued_ms: z.number().optional(),
  started_at: z.number(),
  ended_at: z.number().optional(),
})
export type StepRun = z.infer<typeof StepRun>

/**
 * What Priority a run's work carries: what the process implies, unless the run was given an override. Company
 * processes (and anything the company executes without a human click) are background; project work is foreground.
 */
export function runPriority(proc: { kind?: 'project' | 'company'; auto_execute?: boolean } | undefined, run: Pick<ProcessRun, 'run_context'>): Priority {
  const override = run.run_context.priority
  if (override === 'foreground' || override === 'background') return override
  return proc?.kind === 'company' || proc?.auto_execute ? 'background' : 'foreground'
}

/** States from which a run may execute its current stage. */
export function canExecute(run: ProcessRun): boolean {
  return run.state === 'running' && run.current_stage_id !== undefined && run.waiting_proposal_id === undefined
}

/** States a human steer may unblock back to `running`. */
export const STEERABLE_STATES: ReadonlySet<RunState> = new Set(['failed', 'blocked_budget', 'blocked_usage', 'interrupted'])
