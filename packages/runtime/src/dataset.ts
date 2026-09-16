/**
 * Export and retention — the two places a `Trace` may leave, or stop being kept.
 *
 * `Export` is the redaction boundary (ADR 0014). Traces are stored exactly as they happened, because guessing
 * redaction patterns on the first day is irreversible and protects the wrong boundary; what matters is the moment
 * data leaves the machine, which may be a rented one. So everything that must not go out is taken out here, once,
 * deliberately, and what left is written down in a manifest beside it.
 *
 * Retention keeps anything attached to a judged `Attempt` forever and prunes the rest on the clock. Age is the
 * wrong axis on its own: a rework pair from a year ago is still a valid preference pair, while yesterday's
 * background reflection is worth nothing.
 *
 * @module @companai/runtime/dataset
 */
import { mkdirSync, appendFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { traceProducedAnswer, traceTruncated, type Trace } from '@companai/domain'
import type { HydratedTrace, TraceRecord } from '@companai/store'
import type { Companai } from './core.ts'
import { ProcessError } from './engine.ts'
import { attemptLabel, trajectories, type AttemptLabel, type TrajectoryPosition } from './reward.ts'

/**
 * What one exported row is: a `HydratedTrace` whose every text has been through `redact`, plus what the company
 * later learned about the `Attempt` it belonged to and where it stood in that Attempt's `Trajectory`.
 *
 * The label is on every row of the Attempt rather than on one of them, and it is the Attempt's label rather than
 * a number derived from it. Which turn of an Attempt deserves the credit is a weighing, the weighing changes, and
 * the facts do not — so the facts go out and the weighing happens where the learning does.
 */
export interface ExportRow extends HydratedTrace {
  /** What the Attempt this call belonged to was worth as a lesson. Absent for a call that belonged to no Attempt. */
  attempt?: AttemptLabel
  /** Where this call stood in its Attempt's Trajectory. Absent for the same reason. */
  position?: TrajectoryPosition
}

export interface ExportSelection {
  since?: number
  until?: number
  run_id?: string
  project_id?: string
  guidelines_version?: string
  /** Only calls that produced an answer the persona meant to give: no ceiling hits, no failures. */
  answered_only?: boolean
  /** Leave out work the company ran on itself; learning from it is learning from its own opinions. */
  exclude_background?: boolean
  /**
   * Leave out calls that went out under whatever their endpoint was configured with. `sampler_pinned: false` means
   * the sampling distribution of that answer is unknown, which is what makes an off-policy correction unsound —
   * so a training set can ask for only the calls the company chose the settings for. Capture never makes this
   * judgement itself (ADR 0013): the fact is recorded, and eligibility is decided here.
   */
  exclude_unpinned?: boolean
  /**
   * Also take the calls that could not be placed as the company's work — another part of the harness talking to a
   * model in the same process, including the person's own chat. Off by default: an export is the company's work
   * leaving the machine, and those calls are not it.
   */
  include_unknown?: boolean
  limit?: number
}

export interface ExportManifest {
  at: number
  selection: ExportSelection
  rows: number
  /** Traces the selection matched but the answer-quality filters removed, by reason. */
  excluded: Record<string, number>
  /**
   * Rows — that is, Traces — whose `Attempt` carries an outcome, and rows whose Attempt carries none.
   *
   * Rows and Attempts are counted separately and named separately because they are not the same number and reading
   * one as the other flatters the set: a ten-turn Attempt contributes ten rows and one Attempt. The manifest used to
   * report only the row counts, under the name `judged`, beside an Attempt count called `attempts`.
   */
  judged_rows: number
  unjudged_rows: number
  /** The same split over whole `Attempt`s, which is the unit a `Reward` is about (ADR 0021). */
  judged_attempts: number
  unjudged_attempts: number
  /**
   * Judged Attempts by `Label provenance`. A gate decided in a person's absence is the company's own opinion
   * (CONTEXT.md), and an outcome alone cannot tell the two apart — so a set that looks judged can be a set the
   * company graded itself. The split is the only thing in the manifest that says which.
   */
  judged_by: Record<string, number>
  /** Rows belonging to no Attempt at all — a facilitator decision, a meeting turn. Still work, never a Reward. */
  unattached: number
  /** Distinct Attempts the set covers: how many whole `Trajectory`s a reader actually has. */
  attempts: number
  /** How many times each redaction rule fired across the whole export. */
  redactions: Record<string, number>
  models: string[]
  guidelines_versions: string[]
  /** True when the set holds more than one model, or more than one `Guidelines version`. Both are distributions
   * that must never be mixed by accident; naming it in the manifest is what makes a mix a decision. */
  mixed_models: boolean
  mixed_guidelines: boolean
  file: string
}

/**
 * What must never leave. Each rule is named so the manifest can say what fired and how often — a redaction nobody
 * can audit is a redaction nobody can trust.
 */
const REDACTIONS: { name: string; pattern: RegExp; replacement: string }[] = [
  { name: 'bearer-token', pattern: /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{12,}={0,2}/g, replacement: 'Bearer [redacted]' },
  { name: 'api-key-assignment', pattern: /\b([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*)\s*[:=]\s*["']?[^\s"',}]{8,}/g, replacement: '$1=[redacted]' },
  { name: 'private-key-block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: '[redacted private key]' },
  { name: 'authorization-header', pattern: /"[Aa]uthorization"\s*:\s*"[^"]+"/g, replacement: '"authorization":"[redacted]"' },
]

/** A call whose answer is the answer the persona meant to give: not cut off at the ceiling, not a failure. */
function answered(record: Pick<TraceRecord, 'finish'>): boolean {
  const asTrace = { finish: record.finish, parts: [{ type: 'text', text: '' }] } as Trace
  return !traceTruncated(asTrace) && traceProducedAnswer(asTrace)
}

/** Apply every rule, counting what fired. The counts go in the manifest, the matches do not. */
export function redact(text: string, counts: Record<string, number>): string {
  let out = text
  for (const rule of REDACTIONS) {
    // A fresh regex per pass: the rules are global, and reusing one inside its own replace callback is how
    // `lastIndex` bugs get written.
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags)
    const hits = out.match(pattern)?.length ?? 0
    if (!hits) continue
    counts[rule.name] = (counts[rule.name] ?? 0) + hits
    out = out.replace(pattern, rule.replacement)
  }
  return out
}

export class TraceExport {
  constructor(private readonly core: Companai) {}

  /**
   * Write a redacted set to `dir` as one compressed JSONL file plus a manifest. JSONL because an export is
   * produced once and read whole; the columnar form a training pipeline wants is one conversion away, and that
   * conversion is deliberately a separate step so the thing that leaves the machine is reviewable as text first.
   */
  run(dir: string, selection: ExportSelection = {}): ExportManifest {
    // One rule for a company that keeps no Traces: reading finds nothing and sweeping does nothing, but anything
    // asked to *produce* something says it cannot. Export is the third kind.
    const traces = this.core.store.traces
    if (!traces) throw new ProcessError('this company keeps no traces: nothing to export', 'NOT_FOUND')
    mkdirSync(dir, { recursive: true })
    const at = Date.now()
    const file = `traces-${new Date(at).toISOString().replace(/[:.]/g, '-')}.jsonl.zst`
    const path = join(dir, file)
    if (existsSync(path)) rmSync(path)

    const redactions: Record<string, number> = {}
    const excluded: Record<string, number> = {}
    const models = new Set<string>()
    const versions = new Set<string>()
    const attempts = new Set<string>()
    let rows = 0
    let judged = 0
    let unjudged = 0
    let unattached = 0
    const judgedAttempts = new Set<string>()
    const unjudgedAttempts = new Set<string>()
    const judgedBy: Record<string, number> = {}

    // The selection first, then the limit, and only then the trajectories: an index computed over rows the export
    // goes on to leave behind would describe a Trajectory nobody receives. `of` must count what is in the file.
    const selected = [...this.select(traces.list(this.query(selection)), selection, excluded)]
      .slice(0, selection.limit ?? Number.MAX_SAFE_INTEGER)
    const positions = trajectories(this.core, selected)
    const labels = new Map<string, AttemptLabel | undefined>()

    for (const record of selected) {
      const position = positions.get(record.id)
      const stageRunId = position?.stage_run_id
      if (stageRunId !== undefined && !labels.has(stageRunId)) labels.set(stageRunId, attemptLabel(this.core, stageRunId))
      const label = stageRunId !== undefined ? labels.get(stageRunId) : undefined
      const row = this.row(record, redactions, label, position)
      if (!row) { excluded['unreadable'] = (excluded['unreadable'] ?? 0) + 1; continue }
      appendFileSync(path, zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n', 'utf8')))
      models.add(`${row.trace.request.provider}/${row.trace.request.model}`)
      if (row.trace.guidelines_version) versions.add(row.trace.guidelines_version)
      if (!row.attempt) unattached++
      else {
        attempts.add(row.attempt.stage_run_id)
        if (row.attempt.outcome) {
          judged++
          if (!judgedAttempts.has(row.attempt.stage_run_id)) {
            judgedAttempts.add(row.attempt.stage_run_id)
            const by = row.attempt.provenance ?? 'unknown'
            judgedBy[by] = (judgedBy[by] ?? 0) + 1
          }
        } else {
          unjudged++
          unjudgedAttempts.add(row.attempt.stage_run_id)
        }
      }
      rows++
    }

    const manifest: ExportManifest = {
      at, selection, rows, excluded, redactions,
      judged_rows: judged, unjudged_rows: unjudged,
      judged_attempts: judgedAttempts.size, unjudged_attempts: unjudgedAttempts.size, judged_by: judgedBy,
      unattached, attempts: attempts.size,
      models: [...models].sort(), guidelines_versions: [...versions].sort(),
      mixed_models: models.size > 1, mixed_guidelines: versions.size > 1, file,
    }
    writeFileSync(join(dir, `${file}.manifest.json`), JSON.stringify(manifest, null, 2))
    this.core.record('trace/exported', 'human', { dir, ...manifest }, undefined)
    return manifest
  }

  private query(selection: ExportSelection): Record<string, unknown> {
    return {
      ...(selection.since !== undefined ? { since: selection.since } : {}),
      ...(selection.until !== undefined ? { until: selection.until } : {}),
      ...(selection.run_id ? { run_id: selection.run_id } : {}),
      ...(selection.project_id ? { project_id: selection.project_id } : {}),
      ...(selection.guidelines_version ? { guidelines_version: selection.guidelines_version } : {}),
      limit: Number.MAX_SAFE_INTEGER,
    }
  }

  /** Eligibility is a query, never a property of the stored Trace: the filters live here and nowhere else. */
  private *select(records: TraceRecord[], selection: ExportSelection, excluded: Record<string, number>): Generator<TraceRecord> {
    for (const r of records) {
      if (selection.answered_only && !answered(r)) {
        excluded[r.finish] = (excluded[r.finish] ?? 0) + 1
        continue
      }
      if (!selection.include_unknown && r.origin !== 'company') {
        excluded['unplaced'] = (excluded['unplaced'] ?? 0) + 1
        continue
      }
      if (selection.exclude_background && r.priority === 'background') {
        excluded['background'] = (excluded['background'] ?? 0) + 1
        continue
      }
      // Null is a row written before the column existed: its sampler is unknown, which is the thing this excludes.
      if (selection.exclude_unpinned && r.sampler_pinned !== 1) {
        excluded['unpinned-sampler'] = (excluded['unpinned-sampler'] ?? 0) + 1
        continue
      }
      yield r
    }
  }

  private row(record: TraceRecord, redactions: Record<string, number>, label?: AttemptLabel, position?: TrajectoryPosition): ExportRow | undefined {
    const traces = this.core.store.traces!
    const hydrated = traces.hydrate(record.id)
    if (!hydrated) return undefined
    return {
      ...(label ? { attempt: label } : {}),
      ...(position ? { position } : {}),
      trace: {
        ...hydrated.trace,
        parts: hydrated.trace.parts.map(p => ({ ...p, text: redact(p.text, redactions), ...(p.arguments ? { arguments: redact(p.arguments, redactions) } : {}) })),
        ...(hydrated.trace.failure ? { failure: { ...hydrated.trace.failure, message: redact(hydrated.trace.failure.message, redactions) } } : {}),
      },
      ...(hydrated.system !== undefined ? { system: redact(hydrated.system, redactions) } : {}),
      ...(hydrated.tools !== undefined ? { tools: redact(hydrated.tools, redactions) } : {}),
      ...(hydrated.messages !== undefined ? { messages: redact(hydrated.messages, redactions) } : {}),
    }
  }
}

export interface RetentionPolicy {
  /**
   * How long unjudged traffic is kept, in days. Work attached to a judged `Attempt` is never pruned by age.
   * Optional on purpose: a window nobody named is not a window of zero, so leaving it out keeps that traffic.
   */
  keepUnjudgedDays?: number
  /**
   * How long the company's own background work is kept. Shorter, because it is the least useful to learn from.
   * Optional for the same reason as `keepUnjudgedDays`.
   */
  keepBackgroundDays?: number
  now?: number
}

export interface RetentionReport {
  considered: number
  pruned: number
  kept_judged: number
  kept_recent: number
  /** Set when the call named no window at all, so nothing was even looked at. Absent on a real prune. */
  no_policy?: true
}

/**
 * Prune by eligibility rather than by age alone. A Trace produced by a judged `Attempt` is what a preference pair
 * is built from, so it is kept for good; everything else ages out.
 *
 * Two things this is careful about. An Attempt is a stage attempt, not a run, so the keep rule reads the stage
 * that was decided rather than "something in this run was decided once" — otherwise one gate would preserve every
 * Trace the run ever made. And the company's own background work ages out even inside a judged run: it is not
 * what the Attempt was judged on, and it is the least useful thing to learn from.
 *
 * Only the pointer rows are removed here. The shard bytes stay until a shard has no rows left, at which point the
 * whole file goes — a shard is append-only, so there is no such thing as deleting one record from inside it.
 *
 * A policy that names no window deletes nothing. The windows used to default to 90 and 7 days at the API, which
 * made a `traces.prune` typed with no arguments delete every background Trace older than a week — the bulk of the
 * corpus — without the caller having chosen a number. Deleting is the one thing here that cannot be undone, so it
 * now takes a stated window, and a call that states none says `no_policy` rather than quietly doing nothing.
 */
export function pruneTraces(core: Companai, policy: RetentionPolicy): RetentionReport {
  const traces = core.store.traces
  if (!traces) return { considered: 0, pruned: 0, kept_judged: 0, kept_recent: 0 }
  if (policy.keepUnjudgedDays === undefined && policy.keepBackgroundDays === undefined) {
    return { considered: 0, pruned: 0, kept_judged: 0, kept_recent: 0, no_policy: true }
  }
  const now = policy.now ?? Date.now()
  const judged = judgedStages(core)
  const report: RetentionReport = { considered: 0, pruned: 0, kept_judged: 0, kept_recent: 0 }
  const doomed: string[] = []
  for (const r of traces.list({ limit: Number.MAX_SAFE_INTEGER })) {
    report.considered++
    const background = r.priority === 'background'
    if (!background && r.run_id && judged.has(`${r.run_id} ${r.stage_id ?? ''}`)) { report.kept_judged++; continue }
    const days = background ? policy.keepBackgroundDays : policy.keepUnjudgedDays
    // A kind whose window was not named is kept whatever its age: the caller chose a window for the other kind.
    if (days === undefined || now - r.at < days * 86_400_000) { report.kept_recent++; continue }
    doomed.push(r.id)
  }
  if (doomed.length) {
    core.store.transaction(() => { for (const id of doomed) traces.forget(id) })
    report.pruned = doomed.length
  }
  traces.collectGarbage()
  return report
}

/**
 * Every stage a gate has decided, as `run_id stage_id`. Read straight from the decision table rather than through
 * a page of records: a limit here would quietly start pruning judged work the day the company passed it.
 */
function judgedStages(core: Companai): Set<string> {
  // `stage_id` is not an indexed column of the decision repo, so it is read out of the stored document itself.
  const rows = core.store.db.prepare("SELECT DISTINCT run_id, json_extract(data, '$.stage_id') AS stage_id FROM decisions").all() as unknown as { run_id: string; stage_id: string }[]
  return new Set(rows.map(r => `${r.run_id} ${r.stage_id}`))
}
