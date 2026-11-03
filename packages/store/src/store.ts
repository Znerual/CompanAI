/**
 * CompanaiStore — one SQLite database (node:sqlite, WAL) holding every durable CompanAI record.
 * Synchronous API: DatabaseSync makes each call atomic; `transaction()` groups several.
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  Artefact, DecisionRecord, ExplorationPolicy, TimetableArming, Operator, Guideline, Rating, GuidelineDelta, SearchNode, SearchTree, Template, Meeting, MeetingTurn, Message, PersonaInstance, ProcessRun, Project, Proposal, StageRun, StepRun, Topology,
  canonicalJson, computeAuditHash, computeDecisionHash, cosine, newId, parseProcess, serializeProcessYaml, verifyAuditChain,
  type AuditEvent, type AuditEventInput, type Process,
} from '@companai/domain'
import { JsonRepo } from './repo.ts'
import { TraceStore } from './traces.ts'
import { runMigrations } from './migrations.ts'
import { migrationSteps } from './steps.ts'
import { CatalogueEntry, Job, KnowledgeItem, LedgerEntry, ModelChangeRequest, ProcessRecord, WriteRequest, type CatalogueKind } from './types.ts'

const DAY = 86_400_000
const BUCKET_MS = { hour: 3_600_000, day: DAY, week: 7 * DAY } as const

export type LedgerBucket = keyof typeof BUCKET_MS
/** What a usage row is grouped by: the project it was booked to, the Endpoint that served it, or the model. */
export type LedgerGrouping = 'project' | 'endpoint' | 'model'
export interface LedgerTotals { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; entries: number }
/** What a slice of the ledger adds up to. `usage_tokens` is `Usage` whole — input, output, cache read, cache write — which is what a `Usage cap` is measured against. */
export interface LedgerSum { cost_usd: number; entries: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; usage_tokens: number }
export interface LedgerSeriesEntry {
  /** The grouping value: a project id (`null` when the entry was booked to no project), an Endpoint route, or a model. */
  key: string | null
  totals: LedgerTotals
  /** One entry per bucket, in `buckets` order; empty buckets are zeroes, never gaps. */
  points: LedgerTotals[]
}
export interface LedgerSeriesQuery {
  group_by: LedgerGrouping
  /** Inclusive lower bound (ms); defaults to the oldest entry. */
  since?: number
  /** Exclusive upper bound (ms); defaults to now. */
  until?: number
  bucket?: LedgerBucket | 'auto'
  /** Minutes to add to UTC to reach the reader's local time (`-new Date().getTimezoneOffset()`). */
  offset_minutes?: number
  /** `null` selects the entries booked to no project. */
  project_id?: string | null
  provider?: string
  model?: string
}
/** One agent session as the ledger sums it, with its newest entry for who ran it and where. */
export interface LedgerSessionAggregate { session_id: string; first_at: number; last_at: number; requests: number; input_tokens: number; output_tokens: number; cost_usd: number; last: LedgerEntry }
export interface LedgerSeries {
  bucket: LedgerBucket
  bucket_ms: number
  from: number
  to: number
  group_by: LedgerGrouping
  buckets: number[]
  series: LedgerSeriesEntry[]
  total: LedgerTotals
}

/** Hour under three days, day under four months, week beyond: calendar widths a reader recognises. */
function autoBucket(span: number): LedgerBucket { return span <= 3 * DAY ? 'hour' : span <= 120 * DAY ? 'day' : 'week' }
function zeroTotals(): LedgerTotals { return { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, entries: 0 } }
function addTotals(a: LedgerTotals, b: LedgerTotals): void {
  a.input_tokens += b.input_tokens; a.output_tokens += b.output_tokens
  a.cache_read_tokens += b.cache_read_tokens; a.cache_write_tokens += b.cache_write_tokens
  a.cost_usd += b.cost_usd; a.entries += b.entries
}

export interface StoreOptions {
  path: string
  /** Where `Trace` shards are written. Absent means the company keeps no Traces, and `traces` is undefined. */
  tracesDir?: string
}

export class CompanaiStore {
  readonly db: DatabaseSync
  readonly projects: JsonRepo<Project>
  readonly personas: JsonRepo<PersonaInstance>
  readonly runs: JsonRepo<ProcessRun>
  readonly stageRuns: JsonRepo<StageRun>
  readonly stepRuns: JsonRepo<StepRun>
  readonly proposals: JsonRepo<Proposal>
  readonly artefacts: JsonRepo<Artefact>
  readonly meetings: JsonRepo<Meeting>
  readonly turns: JsonRepo<MeetingTurn>
  readonly deltas: JsonRepo<GuidelineDelta>
  readonly jobs: JsonRepo<Job>
  readonly modelRequests: JsonRepo<ModelChangeRequest>
  readonly topologies: JsonRepo<Topology>
  readonly messages: JsonRepo<Message>
  readonly guidelines: JsonRepo<Guideline>
  readonly templates: JsonRepo<Template>
  readonly writeRequests: JsonRepo<WriteRequest>
  readonly ratings: JsonRepo<Rating>
  readonly operators: JsonRepo<Operator>
  readonly explorationPolicies: JsonRepo<ExplorationPolicy>
  readonly searchTrees: JsonRepo<SearchTree>
  readonly searchNodes: JsonRepo<SearchNode>
  readonly processRecords: JsonRepo<ProcessRecord>
  /** Where each process's `Timetable` is armed, what its entries did there, and the one-off Occurrences booked. */
  readonly timetables: JsonRepo<TimetableArming>
  private readonly decisionRepo: JsonRepo<DecisionRecord>
  /** Undefined when no `tracesDir` was configured: a company that keeps no Traces is a company that cannot learn, not a broken one. */
  readonly traces: TraceStore | undefined
  private txDepth = 0

  constructor(readonly options: StoreOptions) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true })
    this.db = new DatabaseSync(options.path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    this.processRecords = new JsonRepo(this.db, { table: 'process_defs', schema: ProcessRecord, indexes: { process_id: r => r.process_id, version: r => r.version, current: r => r.current ? 1 : 0 } })
    this.timetables = new JsonRepo(this.db, { table: 'timetables', schema: TimetableArming, indexes: { process_id: r => r.process_id, project_id: r => r.project_id ?? null, armed: r => r.armed ? 1 : 0 } })
    this.projects = new JsonRepo(this.db, { table: 'projects', schema: Project, indexes: {} })
    this.personas = new JsonRepo(this.db, { table: 'personas', schema: PersonaInstance, indexes: { role: r => r.role, project_id: r => r.project_id } })
    this.runs = new JsonRepo(this.db, { table: 'runs', schema: ProcessRun, indexes: { process_id: r => r.process_id, project_id: r => r.project_id ?? null, state: r => r.state, waiting_proposal_id: r => r.waiting_proposal_id ?? null, created_at: r => r.created_at } })
    this.stageRuns = new JsonRepo(this.db, { table: 'stage_runs', schema: StageRun, indexes: { run_id: r => r.run_id, stage_id: r => r.stage_id, state: r => r.state } })
    this.stepRuns = new JsonRepo(this.db, { table: 'step_runs', schema: StepRun, indexes: { run_id: r => r.run_id, stage_run_id: r => r.stage_run_id, state: r => r.state, agent_session_id: r => r.agent_session_id ?? null } })
    this.proposals = new JsonRepo(this.db, { table: 'proposals', schema: Proposal, indexes: { run_id: r => r.run_id, process_id: r => r.process_id, stage_id: r => r.stage_id, status: r => r.status, deadline_at: r => r.deadline_at } })
    this.decisionRepo = new JsonRepo(this.db, { table: 'decisions', schema: DecisionRecord, indexes: { proposal_id: r => r.proposal_id, run_id: r => r.run_id, outcome: r => r.outcome, created_at: r => r.created_at } })
    this.artefacts = new JsonRepo(this.db, { table: 'artefacts', schema: Artefact, indexes: { run_id: r => r.run_id ?? null, process_id: r => r.process_id, stage_id: r => r.stage_id, project_id: r => r.project_id ?? null, kind: r => r.kind, artefact_type: r => r.artefact_type ?? null, meeting_id: r => r.meeting_id ?? null, created_by: r => r.created_by, created_at: r => r.created_at } })
    this.meetings = new JsonRepo(this.db, { table: 'meetings', schema: Meeting, indexes: { status: r => r.status, project_id: r => r.project_id ?? null, linked_run_id: r => r.linked_run_id ?? null, created_at: r => r.created_at } })
    this.turns = new JsonRepo(this.db, { table: 'meeting_turns', schema: MeetingTurn, indexes: { meeting_id: r => r.meeting_id, seq: r => r.seq, round: r => r.round } })
    this.deltas = new JsonRepo(this.db, { table: 'guideline_deltas', schema: GuidelineDelta, indexes: { meeting_id: r => r.meeting_id, status: r => r.status, kind: r => r.kind, run_id: r => r.run_id ?? null } })
    // A job's `ref` is where it belongs — the run, meeting or project whose work it is. Those three are indexed,
    // because every caller wants a job by them: without the columns each one fetched the newest N jobs and filtered
    // `ref` in JS, so a busy company hid a meeting's own workers past the limit.
    this.jobs = new JsonRepo(this.db, {
      table: 'jobs', schema: Job,
      indexes: {
        status: r => r.status, kind: r => r.kind, created_at: r => r.created_at,
        run_id: r => refId(r.ref.run_id), meeting_id: r => refId(r.ref.meeting_id), project_id: r => refId(r.ref.project_id),
      },
    })
    this.modelRequests = new JsonRepo(this.db, { table: 'model_requests', schema: ModelChangeRequest, indexes: { instance_id: r => r.instance_id, status: r => r.status, project_id: r => r.project_id, decider: r => r.decider ?? null } })
    this.topologies = new JsonRepo(this.db, { table: 'topologies', schema: Topology, indexes: { project_id: r => r.project_id, version: r => r.version, active: r => r.active ? 1 : 0 } })
    this.messages = new JsonRepo(this.db, { table: 'messages', schema: Message, indexes: { project_id: r => r.project_id, channel_id: r => r.channel_id, from_actor: r => r.from, to_actor: r => r.to ?? null, in_reply_to: r => r.in_reply_to ?? null, kind: r => r.kind, run_id: r => r.run_id ?? null, created_at: r => r.created_at } })
    this.guidelines = new JsonRepo(this.db, { table: 'guidelines', schema: Guideline, indexes: { guideline_id: r => r.guideline_id, version: r => r.version, current: r => r.current ? 1 : 0, status: r => r.status } })
    this.templates = new JsonRepo(this.db, { table: 'templates', schema: Template, indexes: { template_id: r => r.template_id, scope_key: r => r.scope === 'company' ? 'company' : r.project_id ?? 'company', version: r => r.version, current: r => r.current ? 1 : 0, status: r => r.status } })
    this.writeRequests = new JsonRepo(this.db, { table: 'write_requests', schema: WriteRequest, indexes: { project_id: r => r.project_id, status: r => r.status, actor: r => r.actor } })
    this.ratings = new JsonRepo(this.db, { table: 'ratings', schema: Rating, indexes: { preferred_id: r => r.preferred_id, rejected_id: r => r.rejected_id ?? null, rated_by: r => r.rated_by, provenance: r => r.provenance, run_id: r => r.run_id ?? null, created_at: r => r.created_at } })
    // Operators are looked up by the name the proxy presents, which an admin may rebind; the id is never re-derived.
    this.operators = new JsonRepo(this.db, { table: 'operators', schema: Operator, indexes: { external_name: r => r.external_name, level: r => r.level, disabled: r => r.disabled ? 1 : 0 } })
    // Versioned like a Guideline and for the same reason: what the company decided last quarter has to stay
    // readable next to what it decided this one, and `current` is the one in force rather than the newest written.
    this.explorationPolicies = new JsonRepo(this.db, { table: 'exploration_policies', schema: ExplorationPolicy, indexes: { policy_id: r => r.policy_id, version: r => r.version, current: r => r.current ? 1 : 0, created_at: r => r.created_at } })
    this.searchTrees = new JsonRepo(this.db, { table: 'search_trees', schema: SearchTree, indexes: { state: r => r.state, project_id: r => r.project_id ?? null, run_id: r => r.run_id ?? null, created_at: r => r.created_at } })
    // `parent_id` is indexed because every walk of a tree asks for one node's children, and `state` because a
    // replay reads the settled nodes and a live search reads the unsettled ones, never both at once.
    this.searchNodes = new JsonRepo(this.db, { table: 'search_nodes', schema: SearchNode, indexes: { tree_id: r => r.tree_id, parent_id: r => r.parent_id ?? null, state: r => r.state, depth: r => r.depth, project_id: r => r.project_id ?? null, run_id: r => r.run_id ?? null, stage_run_id: r => r.stage_run_id ?? null, created_at: r => r.created_at } })
    // The hand-written tables, the columns later versions added and the backfills that placed old rows all live in
    // one ordered history now (`steps.ts`), so what shape this database is in is a question with an answer.
    this.traces = options.tracesDir ? new TraceStore(this.db, options.tracesDir) : undefined
    this.migrations = runMigrations(this.db, migrationSteps(this.traces), fn => this.transaction(fn))
  }

  /** The steps this open ran, empty on every open after the first. `store.doctor` reports the full list. */
  readonly migrations: string[]



  static memory(): CompanaiStore { return new CompanaiStore({ path: ':memory:' }) }

  /**
   * Rows that no longer parse with the current schemas (skipped by `list`, kept on disk), per table — plus the two
   * things about the Trace corpus that nothing else counts.
   *
   * `traces.unreferenced` is bytes in a shard that no pointer row addresses (ADR 0015's record without its index).
   * `traces_without_usage` is the other half of ADR 0013's invariant: a `Trace` and the ledger row for the same
   * response must join one to one, and the only join available without a trace id on the ledger is per session.
   * A session with fewer `actual` rows than Traces *that reported tokens* is a call the company made and did not
   * book. Responses the endpoint reported no usage for are left out: there is nothing to book, they happen, and
   * counting them left the number permanently nonzero — which is a detector that can never fire meaningfully
   * again. Both are reported rather than repaired: what to do about them depends on what they turn out to be.
   */
  doctor(): { tables: Record<string, { rows: number; unreadable: number }>; unreadable_total: number; traces_without_usage: number } {
    const tables: Record<string, { rows: number; unreadable: number }> = {}
    let total = 0
    for (const repo of [this.projects, this.personas, this.runs, this.stageRuns, this.stepRuns, this.proposals, this.artefacts, this.meetings, this.turns, this.deltas, this.jobs, this.modelRequests, this.topologies, this.messages, this.guidelines, this.templates, this.writeRequests, this.processRecords, this.decisionRepo] as unknown as JsonRepo<{ id: string }>[]) {
      const r = repo.doctor(); tables[repo.table] = r; total += r.unreadable
    }
    // Traces are not a JsonRepo: their rows point at bytes in a shard, and those bytes can go missing under them.
    let unbooked = 0
    if (this.traces) {
      const r = this.traces.doctor(); tables['traces'] = r; total += r.unreadable
      // Only the responses that reported tokens are counted. A response the endpoint reported no usage for has
      // nothing to book, so counting it made this number rise and never fall — and a detector that is permanently
      // nonzero cannot say anything about the next real fault. `usage_tokens IS NULL` is the honest exclusion: the
      // endpoint said nothing. Rows written before the column existed are null too, so a database that predates it
      // reads 0 here rather than a number made up out of what it cannot know.
      unbooked = Number((this.db.prepare(`SELECT COALESCE(SUM(MAX(0, t.n - COALESCE(l.n, 0))), 0) AS missing FROM
        (SELECT agent_session_id s, count(*) n FROM traces WHERE agent_session_id IS NOT NULL AND usage_tokens > 0 GROUP BY agent_session_id) t
        LEFT JOIN (SELECT agent_session_id s, count(*) n FROM ledger WHERE kind = 'actual' AND agent_session_id IS NOT NULL GROUP BY agent_session_id) l
        ON l.s = t.s`).get() as unknown as { missing: number } | undefined)?.missing ?? 0)
    }
    return { tables, unreadable_total: total, traces_without_usage: unbooked }
  }

  /**
   * Whether this store has been closed.
   *
   * Asked by whoever writes on the way down. The process is torn down from one disposer, so work that was still in
   * flight settles *after* the database is closed, and every write it then makes throws `database is not open` —
   * one of which escaped as an unhandled rejection and took the shutdown down with it (`dsh: fatal load failure`).
   * What such a write would have recorded is bookkeeping about a process that no longer exists; recovery decides
   * what became of that work on the next boot.
   */
  get closed(): boolean { return this.isClosed }
  private isClosed = false

  close(): void { this.isClosed = true; this.db.close() }

  /** Reentrant: nested calls become savepoints, so store helpers that transact can be composed by callers. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`
      this.db.exec(`SAVEPOINT ${sp}`); this.txDepth++
      try { const r = fn(); this.db.exec(`RELEASE ${sp}`); return r } catch (e) { this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); throw e } finally { this.txDepth-- }
    }
    this.db.exec('BEGIN IMMEDIATE'); this.txDepth = 1
    try { const r = fn(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e } finally { this.txDepth = 0 }
  }
  get inTransaction(): boolean { return this.txDepth > 0 }

  // -- kv ----------------------------------------------------------------------
  kvGet<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
    return row ? JSON.parse(row.value) as T : undefined
  }
  kvSet(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  }

  // -- process definitions (versioned) -----------------------------------------
  readonly processes = {
    /** Stores a version and makes it current, unless `current: false` keeps it as an older row beside the current one. */
    put: (proc: Process, sourcePath?: string, yaml?: string, opts: { current?: boolean } = {}): ProcessRecord => this.transaction(() => {
      const current = opts.current ?? true
      if (current) for (const prev of this.processRecords.list({ process_id: proc.id, current: 1 })) this.processRecords.put({ ...prev, current: false })
      const rec: ProcessRecord = { id: `${proc.id}@${proc.version}`, process_id: proc.id, version: proc.version, current, yaml: yaml ?? serializeProcessYaml(proc), definition: proc, loaded_at: Date.now(), ...(sourcePath ? { source_path: sourcePath } : {}) }
      return this.processRecords.put(rec)
    }),
    get: (processId: string, version?: string): Process | undefined => {
      const rec = version ? this.processRecords.get(`${processId}@${version}`) : this.processRecords.list({ process_id: processId, current: 1 })[0]
      return rec ? parseProcess(rec.definition) : undefined
    },
    require: (processId: string, version?: string): Process => {
      const p = this.processes.get(processId, version)
      if (!p) throw new Error(`Process ${processId}${version ? `@${version}` : ''} not found. Known: ${this.processes.list().map(p => p.id).join(', ') || '(none)'}`)
      return p
    },
    list: (): Process[] => this.processRecords.list({ current: 1 }).map(r => parseProcess(r.definition)),
    versions: (processId: string): ProcessRecord[] => this.processRecords.list({ process_id: processId }),
  }

  // -- decisions (hash-chained) -------------------------------------------------
  readonly decisions = {
    append: (input: Omit<DecisionRecord, 'id' | 'prev_hash' | 'hash' | 'created_at'>): DecisionRecord => this.transaction(() => {
      // Heads are read inside the transaction, never cached: a rolled-back append must not leave a dangling prev_hash.
      const base = { ...input, id: newId('dec'), created_at: Date.now(), prev_hash: this.decisionHeadNow() }
      const rec: DecisionRecord = { ...base, hash: computeDecisionHash(base) }
      this.decisionRepo.put(rec)
      return rec
    }),
    byProposal: (proposalId: string): DecisionRecord[] => this.decisionRepo.list({ proposal_id: proposalId }, { orderBy: 'created_at ASC' }),
    list: (where: { run_id?: string } = {}, limit = 500): DecisionRecord[] => this.decisionRepo.list(where, { orderBy: 'created_at ASC', limit }),
    verify: (): { ok: boolean; count: number; error?: string; head: string } => {
      let prev = ''
      let count = 0
      for (const r of this.decisionRepo.list({}, { orderBy: 'rowid ASC' })) {
        if (r.prev_hash !== prev) return { ok: false, count, error: `link broken at ${r.id}`, head: prev }
        const { hash, ...rest } = r
        if (computeDecisionHash(rest) !== hash) return { ok: false, count, error: `hash mismatch at ${r.id}`, head: prev }
        prev = hash
        count++
      }
      return { ok: true, count, head: prev }
    },
  }

  private auditHeadNow(): string { return (this.db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get() as { hash: string } | undefined)?.hash ?? '' }
  private decisionHeadNow(): string { const d = this.db.prepare('SELECT data FROM decisions ORDER BY rowid DESC LIMIT 1').get() as { data: string } | undefined; return d ? (JSON.parse(d.data) as DecisionRecord).hash : '' }

  // -- audit chain ---------------------------------------------------------------
  readonly audit = {
    /** Seq + insert run in one transaction (joining the caller's, if any), so a state change and its event commit together. */
    append: (input: AuditEventInput): AuditEvent => this.transaction(() => {
      const seqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM audit').get() as { seq: number }
      const base = { ...input, seq: seqRow.seq, ts: Date.now(), prev_hash: this.auditHeadNow() }
      const hash = computeAuditHash(base)
      this.db.prepare('INSERT INTO audit (seq, ts, type, actor, ref_kind, ref_id, session_id, payload, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(base.seq, base.ts, base.type, base.actor, base.ref_kind ?? null, base.ref_id ?? null, base.session_id ?? null, canonicalJson(base.payload), base.prev_hash, hash)
      return { ...base, hash }
    }),
    /** `desc: true` takes the NEWEST `limit` events (still returned oldest-first) — a console showing the last 400 of
     * 40 000 events would otherwise read the first 400 and never see today. */
    list: (opts: { since_seq?: number; before_seq?: number; type?: string; ref_id?: string; limit?: number; desc?: boolean } = {}): AuditEvent[] => {
      const clauses: string[] = []
      const params: (string | number)[] = []
      if (opts.since_seq !== undefined) { clauses.push('seq > ?'); params.push(opts.since_seq) }
      // The page before the one on screen: `before_seq` is the oldest seq shown, `desc` and `limit` take the next page down.
      if (opts.before_seq !== undefined) { clauses.push('seq < ?'); params.push(opts.before_seq) }
      if (opts.type) { clauses.push('type LIKE ?'); params.push(opts.type.replace(/\*/g, '%')) }
      if (opts.ref_id) { clauses.push('ref_id = ?'); params.push(opts.ref_id) }
      const limit = Math.max(0, Math.floor(Number.isFinite(opts.limit ?? 1000) ? (opts.limit ?? 1000) : 1000))
      const sql = `SELECT * FROM audit${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY seq ${opts.desc ? 'DESC' : 'ASC'} LIMIT ${limit}`
      const rows = (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToAudit)
      return opts.desc ? rows.reverse() : rows
    },
    verify: () => verifyAuditChain((this.db.prepare('SELECT * FROM audit ORDER BY seq ASC').all() as Record<string, unknown>[]).map(rowToAudit)),
    head: () => this.auditHeadNow(),
    count: () => (this.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n,
  }

  // -- catalogue (what the company owns: repos, publications, documents, datasets, notes) ------------
  readonly catalogue = {
    /** Insert or update by path. A changed hash drops the annotation; an unchanged one keeps summary, tags and embedding. */
    upsert: (entry: Omit<CatalogueEntry, 'id' | 'indexed_at'> & { id?: string; indexed_at?: number }): { entry: CatalogueEntry; changed: boolean; created: boolean } => {
      const prev = this.catalogue.byPath(entry.path)
      const changed = !prev || prev.hash !== entry.hash
      const merged = CatalogueEntry.parse({
        ...(prev ?? {}), ...entry, id: prev?.id ?? entry.id ?? newId('cat'), indexed_at: entry.indexed_at ?? Date.now(),
        ...(prev && !changed ? { summary: entry.summary || prev.summary, tags: entry.tags?.length ? entry.tags : prev.tags, related_projects: entry.related_projects?.length ? entry.related_projects : prev.related_projects, annotated_at: prev.annotated_at, annotated_by: prev.annotated_by }
          : { annotated_at: undefined, annotated_by: undefined }),
      })
      this.catalogue.write(merged, prev && !changed ? undefined : null)
      return { entry: merged, changed, created: !prev }
    },
    /** Annotation by the librarian: summary, tags, related projects, optional title fix, plus the embedding of the text. */
    annotate: (id: string, patch: { title?: string; summary: string; tags: string[]; related_projects?: string[]; by: string }, embedding?: Float32Array): CatalogueEntry => {
      const prev = this.catalogue.get(id)
      if (!prev) throw new Error(`catalogue entry ${id} not found`)
      const next = CatalogueEntry.parse({ ...prev, ...(patch.title ? { title: patch.title } : {}), summary: patch.summary, tags: patch.tags, related_projects: patch.related_projects ?? prev.related_projects, annotated_at: Date.now(), annotated_by: patch.by })
      this.catalogue.write(next, embedding)
      return next
    },
    write: (e: CatalogueEntry, embedding: Float32Array | null | undefined): void => {
      // undefined = keep the stored embedding; null = clear it.
      this.transaction(() => {
        const emb = embedding === undefined ? (this.db.prepare('SELECT embedding, dim FROM catalogue WHERE id = ?').get(e.id) as { embedding: Uint8Array | null; dim: number | null } | undefined) : undefined
        const blob = embedding ? new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength) : embedding === undefined ? emb?.embedding ?? null : null
        const dim = embedding ? embedding.length : embedding === undefined ? emb?.dim ?? null : null
        this.db.prepare('INSERT INTO catalogue (id, path, kind, project_id, root, hash, indexed_at, annotated_at, data, embedding, dim) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path, kind=excluded.kind, project_id=excluded.project_id, root=excluded.root, hash=excluded.hash, indexed_at=excluded.indexed_at, annotated_at=excluded.annotated_at, data=excluded.data, embedding=excluded.embedding, dim=excluded.dim')
          .run(e.id, e.path, e.kind, e.project_id ?? null, e.root ?? null, e.hash, e.indexed_at, e.annotated_at ?? null, JSON.stringify(e), blob, dim)
        this.db.prepare('DELETE FROM catalogue_fts WHERE id = ?').run(e.id)
        this.db.prepare('INSERT INTO catalogue_fts (id, path, title, summary, tags, excerpt) VALUES (?,?,?,?,?,?)').run(e.id, e.path, e.title, e.summary, e.tags.join(' '), e.excerpt.slice(0, 4000))
      })
    },
    get: (id: string): CatalogueEntry | undefined => { const r = this.db.prepare('SELECT data FROM catalogue WHERE id = ?').get(id) as { data: string } | undefined; return r ? CatalogueEntry.parse(JSON.parse(r.data)) : undefined },
    byPath: (path: string): CatalogueEntry | undefined => { const r = this.db.prepare('SELECT data FROM catalogue WHERE path = ?').get(path) as { data: string } | undefined; return r ? CatalogueEntry.parse(JSON.parse(r.data)) : undefined },
    remove: (id: string): boolean => this.transaction(() => { this.db.prepare('DELETE FROM catalogue_fts WHERE id = ?').run(id); return this.db.prepare('DELETE FROM catalogue WHERE id = ?').run(id).changes > 0 }),
    /** Entries under a root that a fresh scan did not touch (indexed before `scanStartedAt`): gone from disk. */
    stale: (root: string, scanStartedAt: number): CatalogueEntry[] => (this.db.prepare('SELECT data FROM catalogue WHERE root = ? AND indexed_at < ?').all(root, scanStartedAt) as { data: string }[]).map(r => CatalogueEntry.parse(JSON.parse(r.data))),
    list: (filter: { kind?: CatalogueKind; project_id?: string; root?: string; annotated?: boolean; path_prefix?: string } = {}, limit = 200, offset = 0): CatalogueEntry[] => {
      const { sql, params } = catalogueWhere(filter)
      return (this.db.prepare(`SELECT data FROM catalogue ${sql} ORDER BY kind, path LIMIT ${Math.max(0, Math.floor(limit))} OFFSET ${Math.max(0, Math.floor(offset))}`).all(...params) as { data: string }[]).map(r => CatalogueEntry.parse(JSON.parse(r.data)))
    },
    count: (filter: { kind?: CatalogueKind; project_id?: string; root?: string; annotated?: boolean; path_prefix?: string } = {}): number => { const { sql, params } = catalogueWhere(filter); return (this.db.prepare(`SELECT COUNT(*) AS n FROM catalogue ${sql}`).get(...params) as { n: number }).n },
    stats: (): { total: number; annotated: number; by_kind: Record<string, number>; by_root: Record<string, number> } => {
      const total = this.catalogue.count()
      const annotated = this.catalogue.count({ annotated: true })
      const by_kind = Object.fromEntries((this.db.prepare('SELECT kind, COUNT(*) AS n FROM catalogue GROUP BY kind').all() as { kind: string; n: number }[]).map(r => [r.kind, r.n]))
      const by_root = Object.fromEntries((this.db.prepare("SELECT COALESCE(root, '') AS root, COUNT(*) AS n FROM catalogue GROUP BY root").all() as { root: string; n: number }[]).map(r => [r.root, r.n]))
      return { total, annotated, by_kind, by_root }
    },
    /** Full-text first (FTS5 over path, title, summary, tags, excerpt), then cosine over annotated entries to fill up to topK. */
    search: (query: string, embedding: Float32Array | undefined, filter: { kind?: CatalogueKind; project_id?: string } = {}, topK = 10): { entry: CatalogueEntry; score: number; via: 'text' | 'vector' }[] => {
      const out: { entry: CatalogueEntry; score: number; via: 'text' | 'vector' }[] = []
      const seen = new Set<string>()
      const q = ftsQuery(query)
      if (q) {
        try {
          const rows = this.db.prepare(`SELECT c.data AS data, bm25(catalogue_fts, 0, 2.0, 5.0, 4.0, 3.0, 1.0) AS rank FROM catalogue_fts JOIN catalogue c ON c.id = catalogue_fts.id WHERE catalogue_fts MATCH ? ${filter.kind ? 'AND c.kind = ?' : ''} ${filter.project_id ? 'AND c.project_id = ?' : ''} ORDER BY rank LIMIT ?`)
            .all(q, ...(filter.kind ? [filter.kind] : []), ...(filter.project_id ? [filter.project_id] : []), topK) as { data: string; rank: number }[]
          for (const r of rows) { const entry = CatalogueEntry.parse(JSON.parse(r.data)); seen.add(entry.id); out.push({ entry, score: -r.rank, via: 'text' }) }
        } catch { /* a query FTS5 cannot parse falls through to the vector search */ }
      }
      if (embedding && out.length < topK) {
        const { sql, params } = catalogueWhere(filter)
        const rows = this.db.prepare(`SELECT id, embedding, dim FROM catalogue ${sql}${sql ? ' AND' : ' WHERE'} embedding IS NOT NULL`).all(...params) as { id: string; embedding: Uint8Array; dim: number }[]
        const scored = rows.filter(r => r.dim === embedding.length && !seen.has(r.id)).map(r => ({ id: r.id, score: cosine(embedding, new Float32Array(r.embedding.buffer, r.embedding.byteOffset, r.dim)) })).sort((a, b) => b.score - a.score)
        for (const s of scored.slice(0, topK - out.length)) { const entry = this.catalogue.get(s.id); if (entry) out.push({ entry, score: s.score, via: 'vector' }) }
      }
      return out
    },
  }

  // -- knowledge (vectors) -------------------------------------------------------
  readonly knowledge = {
    put: (item: KnowledgeItem, embedding: Float32Array): KnowledgeItem => {
      const parsed = KnowledgeItem.parse(item)
      this.db.prepare('INSERT INTO knowledge (id, scope, owner, project_id, process_id, kind, created_at, data, embedding, dim) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, embedding=excluded.embedding, dim=excluded.dim, scope=excluded.scope, owner=excluded.owner, project_id=excluded.project_id, process_id=excluded.process_id, kind=excluded.kind')
        .run(parsed.id, parsed.scope, parsed.owner ?? null, parsed.project_id ?? null, parsed.process_id ?? null, parsed.kind, parsed.created_at, JSON.stringify(parsed), new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength), embedding.length)
      return parsed
    },
    get: (id: string): KnowledgeItem | undefined => {
      const row = this.db.prepare('SELECT data FROM knowledge WHERE id = ?').get(id) as { data: string } | undefined
      return row ? KnowledgeItem.parse(JSON.parse(row.data)) : undefined
    },
    /** Update the record without touching its embedding (status, significance, review marks). */
    save: (item: KnowledgeItem): KnowledgeItem => {
      const parsed = KnowledgeItem.parse({ ...item, updated_at: Date.now() })
      this.db.prepare('UPDATE knowledge SET data = ?, scope = ?, owner = ?, project_id = ?, process_id = ?, kind = ? WHERE id = ?').run(JSON.stringify(parsed), parsed.scope, parsed.owner ?? null, parsed.project_id ?? null, parsed.process_id ?? null, parsed.kind, parsed.id)
      return parsed
    },
    delete: (id: string): boolean => this.db.prepare('DELETE FROM knowledge WHERE id = ?').run(id).changes > 0,
    /** Remove a project's memories: its project scope and the instance memories of the given persona ids. */
    deleteForProject: (projectId: string, owners: string[]): number => {
      let n = Number(this.db.prepare("DELETE FROM knowledge WHERE project_id = ? AND scope <> 'global'").run(projectId).changes)
      if (owners.length) n += Number(this.db.prepare(`DELETE FROM knowledge WHERE scope = 'instance' AND owner IN (${owners.map(() => '?').join(',')})`).run(...owners).changes)
      return n
    },
    count: (): number => (this.db.prepare('SELECT COUNT(*) AS n FROM knowledge').get() as { n: number }).n,
    /** Per persona: active instance memories, and how many were last reviewed (or created) before `staleBefore`. One query instead of a list per persona. */
    ownerStats: (staleBefore: number): { owner: string; total: number; stale: number }[] =>
      this.db.prepare(`SELECT owner, COUNT(*) AS total, SUM(CASE WHEN COALESCE(json_extract(data, '$.last_reviewed_at'), created_at) < ? THEN 1 ELSE 0 END) AS stale FROM knowledge WHERE scope = 'instance' AND owner IS NOT NULL AND COALESCE(json_extract(data, '$.status'), 'active') = 'active' GROUP BY owner`).all(staleBefore) as { owner: string; total: number; stale: number }[],
    /** Newest first, or most significant first (newest breaking ties) when `order` is `'significance'`. */
    list: (filter: KnowledgeFilter = {}, limit = 200, order: 'recent' | 'significance' = 'recent'): KnowledgeItem[] => {
      const { sql, params } = knowledgeWhere(filter)
      const by = order === 'significance' ? "COALESCE(json_extract(data, '$.significance'), 0) DESC, created_at DESC" : 'created_at DESC'
      return (this.db.prepare(`SELECT data FROM knowledge ${sql} ORDER BY ${by} LIMIT ${Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 200))}`).all(...params) as { data: string }[]).map(r => KnowledgeItem.parse(JSON.parse(r.data)))
    },
    /** Cosine search over the filtered subset. Scopes are OR-ed: e.g. instance memory of X + project P + shared pool of role R. */
    search: (query: Float32Array, filter: KnowledgeFilter = {}, topK = 8): KnowledgeHit[] => {
      const { sql, params } = knowledgeWhere(filter)
      // Score every candidate from its embedding; parse only the top-K documents.
      const rows = this.db.prepare(`SELECT id, embedding, dim FROM knowledge ${sql}`).all(...params) as { id: string; embedding: Uint8Array | null; dim: number }[]
      const scored: { id: string; score: number }[] = []
      for (const r of rows) {
        if (!r.embedding || r.dim !== query.length) continue
        const buf = r.embedding
        scored.push({ id: r.id, score: cosine(query, new Float32Array(buf.buffer, buf.byteOffset, r.dim)) })
      }
      scored.sort((a, b) => b.score - a.score)
      const out: KnowledgeHit[] = []
      for (const s of scored.slice(0, topK)) { const item = this.knowledge.get(s.id); if (item) out.push({ item, score: s.score }) }
      return out
    },
  }

  // -- budget ledger -------------------------------------------------------------
  readonly ledger = {
    add: (entry: Omit<LedgerEntry, 'id' | 'ts'> & { id?: string; ts?: number }): LedgerEntry => {
      const parsed = LedgerEntry.parse({ ...entry, id: entry.id ?? newId('led'), ts: entry.ts ?? Date.now() })
      this.db.prepare('INSERT INTO ledger (id, ts, kind, run_id, stage_run_id, step_run_id, meeting_id, proposal_id, project_id, agent_session_id, provider, model, cost_usd, data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(parsed.id, parsed.ts, parsed.kind, parsed.run_id ?? null, parsed.stage_run_id ?? null, parsed.step_run_id ?? null, parsed.meeting_id ?? null, parsed.proposal_id ?? null, parsed.project_id ?? null, parsed.agent_session_id ?? null, parsed.provider, parsed.model, parsed.cost_usd, JSON.stringify(parsed))
      return parsed
    },
    /** `since` (ms) restricts to entries booked at or after that time — e.g. the current calendar month of a Leitprojekt. */
    sum: (where: Partial<Pick<LedgerEntry, 'run_id' | 'stage_run_id' | 'step_run_id' | 'meeting_id' | 'proposal_id' | 'agent_session_id' | 'project_id'>> & { since?: number } = {}): LedgerSum => {
      const clauses: string[] = []
      const params: (string | number)[] = []
      const { since, ...eq } = where
      for (const [k, v] of Object.entries(eq)) if (v !== undefined) { clauses.push(`${k} = ?`); params.push(v) }
      if (since !== undefined) { clauses.push('ts >= ?'); params.push(since) }
      const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN kind = 'actual' THEN cost_usd ELSE 0 END), 0) AS cost_usd, COUNT(*) AS entries, COALESCE(SUM(CASE WHEN kind = 'actual' THEN json_extract(data, '$.input_tokens') ELSE 0 END), 0) AS input_tokens, COALESCE(SUM(CASE WHEN kind = 'actual' THEN json_extract(data, '$.output_tokens') ELSE 0 END), 0) AS output_tokens, COALESCE(SUM(CASE WHEN kind = 'actual' THEN json_extract(data, '$.cache_read_tokens') ELSE 0 END), 0) AS cache_read_tokens, COALESCE(SUM(CASE WHEN kind = 'actual' THEN json_extract(data, '$.cache_write_tokens') ELSE 0 END), 0) AS cache_write_tokens FROM ledger${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`).get(...params) as Omit<LedgerSum, 'usage_tokens'>
      // `Usage` is all four numbers, and a `Usage cap` is measured against all four: a cache read still occupies the
      // hardware that has to prefill it, which is the thing the cap rations on a Free Endpoint.
      return { ...row, usage_tokens: row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_write_tokens }
    },
    /**
     * `Usage` per stage run of one run, in one read. A run page asked `sum` once per stage run — 42 scans of the
     * ledger with a `json_extract` per row each, twice, on the box: 840 ms of a 940 ms page.
     */
    usageByStageRun: (runId: string): Record<string, number> => {
      const rows = this.db.prepare("SELECT stage_run_id, COALESCE(SUM(json_extract(data, '$.input_tokens')), 0) + COALESCE(SUM(json_extract(data, '$.output_tokens')), 0) + COALESCE(SUM(json_extract(data, '$.cache_read_tokens')), 0) + COALESCE(SUM(json_extract(data, '$.cache_write_tokens')), 0) AS t FROM ledger WHERE kind = 'actual' AND run_id = ? AND stage_run_id IS NOT NULL GROUP BY stage_run_id").all(runId) as { stage_run_id: string; t: number }[]
      return Object.fromEntries(rows.map(r => [r.stage_run_id, r.t]))
    },
    /**
     * Input plus output tokens booked to one Endpoint at or after `since`. This is what an `Allowance`'s Window
     * total is measured against, so it is deliberately read from the ledger rather than counted in memory: the
     * number then survives a restart, as the tokens it counts do.
     */
    tokensByProvider: (provider: string, since: number): number => (this.db.prepare(
      "SELECT COALESCE(SUM(json_extract(data, '$.input_tokens')), 0) + COALESCE(SUM(json_extract(data, '$.output_tokens')), 0) AS t FROM ledger WHERE kind = 'actual' AND provider = ? AND ts >= ?",
    ).get(provider, since) as { t: number }).t,
    total: (): number => (this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM ledger WHERE kind = 'actual'").get() as { c: number }).c,
    sumActor: (actor: string): number => (this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM ledger WHERE kind = 'actual' AND json_extract(data, '$.actor') = ?").get(actor) as { c: number }).c,
    /** Spend per project (actual entries), for the projects overview; `null` project = unbooked. */
    byProject: (since?: number): { project_id: string | null; cost_usd: number; entries: number }[] =>
      this.db.prepare(`SELECT project_id, COALESCE(SUM(cost_usd), 0) AS cost_usd, COUNT(*) AS entries FROM ledger WHERE kind = 'actual'${since !== undefined ? ' AND ts >= ?' : ''} GROUP BY project_id`).all(...(since !== undefined ? [since] : [])) as { project_id: string | null; cost_usd: number; entries: number }[],
    /**
     * Usage over time, bucketed and grouped: the read model behind the Usage pane. Only `actual` entries count —
     * `reserve`/`release` are budget holds, not consumption, and carry no provider-reported tokens.
     *
     * Buckets are calendar-aligned in the caller's timezone (`offset_minutes`, as `Date.getTimezoneOffset()` reports
     * it, inverted): a day bucket starts at the reader's midnight, a week bucket on the reader's Monday. Every bucket
     * in the range is present, including the empty ones, so a chart can draw gaps as gaps.
     */
    series: (q: LedgerSeriesQuery): LedgerSeries => {
      const bounds = this.db.prepare("SELECT MIN(ts) AS lo, MAX(ts) AS hi FROM ledger WHERE kind = 'actual'").get() as { lo: number | null; hi: number | null }
      const to = q.until ?? Date.now() + 1
      const from = q.since ?? bounds.lo ?? to - DAY
      const bucket = q.bucket && q.bucket !== 'auto' ? q.bucket : autoBucket(to - from)
      const width = BUCKET_MS[bucket]
      // Shift so that integer division lands on a local calendar boundary: the reader's offset, plus the three days
      // that separate the epoch (a Thursday) from the Monday a week bucket should start on.
      const shift = (q.offset_minutes ?? 0) * 60_000 + (bucket === 'week' ? 3 * DAY : 0)
      const align = (ts: number) => Math.floor((ts + shift) / width) * width - shift

      const key = q.group_by === 'project' ? 'project_id' : q.group_by === 'endpoint' ? 'provider' : 'model'
      const clauses = ["kind = 'actual'", 'ts >= ?', 'ts < ?']
      const params: (string | number)[] = [from, to]
      if (q.project_id === null) clauses.push('project_id IS NULL')
      else if (q.project_id !== undefined) { clauses.push('project_id = ?'); params.push(q.project_id) }
      if (q.provider !== undefined) { clauses.push('provider = ?'); params.push(q.provider) }
      if (q.model !== undefined) { clauses.push('model = ?'); params.push(q.model) }

      const rows = this.db.prepare(`SELECT ${key} AS k, (CAST((ts + ?) / ? AS INTEGER) * ?) - ? AS bucket,
        COALESCE(SUM(json_extract(data, '$.input_tokens')), 0) AS input_tokens,
        COALESCE(SUM(json_extract(data, '$.output_tokens')), 0) AS output_tokens,
        COALESCE(SUM(json_extract(data, '$.cache_read_tokens')), 0) AS cache_read_tokens,
        COALESCE(SUM(json_extract(data, '$.cache_write_tokens')), 0) AS cache_write_tokens,
        COALESCE(SUM(cost_usd), 0) AS cost_usd, COUNT(*) AS entries
        FROM ledger WHERE ${clauses.join(' AND ')} GROUP BY k, bucket`)
        .all(shift, width, width, shift, ...params) as unknown as ({ k: string | null; bucket: number } & LedgerTotals)[]

      const buckets: number[] = []
      const last = align(Math.max(from, to - 1))
      for (let b = align(from); b <= last; b += width) buckets.push(b)
      const at = new Map(buckets.map((b, i) => [b, i]))

      const byKey = new Map<string | null, LedgerSeriesEntry>()
      const total = zeroTotals()
      for (const r of rows) {
        let s = byKey.get(r.k)
        if (!s) { s = { key: r.k, totals: zeroTotals(), points: buckets.map(() => zeroTotals()) }; byKey.set(r.k, s) }
        const i = at.get(r.bucket)
        if (i !== undefined) addTotals(s.points[i]!, r)
        addTotals(s.totals, r)
        addTotals(total, r)
      }
      const series = [...byKey.values()].sort((a, b) => (b.totals.input_tokens + b.totals.output_tokens) - (a.totals.input_tokens + a.totals.output_tokens))
      return { bucket, bucket_ms: width, from: buckets[0] ?? from, to, group_by: q.group_by, buckets, series, total }
    },
    /**
     * One row per agent session, newest first, aggregated in SQL: the sums over all its `actual` entries and the
     * newest entry itself (SQLite hands the bare `data` column from the row that holds MAX(ts)). Reading the
     * entries and folding them in JS capped the index at the oldest 20 000 rows once the ledger outgrew that, so
     * the audit pane's "LLM calls" showed nothing from the last days.
     */
    sessions: (where: Partial<Pick<LedgerEntry, 'run_id' | 'meeting_id' | 'project_id' | 'actor' | 'agent_session_id'>> = {}, limit = 200): LedgerSessionAggregate[] => {
      const clauses = ["kind = 'actual'", 'agent_session_id IS NOT NULL']
      const params: string[] = []
      for (const [k, v] of Object.entries(where)) if (v !== undefined) { clauses.push(k === 'actor' ? "json_extract(data, '$.actor') = ?" : `${k} = ?`); params.push(v) }
      // The newest entry is selected by its own subquery rather than as a bare column beside the aggregates.
      // SQLite only promises a bare column comes from the min/max row when there is exactly one such aggregate,
      // and this group has two — which made the row it came from a function of the order the aggregates are
      // written in, so a harmless reordering would have handed every session its *oldest* entry instead.
      return (this.db.prepare(`SELECT agent_session_id AS session_id, MIN(ts) AS first_at, MAX(ts) AS last_at, COUNT(*) AS requests,
        COALESCE(SUM(json_extract(data, '$.input_tokens')), 0) AS input_tokens, COALESCE(SUM(json_extract(data, '$.output_tokens')), 0) AS output_tokens,
        COALESCE(SUM(cost_usd), 0) AS cost_usd,
        (SELECT n.data FROM ledger n WHERE n.agent_session_id = ledger.agent_session_id AND n.kind = 'actual' ORDER BY n.ts DESC, n.id DESC LIMIT 1) AS data
        FROM ledger WHERE ${clauses.join(' AND ')} GROUP BY agent_session_id ORDER BY last_at DESC LIMIT ${Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 200))}`)
        .all(...params) as { session_id: string; first_at: number; last_at: number; requests: number; input_tokens: number; output_tokens: number; cost_usd: number; data: string }[])
        .map(({ data, ...r }) => ({ ...r, last: LedgerEntry.parse(JSON.parse(data)) }))
    },
    list: (where: Partial<Pick<LedgerEntry, 'run_id' | 'stage_run_id' | 'step_run_id' | 'meeting_id' | 'proposal_id' | 'agent_session_id' | 'project_id'>> = {}, limit = 1000): LedgerEntry[] => {
      const clauses: string[] = []
      const params: string[] = []
      for (const [k, v] of Object.entries(where)) if (v !== undefined) { clauses.push(`${k} = ?`); params.push(v) }
      return (this.db.prepare(`SELECT data FROM ledger${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY ts ASC LIMIT ${Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 1000))}`).all(...params) as { data: string }[]).map(r => LedgerEntry.parse(JSON.parse(r.data)))
    },
  }
}

export interface KnowledgeFilter {
  scopes?: { scope: KnowledgeItem['scope']; owner?: string }[]
  project_id?: string
  process_id?: string
  kind?: string
  /** Default: active only. */
  status?: 'active' | 'retired' | 'any'
  created_by?: string
}
export interface KnowledgeHit { item: KnowledgeItem; score: number }

function knowledgeWhere(filter: KnowledgeFilter): { sql: string; params: string[] } {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.scopes && filter.scopes.length) {
    const parts = filter.scopes.map(s => { if (s.owner) { params.push(s.scope, s.owner); return '(scope = ? AND owner = ?)' } params.push(s.scope); return 'scope = ?' })
    clauses.push(`(${parts.join(' OR ')})`)
  }
  if (filter.project_id) { clauses.push('project_id = ?'); params.push(filter.project_id) }
  if (filter.process_id) { clauses.push('process_id = ?'); params.push(filter.process_id) }
  if (filter.kind) { clauses.push('kind = ?'); params.push(filter.kind) }
  if (filter.created_by) { clauses.push("json_extract(data, '$.created_by') = ?"); params.push(filter.created_by) }
  const status = filter.status ?? 'active'
  if (status !== 'any') { clauses.push("COALESCE(json_extract(data, '$.status'), 'active') = ?"); params.push(status) }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

function rowToAudit(r: Record<string, unknown>): AuditEvent {
  return {
    seq: r.seq as number, ts: r.ts as number, type: r.type as string, actor: r.actor as string,
    ...(r.ref_kind ? { ref_kind: r.ref_kind as string } : {}), ...(r.ref_id ? { ref_id: r.ref_id as string } : {}), ...(r.session_id ? { session_id: r.session_id as string } : {}),
    payload: JSON.parse(r.payload as string) as Record<string, unknown>, prev_hash: r.prev_hash as string, hash: r.hash as string,
  }
}

function catalogueWhere(filter: { kind?: CatalogueKind; project_id?: string; root?: string; annotated?: boolean; path_prefix?: string }): { sql: string; params: string[] } {
  const clauses: string[] = []
  const params: string[] = []
  if (filter.kind) { clauses.push('kind = ?'); params.push(filter.kind) }
  if (filter.project_id) { clauses.push('project_id = ?'); params.push(filter.project_id) }
  if (filter.root) { clauses.push('root = ?'); params.push(filter.root) }
  if (filter.annotated === true) clauses.push('annotated_at IS NOT NULL')
  if (filter.annotated === false) clauses.push('annotated_at IS NULL')
  if (filter.path_prefix) { clauses.push("path LIKE ? ESCAPE '\\'"); params.push(filter.path_prefix.replace(/[\\%_]/g, m => `\\${m}`) + '%') }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

/** Free text to an FTS5 query: every word a prefix term, OR-ed so partial matches still rank; quotes and operators are stripped. */
function ftsQuery(text: string): string {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}_\-./]+/gu, ' ').split(/\s+/).map(w => w.replace(/^[-./]+|[-./]+$/g, '')).filter(w => w.length >= 2)
  return [...new Set(words)].slice(0, 12).map(w => `"${w.replace(/"/g, '')}"*`).join(' OR ')
}

/** A job's `ref` is an open record; index only the ids, as text or not at all. */
function refId(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}
