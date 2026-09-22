/**
 * The company's schema history, as an ordered list. `migrations.ts` runs it; this file is what it runs.
 *
 * Read it as a record rather than as code: `0001` is the shape the store had when the history started, and every
 * step after it is a change someone made for a reason that is written next to it. Steps are append-only — editing
 * one that has already run changes nothing on a machine that ran it, and quietly disagrees with that machine.
 *
 * @module @companai/store/steps
 */
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './migrations.ts'
import { COLUMNS, type TraceStore } from './traces.ts'

/**
 * The tables the store writes by hand, as opposed to the ones a `JsonRepo` derives from its schema. Idempotent, and
 * deliberately identical to what every existing database already has: `0001` is a baseline, not a change.
 */
const BASELINE = `CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL,
  ref_kind TEXT, ref_id TEXT, session_id TEXT, payload TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_audit_ref ON audit(ref_id); CREATE INDEX IF NOT EXISTS idx_audit_type ON audit(type);
  CREATE TABLE IF NOT EXISTS knowledge (id TEXT PRIMARY KEY, scope TEXT, owner TEXT, project_id TEXT, process_id TEXT, kind TEXT, created_at REAL, data TEXT NOT NULL, embedding BLOB, dim INTEGER);
  CREATE INDEX IF NOT EXISTS idx_knowledge_scope ON knowledge(scope, owner); CREATE INDEX IF NOT EXISTS idx_knowledge_project ON knowledge(project_id);
  CREATE TABLE IF NOT EXISTS ledger (id TEXT PRIMARY KEY, ts REAL, kind TEXT, run_id TEXT, stage_run_id TEXT, step_run_id TEXT, meeting_id TEXT, proposal_id TEXT, agent_session_id TEXT, provider TEXT, model TEXT, cost_usd REAL, data TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_ledger_run ON ledger(run_id); CREATE INDEX IF NOT EXISTS idx_ledger_meeting ON ledger(meeting_id); CREATE INDEX IF NOT EXISTS idx_ledger_session ON ledger(agent_session_id);
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS catalogue (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, project_id TEXT, root TEXT, hash TEXT NOT NULL, indexed_at REAL NOT NULL, annotated_at REAL, data TEXT NOT NULL, embedding BLOB, dim INTEGER);
  CREATE INDEX IF NOT EXISTS idx_catalogue_kind ON catalogue(kind); CREATE INDEX IF NOT EXISTS idx_catalogue_project ON catalogue(project_id); CREATE INDEX IF NOT EXISTS idx_catalogue_root ON catalogue(root);
  CREATE VIRTUAL TABLE IF NOT EXISTS catalogue_fts USING fts5(id UNINDEXED, path, title, summary, tags, excerpt, tokenize = 'unicode61 remove_diacritics 2');`

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).some(c => c.name === column)
}

/**
 * The history, in order. Whether the company keeps Traces at all decides whether the Trace steps are in it.
 *
 * Nothing here reads shard bytes. Rebuilding pointer rows from frames is a repair rather than a migration: it scans
 * every shard, it would do so inside the write transaction a step runs in, and the loss it repairs has no known
 * cause, so it is something an Admin asks for (`traces.adopt`) rather than something that happens on every boot.
 */
export function migrationSteps(traces: TraceStore | undefined): Migration[] {
  const steps: Migration[] = [
    {
      id: '0001-baseline',
      up: db => db.exec(BASELINE),
    },
    {
      // Leitprojekt booking: spend belongs to a project, and the column that says which one came later.
      id: '0002-ledger-project-column',
      up: db => {
        if (!hasColumn(db, 'ledger', 'project_id')) db.exec('ALTER TABLE ledger ADD COLUMN project_id TEXT')
        db.exec('CREATE INDEX IF NOT EXISTS idx_ledger_project ON ledger(project_id)')
      },
    },
    {
      // Older rows are placed from their run or meeting. Rows with neither stay unbooked: the default-booking
      // Leitprojekt rule is about spend metered from then on, and applying it backwards invents an attribution.
      id: '0003-ledger-project-backfill',
      supersedesKv: 'ledger.project_backfill',
      up: db => db.exec(`UPDATE ledger SET project_id = (SELECT r.project_id FROM runs r WHERE r.id = ledger.run_id) WHERE project_id IS NULL AND run_id IS NOT NULL;
        UPDATE ledger SET project_id = (SELECT m.project_id FROM meetings m WHERE m.id = ledger.meeting_id) WHERE project_id IS NULL AND meeting_id IS NOT NULL;
        UPDATE ledger SET data = json_set(data, '$.project_id', project_id) WHERE project_id IS NOT NULL AND json_extract(data, '$.project_id') IS NULL;`),
    },
  ]
  if (!traces) return steps
  void traces
  steps.push({
    // Capture wrote the attribution's raw `project_id`, and a persona turn does not carry one — the booking rule
    // fills it in. So Traces written before that was fixed have no project, and an export selected by project comes
    // back empty for work that plainly belonged to one. Placed from the run, then the meeting, then the persona:
    // the order `Companai.bookingProject` uses, minus its default-booking last step, for the reason 0003 gives.
    id: '0004-traces-project-backfill',
    supersedesKv: 'traces.project_backfill',
    up: db => db.exec(`UPDATE traces SET project_id = (SELECT r.project_id FROM runs r WHERE r.id = traces.run_id) WHERE project_id IS NULL AND run_id IS NOT NULL;
      UPDATE traces SET project_id = (SELECT m.project_id FROM meetings m WHERE m.id = traces.meeting_id) WHERE project_id IS NULL AND meeting_id IS NOT NULL;
      UPDATE traces SET project_id = (SELECT p.project_id FROM personas p WHERE p.id = traces.actor AND p.project_id <> 'company') WHERE project_id IS NULL AND actor IS NOT NULL;`),
  })
  steps.push({
    // A jury vote is about an Attempt without being one, so it had no column to say which. Named here rather than
    // left to the sweep `TraceStore` used to run on open; 0007 is where the rest of that sweep went.
    id: '0005-traces-judges-column',
    up: db => {
      if (!hasColumn(db, 'traces', 'judges_stage_run_id')) db.exec('ALTER TABLE traces ADD COLUMN judges_stage_run_id TEXT')
      db.exec('CREATE INDEX IF NOT EXISTS idx_traces_judges_stage_run_id ON traces(judges_stage_run_id)')
    },
  })
  steps.push({
    // `Export` can leave out calls whose sampler nobody pinned, and a filter that has to decompress every frame to
    // decide is a filter that runs after the row limit. Rows written before this column stay null: unknown rather
    // than false, which is exactly what that filter excludes anyway.
    id: '0006-traces-sampler-pinned-column',
    up: db => {
      if (!hasColumn(db, 'traces', 'sampler_pinned')) db.exec('ALTER TABLE traces ADD COLUMN sampler_pinned INTEGER')
      db.exec('CREATE INDEX IF NOT EXISTS idx_traces_sampler_pinned ON traces(sampler_pinned)')
    },
  })
  steps.push({
    /*
     * What `TraceStore` used to do for itself on every open: a `PRAGMA table_info` sweep that added whichever of
     * these columns was missing, and then the indexes. It worked and it produced no incident — and it was a second
     * mechanism for the store's shape, next to this one, that could not be asked what it had done.
     *
     * Every column is guarded by its own `hasColumn`, which is what lets a database that ran the old sweep adopt
     * this step without redoing it. Adoption keys off the table's actual shape rather than off a `kv` marker,
     * because the sweep never wrote one: it was idempotent and recorded nothing, which is the complaint.
     *
     * A row written before `origin` existed was the company's own work, and before `schema_version` existed stood
     * in no turn anyone counted — so the defaults are the honest answer for those rows, not merely a filler.
     */
    id: '0007-traces-column-sweep',
    up: db => {
      const added: [string, string][] = [
        ['origin', "TEXT NOT NULL DEFAULT 'company'"], ['stage_id', 'TEXT'],
        ['system_hash', 'TEXT'], ['tools_hash', 'TEXT'], ['messages_hash', 'TEXT'],
        ['schema_version', 'INTEGER NOT NULL DEFAULT 0'], ['seq', 'INTEGER'],
      ]
      for (const [name, type] of added) if (!hasColumn(db, 'traces', name)) db.exec(`ALTER TABLE traces ADD COLUMN ${name} ${type}`)
      // The indexes came off the constructor with the columns: they cannot be created before the columns exist, and
      // after this step they never are.
      for (const c of COLUMNS) db.exec(`CREATE INDEX IF NOT EXISTS idx_traces_${c} ON traces(${c})`)
    },
  })
  steps.push({
    /*
     * Where a `messages` blob says which blob it grew from.
     *
     * A turn's conversation is the previous turn's plus one message, so storing each one whole made a session cost
     * O(N²) in message bytes — 59 MB across 335 blobs on the box, against 1.7 MB of shards. A blob may now hold
     * what its turn added and name its base; this column is what makes the base findable from the other end, which
     * is what a prune needs before it may delete anything.
     */
    id: '0008-trace-blobs-base-hash',
    up: db => {
      if (!hasColumn(db, 'trace_blobs', 'base_hash')) db.exec('ALTER TABLE trace_blobs ADD COLUMN base_hash TEXT')
      db.exec('CREATE INDEX IF NOT EXISTS idx_trace_blobs_base ON trace_blobs(base_hash)')
    },
  })
  steps.push({
    /*
     * Re-store the message blobs already written as what each turn added.
     *
     * The column above lets a blob name its base; this is the corpus that predates it. Every turn of every session
     * was stored whole, so the bytes are the sum of every prefix: 59 MB of messages across 335 blobs on the box,
     * where keeping only each session's final conversation would have been 1 MB.
     *
     * Ordered by session and by `seq`, which is the order the turns were made in and therefore the order in which
     * one grew out of the last. A blob is rewritten only when the rebuild hashes back to what it replaced, so a
     * session whose turns are not prefixes of each other is left exactly as it was — this frees disk, it never
     * decides what a Trace said.
     */
    id: '0009-trace-messages-as-deltas',
    up: db => { void db; traces.restoreMessagesAsDeltas() },
  })
  steps.push({
    /*
     * What a response reported it cost, on the row.
     *
     * `store.doctor` asks whether a Trace and the usage row for the same response join one to one (ADR 0013), and
     * it could only do that by counting traces against ledger rows per session. A response the endpoint reported
     * no usage for then looks exactly like a metering fault: the count is short, nothing is wrong, and the number
     * never returns to zero — which is a detector that cannot catch the next real fault. Usage lives in the
     * compressed frame, so the check needs it on the row.
     *
     * Rows written before this stay null and fall back to the old reading, because what they cost is in their
     * frames and decompressing the corpus to backfill would cost more than the question is worth.
     */
    id: '0010-traces-usage-tokens',
    up: db => {
      if (!hasColumn(db, 'traces', 'usage_tokens')) db.exec('ALTER TABLE traces ADD COLUMN usage_tokens INTEGER')
    },
  })
  return steps
}
