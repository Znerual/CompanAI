/** Store-owned record types not part of the pure domain. */
import { z } from 'zod'

export const KnowledgeScope = z.enum(['instance', 'project', 'shared', 'global'])
export type KnowledgeScope = z.infer<typeof KnowledgeScope>

export const KnowledgeItem = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  kind: z.string().default('finding'),
  scope: KnowledgeScope.default('global'),
  /** Persona instance id for `instance` scope, role for `shared` scope. */
  owner: z.string().optional(),
  process_id: z.string().optional(),
  stage_id: z.string().optional(),
  run_id: z.string().optional(),
  project_id: z.string().optional(),
  source_artefact_id: z.string().optional(),
  created_by: z.string(),
  tags: z.array(z.string()).default([]),
  created_at: z.number(),
})
export type KnowledgeItem = z.infer<typeof KnowledgeItem>

export const LedgerEntry = z.object({
  id: z.string(),
  ts: z.number(),
  kind: z.enum(['actual', 'reserve', 'release']),
  run_id: z.string().optional(),
  stage_id: z.string().optional(),
  stage_run_id: z.string().optional(),
  step_run_id: z.string().optional(),
  meeting_id: z.string().optional(),
  proposal_id: z.string().optional(),
  artefact_id: z.string().optional(),
  agent_session_id: z.string().optional(),
  actor: z.string().optional(),
  provider: z.string(),
  model: z.string(),
  input_tokens: z.number().default(0),
  output_tokens: z.number().default(0),
  cache_read_tokens: z.number().default(0),
  cache_write_tokens: z.number().default(0),
  cost_usd: z.number(),
})
export type LedgerEntry = z.infer<typeof LedgerEntry>

export const JobStatus = z.enum(['queued', 'running', 'done', 'failed', 'cancelled'])
export const Job = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  status: JobStatus,
  requested_by: z.string(),
  ref: z.record(z.string(), z.unknown()).default({}),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
  agent_session_id: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Job = z.infer<typeof Job>

export const ProcessRecord = z.object({
  id: z.string(),
  process_id: z.string(),
  version: z.string(),
  current: z.boolean(),
  source_path: z.string().optional(),
  yaml: z.string(),
  definition: z.unknown(),
  loaded_at: z.number(),
})
export type ProcessRecord = z.infer<typeof ProcessRecord>

export const ModelChangeRequest = z.object({
  id: z.string(),
  instance_id: z.string(),
  role: z.string(),
  project_id: z.string(),
  direction: z.enum(['up', 'down']),
  from_tier: z.string(),
  to_tier: z.string(),
  reason: z.string(),
  requested_by: z.string(),
  /** Who must decide (next hierarchy level); empty for self-service demotions. */
  decider: z.string().optional(),
  budget_view: z.string().optional(),
  status: z.enum(['applied', 'pending', 'approved', 'rejected']),
  decided_by: z.string().optional(),
  decision_reason: z.string().optional(),
  run_id: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type ModelChangeRequest = z.infer<typeof ModelChangeRequest>
