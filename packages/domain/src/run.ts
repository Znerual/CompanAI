/** Process runs — the live execution of a Process, stage by stage. */
import { z } from 'zod'

export const RunState = z.enum(['waiting_project_start', 'running', 'executing', 'waiting_gate', 'blocked_budget', 'failed', 'completed', 'interrupted', 'aborted'])
export type RunState = z.infer<typeof RunState>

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
  /** Free-form run inputs (topic, steers, checklist ticks). */
  run_context: z.record(z.string(), z.unknown()).default({}),
  /** Budget cap for this run in USD (falls back to the global default). */
  budget_cap_usd: z.number().optional(),
  stage_attempt: z.record(z.string(), z.number()).default({}),
  last_error: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type ProcessRun = z.infer<typeof ProcessRun>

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
  summary: z.string().optional(),
  error: z.string().optional(),
  started_at: z.number(),
  ended_at: z.number().optional(),
})
export type StepRun = z.infer<typeof StepRun>

/** States from which a run may execute its current stage. */
export function canExecute(run: ProcessRun): boolean {
  return run.state === 'running' && run.current_stage_id !== undefined && run.waiting_proposal_id === undefined
}

/** States a human steer may unblock back to `running`. */
export const STEERABLE_STATES: ReadonlySet<RunState> = new Set(['failed', 'blocked_budget', 'interrupted'])
