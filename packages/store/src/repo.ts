/** Generic JSON-document repository over node:sqlite with indexed columns for queries. */
import type { DatabaseSync } from 'node:sqlite'
import type { z } from 'zod'

export type SqlValue = string | number | null
export type IndexSpec<T> = Record<string, (row: T) => SqlValue | undefined>

export interface RepoDef<T extends { id: string }> {
  table: string
  schema: z.ZodType<T>
  indexes: IndexSpec<T>
}

export interface Where { [column: string]: SqlValue | SqlValue[] | undefined }

export class JsonRepo<T extends { id: string }> {
  private readonly cols: string[]
  private readonly def: RepoDef<T>
  readonly table: string
  /** Ids of rows `list` could not parse since startup (schema drift). They stay on disk; `get` still throws for them. */
  readonly unreadable = new Set<string>()

  constructor(private readonly db: DatabaseSync, def: RepoDef<T>) {
    // Every repo gets a `created_at` sort column (falls back to started_at / now) so listings can order by creation.
    const withCreated: RepoDef<T> = { ...def, indexes: { ...def.indexes, ...(def.indexes.created_at ? {} : { created_at: (row: T) => { const r = row as unknown as { created_at?: number; started_at?: number }; return r.created_at ?? r.started_at ?? Date.now() } }) } }
    this.def = withCreated
    this.table = def.table
    this.cols = Object.keys(withCreated.indexes)
    // Index columns are declared without a type: a TEXT column would coerce numbers to text and sort `10` before `9`
    // (turn seq, topology version). Existing tables from older builds are rebuilt in place, as are tables that lack a
    // column added later (CREATE TABLE IF NOT EXISTS never adds columns).
    db.exec(`CREATE TABLE IF NOT EXISTS ${def.table} (id TEXT PRIMARY KEY, ${this.colDefs()}data TEXT NOT NULL, updated_at REAL NOT NULL)`)
    this.migrate()
    for (const c of this.cols) db.exec(`CREATE INDEX IF NOT EXISTS idx_${def.table}_${c} ON ${def.table}(${c})`)
  }

  private colDefs(): string { return this.cols.map(c => `${c}`).join(', ') + (this.cols.length ? ', ' : '') }

  /** Rebuild the table when an index column is missing or was declared with TEXT affinity. Rows that no longer parse are copied verbatim. */
  private migrate(): void {
    const info = this.db.prepare(`PRAGMA table_info(${this.def.table})`).all() as { name: string; type: string }[]
    const byName = new Map(info.map(c => [c.name, c.type.toUpperCase()]))
    const stale = this.cols.some(c => !byName.has(c) || byName.get(c) !== '')
    if (!stale) return
    const rows = this.db.prepare(`SELECT id, data, updated_at FROM ${this.def.table}`).all() as { id: string; data: string; updated_at: number }[]
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`DROP TABLE ${this.def.table}`)
      this.db.exec(`CREATE TABLE ${this.def.table} (id TEXT PRIMARY KEY, ${this.colDefs()}data TEXT NOT NULL, updated_at REAL NOT NULL)`)
      const raw = this.db.prepare(`INSERT INTO ${this.def.table} (id, data, updated_at) VALUES (?, ?, ?)`)
      for (const r of rows) {
        const parsed = this.def.schema.safeParse(JSON.parse(r.data))
        if (parsed.success) this.write(parsed.data, r.updated_at)
        else raw.run(r.id, r.data, r.updated_at)
      }
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  private write(parsed: T, updatedAt: number): void {
    const values = this.cols.map(c => this.def.indexes[c]!(parsed) ?? null)
    const placeholders = ['?', ...this.cols.map(() => '?'), '?', '?'].join(', ')
    const updates = [...this.cols, 'data', 'updated_at'].map(c => `${c}=excluded.${c}`).join(', ')
    this.db.prepare(`INSERT INTO ${this.def.table} (id, ${[...this.cols, 'data', 'updated_at'].join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`)
      .run(parsed.id, ...values, JSON.stringify(parsed), updatedAt)
  }

  put(row: T): T {
    const parsed = this.def.schema.parse(row)
    this.write(parsed, Date.now())
    return parsed
  }

  get(id: string): T | undefined {
    const row = this.db.prepare(`SELECT data FROM ${this.def.table} WHERE id = ?`).get(id) as { data: string } | undefined
    return row ? this.def.schema.parse(JSON.parse(row.data)) : undefined
  }

  require(id: string): T {
    const row = this.get(id)
    if (!row) throw new NotFoundError(this.def.table, id)
    return row
  }

  has(id: string): boolean {
    return this.db.prepare(`SELECT 1 FROM ${this.def.table} WHERE id = ?`).get(id) !== undefined
  }

  delete(id: string): boolean {
    return this.db.prepare(`DELETE FROM ${this.def.table} WHERE id = ?`).run(id).changes > 0
  }

  /** Read-modify-write under the caller's transaction. */
  update(id: string, fn: (current: T) => T | void): T {
    const current = this.require(id)
    const next = fn(current) ?? current
    return this.put(next)
  }

  /** One row that no longer matches the schema must not take the whole listing down: it is skipped and remembered. */
  list(where: Where = {}, opts: { orderBy?: string; limit?: number; offset?: number } = {}): T[] {
    const { sql, params } = this.select('id, data', where, opts)
    const out: T[] = []
    for (const r of this.db.prepare(sql).all(...params) as { id: string; data: string }[]) {
      const parsed = this.def.schema.safeParse(JSON.parse(r.data))
      if (parsed.success) out.push(parsed.data)
      else this.unreadable.add(r.id)
    }
    return out
  }

  doctor(): { rows: number; unreadable: number } {
    let unreadable = 0
    for (const r of this.db.prepare(`SELECT id, data FROM ${this.def.table}`).all() as { id: string; data: string }[]) if (!this.def.schema.safeParse(JSON.parse(r.data)).success) { unreadable++; this.unreadable.add(r.id) }
    return { rows: this.count(), unreadable }
  }

  count(where: Where = {}): number {
    const { sql, params } = this.select('COUNT(*) AS n', where, {})
    return (this.db.prepare(sql).get(...params) as { n: number }).n
  }

  private select(projection: string, where: Where, opts: { orderBy?: string; limit?: number; offset?: number }): { sql: string; params: SqlValue[] } {
    const clauses: string[] = []
    const params: SqlValue[] = []
    for (const [col, val] of Object.entries(where)) {
      if (val === undefined) continue
      if (!this.cols.includes(col)) throw new Error(`${this.def.table}: column ${col} is not indexed`)
      if (Array.isArray(val)) {
        if (val.length === 0) { clauses.push('0'); continue }
        clauses.push(`${col} IN (${val.map(() => '?').join(',')})`)
        params.push(...val)
      } else if (val === null) clauses.push(`${col} IS NULL`)
      else { clauses.push(`${col} = ?`); params.push(val) }
    }
    const order = opts.orderBy ? this.orderClause(opts.orderBy) : 'created_at ASC, rowid ASC'
    const limit = opts.limit !== undefined && Number.isFinite(opts.limit) ? ` LIMIT ${Math.max(0, Math.floor(opts.limit))}` : ''
    const offset = opts.offset !== undefined && Number.isFinite(opts.offset) && opts.offset > 0 ? ` OFFSET ${Math.floor(opts.offset)}` : ''
    if (projection.startsWith('COUNT')) return { sql: `SELECT ${projection} FROM ${this.def.table}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`, params }
    return { sql: `SELECT ${projection} FROM ${this.def.table}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY ${order}${limit}${offset}`, params }
  }

  /** `orderBy` is interpolated into SQL: only indexed columns (plus id/rowid/updated_at) and ASC/DESC are accepted. */
  private orderClause(orderBy: string): string {
    const allowed = new Set([...this.cols, 'id', 'rowid', 'updated_at'])
    return orderBy.split(',').map(part => {
      const m = /^\s*([a-z_]+)(?:\s+(ASC|DESC))?\s*$/i.exec(part)
      if (!m || !allowed.has(m[1]!)) throw new Error(`${this.def.table}: cannot order by ${part.trim()}`)
      return `${m[1]}${m[2] ? ` ${m[2].toUpperCase()}` : ''}`
    }).join(', ')
  }
}

export class NotFoundError extends Error {
  constructor(readonly table: string, readonly id: string) {
    super(`${table} ${id} not found`)
    this.name = 'NotFoundError'
  }
}
