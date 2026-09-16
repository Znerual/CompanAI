/**
 * Ordered, forward-only schema steps, and the table that records which of them this database has seen.
 *
 * The store used to evolve by running its DDL on every open — `CREATE TABLE IF NOT EXISTS`, a sweep of
 * `ALTER TABLE ... ADD COLUMN` for anything missing, and a data backfill guarded by a hand-placed key in `kv`. That
 * worked, and it produced no incident, but it has no answer to the only question that matters when a machine holds
 * work: what shape is this database actually in? Three separate mechanisms each knew a piece of it, and none of them
 * could be asked.
 *
 * So the steps are numbered and written down. A step runs once, in order, inside a transaction, and its id is
 * recorded when it returns. There are no down steps: reversing a data backfill is guesswork, and the recovery path
 * for a bad migration is the restore that ADR 0026 exists to provide.
 *
 * Adopting a database that predates this is the reason for `supersedesKv`. The two backfills that already ran were
 * marked by a key in `kv`, so a step that names its old key is recorded as applied rather than run again — nobody's
 * ledger gets rewritten because the bookkeeping moved.
 *
 * @module @companai/store/migrations
 */
import type { DatabaseSync } from 'node:sqlite'

export interface Migration {
  /** `NNNN-what-it-does`. The number orders it and the words say why, since the number alone never does. */
  id: string
  /**
   * The key in `kv` that recorded this work back when migrations were ad hoc. When the key holds `true`, the step
   * is recorded as applied without running: the work is already done and doing it twice is not always harmless.
   */
  supersedesKv?: string
  up(db: DatabaseSync): void
}

/** A transaction runner, passed in because the store owns nesting and this module should not have an opinion on it. */
export type Transact = <T>(fn: () => T) => T

function ensureTable(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS applied_migrations (id TEXT PRIMARY KEY, at REAL NOT NULL)')
}

/** Every step this database has run, in the order it ran them. */
export function applied(db: DatabaseSync): string[] {
  ensureTable(db)
  return (db.prepare('SELECT id FROM applied_migrations ORDER BY id').all() as unknown as { id: string }[]).map(r => r.id)
}

/**
 * Whether the old guard key says this work is done. The value is read, not just the key's presence: the guards were
 * written as JSON booleans and a key holding `false` is a store that was told to do the work again.
 */
function kvSaysDone(db: DatabaseSync, key: string): boolean {
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as unknown as { value: string } | undefined
    return row !== undefined && JSON.parse(row.value) === true
  } catch {
    // A database young enough to have no `kv` table has nothing an old key could be recording.
    return false
  }
}

/**
 * Run whatever this database has not seen, in id order, and return the ids that ran.
 *
 * Two refusals, both about mistakes that are cheap to make and expensive to find. A list whose ids do not ascend is
 * rejected outright rather than silently reordered, because "it ran in a different order on the box" is the class of
 * bug that costs a weekend. And a failure stops the run: the step's transaction rolls back, its id is not recorded,
 * and nothing after it is attempted, so the database is left at the last state a step actually completed in.
 */
export function runMigrations(db: DatabaseSync, migrations: readonly Migration[], transact: Transact): string[] {
  const ids = migrations.map(m => m.id)
  const dupe = ids.find((id, i) => ids.indexOf(id) !== i)
  if (dupe) throw new Error(`two migrations share the id ${dupe}`)
  for (let i = 1; i < ids.length; i++) {
    if (ids[i]! <= ids[i - 1]!) throw new Error(`migrations are out of order: ${ids[i - 1]} then ${ids[i]}`)
  }
  ensureTable(db)
  const done = new Set(applied(db))
  const record = db.prepare('INSERT OR IGNORE INTO applied_migrations (id, at) VALUES (?, ?)')
  const ran: string[] = []
  for (const m of migrations) {
    if (done.has(m.id)) continue
    if (m.supersedesKv && kvSaysDone(db, m.supersedesKv)) { record.run(m.id, Date.now()); continue }
    transact(() => {
      m.up(db)
      record.run(m.id, Date.now())
    })
    ran.push(m.id)
  }
  return ran
}
