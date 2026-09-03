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

  constructor(private readonly db: DatabaseSync, def: RepoDef<T>) {
    // Every repo gets a `created_at` sort column (falls back to started_at / now) so listings can order by creation.
    const withCreated: RepoDef<T> = { ...def, indexes: { ...def.indexes, ...(def.indexes.created_at ? {} : { created_at: (row: T) => { const r = row as unknown as { created_at?: number; started_at?: number }; return r.created_at ?? r.started_at ?? Date.now() } }) } }
    this.def = withCreated
    this.cols = Object.keys(withCreated.indexes)
    const colDefs = this.cols.map(c => `${c} TEXT`).join(', ')
    db.exec(`CREATE TABLE IF NOT EXISTS ${def.table} (id TEXT PRIMARY KEY, ${colDefs}${colDefs ? ', ' : ''}data TEXT NOT NULL, updated_at REAL NOT NULL)`)
    for (const c of this.cols) db.exec(`CREATE INDEX IF NOT EXISTS idx_${def.table}_${c} ON ${def.table}(${c})`)
  }

  put(row: T): T {
    const parsed = this.def.schema.parse(row)
    const values = this.cols.map(c => this.def.indexes[c]!(parsed) ?? null)
    const placeholders = ['?', ...this.cols.map(() => '?'), '?', '?'].join(', ')
    const updates = [...this.cols, 'data', 'updated_at'].map(c => `${c}=excluded.${c}`).join(', ')
    this.db.prepare(`INSERT INTO ${this.def.table} (id, ${[...this.cols, 'data', 'updated_at'].join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`)
      .run(parsed.id, ...values, JSON.stringify(parsed), Date.now())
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

  list(where: Where = {}, opts: { orderBy?: string; limit?: number; offset?: number } = {}): T[] {
    const clauses: string[] = []
    const params: SqlValue[] = []
    for (const [col, val] of Object.entries(where)) {
      if (val === undefined) continue
      if (!this.cols.includes(col)) throw new Error(`${this.def.table}: column ${col} is not indexed`)
      if (Array.isArray(val)) {
        if (val.length === 0) return []
        clauses.push(`${col} IN (${val.map(() => '?').join(',')})`)
        params.push(...val)
      } else if (val === null) clauses.push(`${col} IS NULL`)
      else { clauses.push(`${col} = ?`); params.push(val) }
    }
    const sql = `SELECT data FROM ${this.def.table}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY ${opts.orderBy ?? 'updated_at ASC'}${opts.limit ? ` LIMIT ${opts.limit}` : ''}${opts.offset ? ` OFFSET ${opts.offset}` : ''}`
    return (this.db.prepare(sql).all(...params) as { data: string }[]).map(r => this.def.schema.parse(JSON.parse(r.data)))
  }

  count(where: Where = {}): number {
    return this.list(where).length
  }
}

export class NotFoundError extends Error {
  constructor(readonly table: string, readonly id: string) {
    super(`${table} ${id} not found`)
    this.name = 'NotFoundError'
  }
}
