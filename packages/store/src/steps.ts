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
import type { TraceStore } from './traces.ts'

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
    // A jury vote is about an Attempt without being one, so it had no column to say which. `TraceStore`'s own
    // column sweep adds it on open; this step is here so the history names it rather than leaving it implicit.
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
  return steps
}
