/**
 * Read models — the derivations the console used to do for itself.
 *
 * "What is the state of this run, which of these questions is waiting for me, which artefact is the current
 * version" are answers the company owns, not the browser. They were computed in the components from raw rows, so
 * each view answered slightly differently (eight rules had two implementations, one per side of the HTTP seam)
 * and none of it could be tested without a DOM.
 *
 * Everything here is pure over rows: no store, no HTTP, no React. `api.ts` hands the results across the seam and
 * the components render what arrives.
 */
import { artefactTitleKey, deliverableKey, type Artefact, type ProcessRun, type Proposal, type StageRun, type StepRun } from '@companai/domain'
import * as runctx from './runcontext.ts'
import type { OpenQuestion } from './runcontext.ts'

// -- runs ---------------------------------------------------------------------------------------

/** Run states in which the company is still working on it — nothing for the human to do, and nothing finished. */
const ACTIVE_STATES: readonly string[] = ['held', 'running', 'executing', 'waiting_gate', 'waiting_requirements', 'waiting_project_start']

/**
 * The run a housekeeping run works for: reflections carry `source.run_id`, question triage and process or
 * guideline changes `source_run_id`. Such a run is folded into its parent's lane and inbox group instead of
 * getting its own.
 */
export function parentRunId(run: ProcessRun): string | undefined {
  const ctx = runctx.read(run)
  const id = typeof ctx.source_run_id === 'string' ? ctx.source_run_id : typeof ctx.source?.run_id === 'string' ? ctx.source.run_id : undefined
  return id && id !== run.id ? id : undefined
}

/** What every list of runs wants to know about a run, decided once. */
export interface RunFlags {
  /** The company is working on it right now. */
  active: boolean
  /** It will not move again: completed, or aborted at a gate. A failed run is neither active nor finished. */
  finished: boolean
  /** It is housekeeping for another run (reflection, question triage, a process change) rather than work of its own. */
  housekeeping: boolean
  parent_run_id?: string
  /** The run's one-line brief, trimmed to `TOPIC_CHARS` — a heading, never the brief itself. */
  topic?: string
}

/**
 * How much of a brief a heading gets. Longer than every place the console renders it (it slices to 60, 80 and
 * 110), short enough that two hundred of them are a few pages rather than a megabyte.
 */
export const TOPIC_CHARS = 160

/**
 * The first line of a brief, capped.
 *
 * `topic` said it was "already trimmed for a heading" and was not: a reflection's brief is a whole markdown
 * document — the decision, the steps, the artefacts, the jury — and `reflectOnGate` writes it straight into
 * `run_context.topic`. Copied whole into every list row it was 97.6% of a 1.77 MB `runs.list` on the box, with
 * one run contributing 43.7 KB. Nothing ever displayed more than 110 characters of it.
 */
function heading(topic: string): string {
  const line = topic.split('\n', 1)[0]!.trim()
  return line.length > TOPIC_CHARS ? `${line.slice(0, TOPIC_CHARS - 1).trimEnd()}…` : line
}

export function runFlags(run: ProcessRun): RunFlags {
  const parent = parentRunId(run)
  const raw = runctx.read(run).topic
  const topic = typeof raw === 'string' ? heading(raw) : raw
  return {
    active: ACTIVE_STATES.includes(run.state),
    finished: run.state === 'completed' || run.state === 'aborted',
    housekeeping: parent !== undefined,
    ...(parent ? { parent_run_id: parent } : {}),
    ...(typeof topic === 'string' && topic ? { topic } : {}),
  }
}

/** A run row with its flags, as the console reads it. */
export type RunRow = ProcessRun & RunFlags

export function runRow(run: ProcessRun): RunRow { return { ...run, ...runFlags(run) } }

/**
 * One run as a *list* shows it: everything except the working state it accumulated.
 *
 * `run_context` is where a run keeps what it is doing — the brief, the steers, gate feedback, abstracts, whatever
 * a stage put there — and it grows without bound. On the box it was 69% of a 6.7 MB `runs.list` response, whose
 * largest single run was 349 KB, and the console's list views read none of it: what they want from the context
 * is `topic`, which `RunFlags` already carries. The detail view asks `runs.get` and gets the whole thing.
 *
 * This is the same cut `runs.get` already makes for artefact bodies, applied one level up.
 */
export type RunListRow = Omit<RunRow, 'run_context'>

export function runListRow(run: ProcessRun): RunListRow {
  const { run_context: _working, ...rest } = runRow(run)
  return rest
}

// -- questions ----------------------------------------------------------------------------------

/**
 * Where each question stands. `open` is the only bucket that is the human's turn; `triage` is still with
 * management and the scientific lead, `forwarded` with the colleague who took it on, `done` answered or dismissed.
 *
 * A question written before triage existed (`legacy_…`, no `escalated_at`) counts as escalated: nobody is going
 * to triage it now, so it belongs to the human.
 */
export interface QuestionBuckets {
  open: OpenQuestion[]
  forwarded: OpenQuestion[]
  triage: OpenQuestion[]
  done: OpenQuestion[]
}

function escalated(q: OpenQuestion): boolean { return Boolean(q.escalated_at) || q.id.startsWith('legacy_') }

/** Whether this question is waiting for the human — the predicate the inbox and the run view share. */
export function waitsForHuman(q: OpenQuestion): boolean {
  return !settled(q) && escalated(q) && (!q.forwarded_to || Boolean(q.forward_declined))
}

/** Answered, or dismissed by the human. An empty answer is not an answer: the question stays the human's rather than counting as settled. */
function settled(q: OpenQuestion): boolean { return Boolean(q.answer) || Boolean(q.dismissed_at) }

export function questionBuckets(questions: readonly OpenQuestion[]): QuestionBuckets {
  return {
    open: questions.filter(waitsForHuman),
    forwarded: questions.filter(q => !settled(q) && escalated(q) && q.forwarded_to && !q.forward_declined),
    triage: questions.filter(q => !settled(q) && !escalated(q)),
    done: questions.filter(settled),
  }
}

// -- artefacts ----------------------------------------------------------------------------------

/** One deliverable and every version of it, newest last — the shape a version list renders from. */
export interface ArtefactVersions<A extends { id: string; title: string; created_at: number }> {
  title_key: string
  /** The current version. */
  current: A
  /** Superseded versions, newest first. */
  superseded: A[]
}

/**
 * Group artefacts into deliverables. A rework republishes a deliverable under the same title (agents like to
 * append "(rework 3)" or "— updated", which {@link artefactTitleKey} strips), so grouping by that key is what
 * separates "three versions of the problem canvas" from "three different artefacts".
 */
export function artefactVersions<A extends { id: string; title: string; created_at: number; artefact_type?: string | undefined }>(artefacts: readonly A[]): ArtefactVersions<A>[] {
  const groups = new Map<string, A[]>()
  for (const a of [...artefacts].sort((x, y) => x.created_at - y.created_at)) {
    // The declared type first, the title only where there is none: a rework that renames its deliverable is the
    // same deliverable, and the freeze, the fingerprint and the pack all key on `deliverableKey` already.
    const key = deliverableKey(a)
    groups.set(key, [...(groups.get(key) ?? []), a])
  }
  return [...groups.entries()]
    .map(([title_key, versions]) => ({ title_key, current: versions[versions.length - 1]!, superseded: versions.slice(0, -1).reverse() }))
    .sort((x, y) => y.current.created_at - x.current.created_at)
}

/** The latest version of each deliverable. */
export function latestPerTitle<A extends { id: string; title: string; created_at: number; artefact_type?: string | undefined }>(artefacts: readonly A[]): A[] {
  return artefactVersions(artefacts).map(g => g.current)
}

// -- one stage of a run -------------------------------------------------------------------------

/** What the run view shows for whichever stage the human clicked, decided for every stage up front. */
export interface StageView {
  artefact_ids: string[]
  /** The stage's deliverables, newest first: the current version of each and the ones it superseded. */
  versions: { title_key: string; current: string; superseded: string[] }[]
  step_run_ids: string[]
  /** The latest proposal of this stage, whose gate the view opens. */
  proposal_id?: string
  /** Plain words for where this stage stands. */
  summary: string
  /**
   * Diagnostics, not a dial. `max_tokens` is the `Answer ceiling` the stage's turns ran under — the model's own
   * maximum, which nobody here sets (ADR 0016) — `peak_output_tokens` the longest answer any of them produced, and
   * `truncated` says one ran into the ceiling and was cut off mid-answer: the way an Endpoint too narrow for the
   * work becomes visible. `usage_tokens` is what the stage spent, `usage_cap_tokens` the `Stage split` bounding it.
   */
  tokens: { max_tokens: number | null; peak_output_tokens: number; total_tokens: number; truncated: boolean; usage_tokens: number; usage_cap_tokens?: number }
}

export function stageViews(input: {
  run: ProcessRun
  stageIds: readonly string[]
  artefacts: readonly Artefact[]
  stageRuns: readonly StageRun[]
  stepRuns: readonly StepRun[]
  proposals: readonly Proposal[]
  /** stage id → what the stage has spent of the run's `Usage cap`, and the `Stage split` bounding it where there is one. */
  stageUsage?: Record<string, { used_tokens: number; cap_tokens?: number }>
}): Record<string, StageView> {
  const out: Record<string, StageView> = {}
  for (const stageId of input.stageIds) {
    // A meeting's artefacts belong to the meeting, not to the stage it was linked to.
    const artefacts = input.artefacts.filter(a => a.stage_id === stageId && !a.meeting_id)
    const runsOfStage = new Set(input.stageRuns.filter(sr => sr.stage_id === stageId).map(sr => sr.id))
    const proposal = [...input.proposals].reverse().find(p => p.stage_id === stageId)
    out[stageId] = {
      artefact_ids: artefacts.map(a => a.id),
      versions: artefactVersions(artefacts).map(g => ({ title_key: g.title_key, current: g.current.id, superseded: g.superseded.map(a => a.id) })),
      step_run_ids: input.stepRuns.filter(sr => runsOfStage.has(sr.stage_run_id)).map(sr => sr.id),
      ...(proposal ? { proposal_id: proposal.id } : {}),
      summary: stageSummary(input.run, stageId, artefacts.length),
      tokens: stageTokens(input.stepRuns.filter(sr => runsOfStage.has(sr.stage_run_id)), input.stageUsage?.[stageId]),
    }
  }
  return out
}

/** How close this stage's turns came to the answer ceiling, whether one hit it, and what the stage has spent. */
export function stageTokens(steps: readonly StepRun[], usage?: { used_tokens: number; cap_tokens?: number }): StageView['tokens'] {
  const peak = steps.reduce((m, st) => Math.max(m, st.output_tokens), 0)
  const total = steps.reduce((m, st) => m + st.input_tokens + st.output_tokens, 0)
  // The widest ceiling any turn of this stage ran under. A stage that never ran shows nothing rather than a guess.
  const applied = steps.map(st => st.max_tokens ?? 0).sort((a, b) => b - a)[0] ?? 0
  return {
    max_tokens: applied || null, peak_output_tokens: peak, total_tokens: total, truncated: steps.some(st => st.truncated),
    usage_tokens: usage?.used_tokens ?? total, ...(usage?.cap_tokens !== undefined ? { usage_cap_tokens: usage.cap_tokens } : {}),
  }
}

/** Where a stage stands, in the words the console shows. */
export function stageSummary(run: ProcessRun, stageId: string, artefactCount: number): string {
  if (run.current_stage_id !== stageId) return run.completed_stages.includes(stageId) ? 'Completed.' : 'Not started yet.'
  switch (run.state) {
    case 'waiting_gate': return 'Waiting for the gate decision.'
    case 'executing': return 'Specialist agents are working on this stage.'
    case 'running': return artefactCount ? 'Artefacts are ready; propose the gate when satisfied.' : 'Ready to execute.'
    default: return run.last_error ?? run.state
  }
}
