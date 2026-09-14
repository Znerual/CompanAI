/**
 * Reward — what an `Attempt` was worth as a lesson, joined to its `Trace`s at `Export` and stored on neither.
 *
 * A Trace is facts about one model call. What the work was worth is decided later, by a gate, by a person, or by
 * nothing at all, and a shard is append-only: by the time a gate speaks, the Traces it judges have been written
 * for hours. So the label is a query over the decision chain, the ratings and the step runs — the same shape as
 * the eligibility filters in `dataset.ts`, and for the same reason (ADR 0014: Export is the deliberate act).
 *
 * A Reward is never a single number. CONTEXT.md is explicit about it: the company keeps the facts — the gate's
 * outcome, what the human said and changed, whether the persona reported the way it was told to, what went wrong
 * on the way — and decides what they are worth when it learns, because the weighing changes and the facts do not.
 *
 * The unit is the Attempt, which is one `stage_run_id`: a fresh StageRun per pass at the stage, carrying the
 * number of the pass. Every Trace of that Attempt carries the same key, so the join is exact rather than
 * reconstructed. What it cannot be is one Trace: an Attempt is many steps and each step many turns, and which of
 * those turns deserves the credit is precisely the question this module refuses to answer for the trainer.
 *
 * @module @companai/runtime/reward
 */
import { ratingProvenance, type Rating, type DecisionRecord, type StepRun } from '@companai/domain'
import type { TraceRecord } from '@companai/store'
import type { Companai } from './core.ts'

/** Who decided a `Reward`. A gate the company decided in a person's absence is the company's own opinion. */
export type LabelProvenance = 'human' | 'jury' | 'role' | 'policy'

/** How the work was actually done, as opposed to how it was judged. Summed across the Attempt's step runs. */
export interface AttemptExecution {
  steps: number
  tool_calls: number
  tool_errors: number
  tool_refusals: number
  tools_failed: Record<string, number>
  /**
   * Whether every step with a structured contract reported the way it was told to. Undefined when no step of the
   * Attempt had one — which is not the same as having ignored it.
   */
  submit_schema_valid?: boolean
  failed_steps: number
}

/** What the company knows about one `Attempt`, after the fact. Never stored on a Trace; built here, used at Export. */
export interface AttemptLabel {
  run_id: string
  stage_id: string
  stage_run_id: string
  /** Which pass at the stage this was, counted from 1. */
  attempt: number
  state: string
  /** The gate's outcome, absent when no gate has judged this Attempt. */
  outcome?: string
  decided_by?: string
  provenance?: LabelProvenance
  reason?: string
  /** What the decider changed about the work: a person's own edit, which is a demonstration and not just a verdict. */
  delta?: DecisionRecord['delta']
  /** What the jury found, when one voted. Kept whole: a vote's `fix` says what would have made the work pass. */
  jury?: unknown
  /** What people said about the artefacts of this Attempt, as an order rather than a score. */
  ratings: Rating[]
  execution: AttemptExecution
}

/** Where one `Trace` stands in the `Trajectory` of its `Attempt`. */
export interface TrajectoryPosition {
  stage_run_id: string
  /** Index of this Trace among the Attempt's, counted from 0 in the order the calls were made. */
  index: number
  /** How many Traces the Attempt produced in total. */
  of: number
  step_run_id?: string
  /**
   * The step run this one repeats after a transient provider failure. A retry writes its own StepRun and its own
   * Traces, so without this link one step read as several independent answers to the same question — which is
   * exactly what a method that counts samples per prompt must not do.
   */
  supersedes?: string
}

/** Human, jury, the company's own rule, or a role deciding on its own. */
function provenanceOf(decision: DecisionRecord): LabelProvenance {
  if (decision.decided_by === 'human' || decision.decided_by.startsWith('human:')) return 'human'
  if (decision.decided_by === 'policy' || decision.decided_by.startsWith('policy:')) return 'policy'
  if (decision.jury !== undefined && decision.decided_by === 'jury') return 'jury'
  return 'role'
}

/**
 * The decision that judged this Attempt, rather than any decision about this stage. A `DecisionRecord` carries
 * `run_id` and `stage_id` but no `stage_run_id`, so the Attempt's own window in time is what separates the gate
 * that blocked the first pass from the one that approved the rework: the earliest decision at or after the
 * Attempt started.
 */
function decisionFor(core: Companai, attempt: { run_id: string; stage_id: string; started_at: number }): DecisionRecord | undefined {
  return core.store.decisions.list({ run_id: attempt.run_id })
    .filter(d => d.stage_id === attempt.stage_id && d.created_at >= attempt.started_at)
    .sort((a, b) => a.created_at - b.created_at)[0]
}

function execution(steps: StepRun[]): AttemptExecution {
  const tools_failed: Record<string, number> = {}
  for (const s of steps) for (const [tool, n] of Object.entries(s.tools_failed)) tools_failed[tool] = (tools_failed[tool] ?? 0) + n
  const reported = steps.filter(s => s.submit_schema_valid !== undefined)
  return {
    steps: steps.length,
    tool_calls: steps.reduce((n, s) => n + s.tool_calls, 0),
    tool_errors: steps.reduce((n, s) => n + s.tool_errors, 0),
    tool_refusals: steps.reduce((n, s) => n + s.tool_refusals, 0),
    tools_failed,
    ...(reported.length ? { submit_schema_valid: reported.every(s => s.submit_schema_valid) } : {}),
    failed_steps: steps.filter(s => s.state === 'failed').length,
  }
}

/**
 * What one `Attempt` was worth as a lesson, or `undefined` when the `stage_run_id` names no Attempt. An Attempt
 * nobody judged still gets a label: it has execution facts, and it is valid work to learn the shape of — what it
 * does not get is an invented outcome.
 */
export function attemptLabel(core: Companai, stageRunId: string): AttemptLabel | undefined {
  const stageRun = core.store.stageRuns.get(stageRunId)
  if (!stageRun) return undefined
  const decision = decisionFor(core, stageRun)
  const artefacts = new Set(stageRun.artefact_ids)
  const ratings = core.store.ratings.list({ run_id: stageRun.run_id })
    .filter(r => r.stage_id === undefined || r.stage_id === stageRun.stage_id)
    // A Rating names artefacts; when the Attempt published some, only ratings about those belong to it.
    .filter(r => artefacts.size === 0 || artefacts.has(r.preferred_id) || (r.rejected_id !== undefined && artefacts.has(r.rejected_id)))
  return {
    run_id: stageRun.run_id, stage_id: stageRun.stage_id, stage_run_id: stageRun.id,
    attempt: stageRun.attempt, state: stageRun.state,
    ...(decision ? {
      outcome: decision.outcome, decided_by: decision.decided_by, provenance: provenanceOf(decision), reason: decision.reason,
      ...(decision.delta.length ? { delta: decision.delta } : {}),
      ...(decision.jury !== undefined ? { jury: decision.jury } : {}),
    } : {}),
    ratings,
    execution: execution(core.store.stepRuns.list({ stage_run_id: stageRun.id })),
  }
}

/** Who rated, in the words `Label provenance` uses. Re-exported so a caller need not reach into the domain. */
export { ratingProvenance }

/**
 * Where each of these Traces stands in its `Attempt`'s `Trajectory`. Traces with no Attempt behind them — a
 * facilitator decision, a meeting turn, the person's own chat — are absent from the result rather than given a
 * trajectory of one: they are work, but they are not an Attempt, and a `Reward` is about an Attempt.
 *
 * The records arrive in the order the store returns them, which is the order the calls were made (`at`, then
 * `seq`). Grouping preserves it, so the index is the position in the turn sequence and not a re-sort.
 */
export function trajectories(core: Companai, records: TraceRecord[]): Map<string, TrajectoryPosition> {
  const byAttempt = new Map<string, TraceRecord[]>()
  for (const r of records) {
    if (!r.stage_run_id) continue
    const list = byAttempt.get(r.stage_run_id)
    if (list) list.push(r)
    else byAttempt.set(r.stage_run_id, [r])
  }
  const superseded = supersedeLinks(core, [...byAttempt.keys()])
  const out = new Map<string, TrajectoryPosition>()
  for (const [stageRunId, list] of byAttempt) {
    list.forEach((r, index) => {
      const supersedes = r.step_run_id ? superseded.get(r.step_run_id) : undefined
      out.set(r.id, {
        stage_run_id: stageRunId, index, of: list.length,
        ...(r.step_run_id ? { step_run_id: r.step_run_id } : {}),
        ...(supersedes ? { supersedes } : {}),
      })
    })
  }
  return out
}

/**
 * Which step run each repeat superseded, read from the audit log rather than from the step runs themselves. The
 * engine already writes `process/step-retried` with the id of the run that failed, so the link exists; nothing
 * needs to be written twice for Export to find it.
 *
 * A retry is recorded before the repeat runs, so the repeat is the next step run of the same stage run to start
 * after the retry was recorded.
 */
function supersedeLinks(core: Companai, stageRunIds: string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (!stageRunIds.length) return out
  const retries = core.store.audit.list({ type: 'process/step-retried', limit: 1000 })
    .map(row => ({ at: row.ts, payload: row.payload as { failed_step_run_id?: string } }))
    .filter(r => typeof r.payload.failed_step_run_id === 'string')
  if (!retries.length) return out
  for (const stageRunId of stageRunIds) {
    const steps = core.store.stepRuns.list({ stage_run_id: stageRunId }).sort((a, b) => a.started_at - b.started_at)
    for (const retry of retries) {
      const failedIndex = steps.findIndex(s => s.id === retry.payload.failed_step_run_id)
      if (failedIndex < 0) continue
      const repeat = steps[failedIndex + 1]
      if (repeat) out.set(repeat.id, steps[failedIndex]!.id)
    }
  }
  return out
}
