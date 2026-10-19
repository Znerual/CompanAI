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
  /** 0..1 — how much this memory should weigh in a prompt; global memories need ≥ 0.9. */
  significance: z.number().min(0).max(1).default(0.5),
  /** `stage`: only injected in that stage of that process; `process`: in that process; `general`: whenever relevant. */
  specificity: z.enum(['stage', 'process', 'general']).default('general'),
  status: z.enum(['active', 'retired']).default('active'),
  /** reflection at a gate, the persona's own tool, the psychiatrist's review, a promotion, or the human. */
  source: z.enum(['tool', 'reflection', 'psychiatrist', 'promotion', 'human', 'legacy']).default('legacy'),
  /** Where this memory came from: run/proposal/reflection or review job. */
  origin: z.record(z.string(), z.unknown()).default({}),
  last_reviewed_at: z.number().optional(),
  review_count: z.number().int().default(0),
  retired_reason: z.string().optional(),
  updated_at: z.number().optional(),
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
  /** Booked project: the run's or meeting's project, else the default-booking Leitprojekt. */
  project_id: z.string().optional(),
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
  /** A person has seen this failure and taken it out of the Inbox. The job stays failed; the error stays on record. */
  dismissed: z.object({ by: z.string(), at: z.number(), reason: z.string() }).optional(),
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

/** A write outside the project folder that waits for management. */
export const WriteRequest = z.object({
  id: z.string(),
  project_id: z.string(),
  actor: z.string(),
  tool: z.string(),
  path: z.string(),
  reason: z.string().default(''),
  /**
   * What an approval allows: the exact `path`, or everything beneath it. Defaults to the path, which is also what
   * every row written before this field existed becomes on its next read — the wide grants were never chosen.
   */
  scope: z.enum(['path', 'subtree']).default('path'),
  /** What the persona was doing when the write was held: the tool's own arguments, bounded. Seeds the reason the human can ask for. */
  arguments: z.string().default(''),
  /** The two sentences a persona wrote when asked why, and what the write does. Empty until someone asks. */
  explanation: z.object({ what: z.string(), why: z.string(), written_at: z.number() }).optional(),
  /**
   * Every time someone asked for that `Explanation`, and what came back when it did not arrive.
   *
   * Asking is an act on the request, not a gesture in one browser tab: without this, a person who asked and walked
   * away came back to a page that had forgotten the question and swallowed the error. An ask with no `error` and no
   * `explanation` beside it is one still running. (Not an `Attempt`, which the glossary gives to a stage's pass at
   * its work.)
   */
  explanation_asks: z.array(z.object({ at: z.number(), error: z.string().optional() })).default([]),
  /** The human's questions and the persona's answers about this write. Never part of the persona's own work context. */
  chat: z.array(z.object({ role: z.enum(['human', 'persona']), text: z.string(), at: z.number() })).default([]),
  run_id: z.string().optional(),
  step_run_id: z.string().optional(),
  /**
   * The rejected request this one asks again about, with what the persona says has changed since.
   *
   * A rejection is an answer, not a speed bump: the guard refuses the path from then on rather than filing the same
   * request again. One appeal is allowed, and it carries its own reasoning, so the person deciding sees what is new
   * rather than the same ask a second time.
   */
  supersedes: z.string().optional(),
  status: z.enum(['pending', 'approved', 'rejected']),
  decided_by: z.string().optional(),
  decision_reason: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type WriteRequest = z.infer<typeof WriteRequest>

/** One thing the company owns and may want to find again: a repository, a publication, a document, a dataset, a note. */
export const CatalogueKind = z.enum(['repo', 'publication', 'document', 'dataset', 'note', 'other'])
export type CatalogueKind = z.infer<typeof CatalogueKind>
export const CatalogueEntry = z.object({
  id: z.string(),
  /** Absolute path (directory for repo/dataset, file otherwise). Unique. */
  path: z.string(),
  kind: CatalogueKind,
  /** Leitprojekt that maintains this entry. */
  project_id: z.string().optional(),
  /** Charter root the path was found under. */
  root: z.string().optional(),
  title: z.string(),
  /** Written by the librarian; empty until annotated. */
  summary: z.string().default(''),
  tags: z.array(z.string()).default([]),
  /** Projects (ids) this thing relates to, as the librarian sees it. */
  related_projects: z.array(z.string()).default([]),
  /** Scanner facts: git remote, last commit, languages, page count, pdf title, file counts… */
  meta: z.record(z.string(), z.unknown()).default({}),
  /** First lines / first page, for the librarian to summarise from. */
  excerpt: z.string().default(''),
  /** Change detector (commit hash for repos, size+mtime otherwise); an entry whose hash changed loses its annotation. */
  hash: z.string(),
  size_bytes: z.number().default(0),
  mtime: z.number().default(0),
  indexed_at: z.number(),
  annotated_at: z.number().optional(),
  annotated_by: z.string().optional(),
})
export type CatalogueEntry = z.infer<typeof CatalogueEntry>
