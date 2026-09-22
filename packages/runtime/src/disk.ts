/**
 * What the company has written to disk, and where.
 *
 * A company that runs for weeks fills a data directory: every Trace frame, every artefact file, every row of the
 * store. When the volume fills there is nothing in the console that says which of those grew — the Paths screen
 * names the directories but not their size. This measures them on demand: no cache, no background walk, because a
 * number nobody is looking at is not worth a sweep of the filesystem.
 */
import { readdirSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ResolvedPaths } from './core.ts'

/** One directory or file the company writes to, measured. */
export interface DiskArea { id: string; label: string; path: string; bytes: number; files: number; hint: string; missing: boolean }
/** One table of the store, with what its rows and indexes occupy. */
export interface DiskTable { name: string; bytes: number; rows: number }
export interface DiskUsage {
  data_dir: string
  total: number
  areas: DiskArea[]
  db: { path: string; bytes: number; wal: number; page_size: number; free_bytes: number; tables: DiskTable[]; breakdown: boolean }
  volume: { size: number; free: number } | null
  measured_at: number
  took_ms: number
}

/** A directory's size and file count, following no symlink and surviving a file that is deleted mid-walk. */
function walk(dir: string): { bytes: number; files: number; missing: boolean } {
  let bytes = 0
  let files = 0
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return { bytes: 0, files: 0, missing: true } }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { const sub = walk(p); bytes += sub.bytes; files += sub.files; continue }
    if (!e.isFile()) continue
    try { bytes += statSync(p).size; files += 1 } catch { /* a shard rotated away under us; it is not this screen's business */ }
  }
  return { bytes, files, missing: false }
}

function fileSize(path: string): number {
  try { return statSync(path).size } catch { return 0 }
}

/**
 * Per-table bytes come from `dbstat`, which is a full scan of the database — the reason this runs only when the
 * screen asks for it. The virtual table is compiled out of some SQLite builds, so its absence downgrades the
 * breakdown to row counts rather than failing the whole screen.
 */
function tables(db: DatabaseSync): { tables: DiskTable[]; breakdown: boolean } {
  const names = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as unknown as { name: string }[]).map(r => r.name)
  const rows = new Map<string, number>()
  for (const name of names) {
    try { rows.set(name, Number((db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as unknown as { n: number }).n)) } catch { rows.set(name, 0) }
  }
  let sizes = new Map<string, number>()
  let breakdown = true
  try {
    // An index is charged to the table it belongs to: what a reader wants is what `traces` costs, not what
    // `idx_traces_at` costs on its own.
    const stat = db.prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name').all() as unknown as { name: string; bytes: number }[]
    const owner = new Map((db.prepare("SELECT name, tbl_name FROM sqlite_schema WHERE name IS NOT NULL").all() as unknown as { name: string; tbl_name: string }[]).map(r => [r.name, r.tbl_name]))
    for (const r of stat) {
      const table = owner.get(r.name) ?? r.name
      sizes.set(table, (sizes.get(table) ?? 0) + Number(r.bytes ?? 0))
    }
  } catch { breakdown = false; sizes = new Map() }
  const out = names.map(name => ({ name, rows: rows.get(name) ?? 0, bytes: sizes.get(name) ?? 0 }))
  out.sort((a, b) => (breakdown ? b.bytes - a.bytes : b.rows - a.rows) || a.name.localeCompare(b.name))
  return { tables: out, breakdown }
}

export function diskUsage(paths: ResolvedPaths, db: DatabaseSync): DiskUsage {
  const started = Date.now()
  const dirs: { id: string; label: string; path: string; hint: string }[] = [
    { id: 'traces', label: 'Traces', path: paths.tracesDir, hint: 'the compressed shards every model call is written to; prune them from the Traces tab' },
    { id: 'artefacts', label: 'Artefacts', path: paths.artefactsDir, hint: 'the files stages produced, kept beside the rows that index them' },
    { id: 'projects', label: 'Projects', path: paths.projectsDir, hint: 'each project\'s folder' },
    { id: 'workspace', label: 'Workspace', path: paths.workspaceDir, hint: 'where agents run, and everything they wrote there' },
  ]
  const areas: DiskArea[] = dirs.map(d => { const w = walk(d.path); return { ...d, bytes: w.bytes, files: w.files, missing: w.missing } })
  const dbBytes = fileSize(paths.dbPath)
  const wal = fileSize(`${paths.dbPath}-wal`) + fileSize(`${paths.dbPath}-shm`)
  areas.unshift({
    id: 'db', label: 'Database', path: paths.dbPath, bytes: dbBytes + wal, files: dbBytes ? 1 : 0, missing: !dbBytes,
    hint: 'the store: runs, meetings, messages, memories, and the Trace index',
  })
  const pageSize = Number((db.prepare('PRAGMA page_size').get() as unknown as { page_size: number }).page_size)
  const freePages = Number((db.prepare('PRAGMA freelist_count').get() as unknown as { freelist_count: number }).freelist_count)
  const { tables: rows, breakdown } = tables(db)
  let volume: { size: number; free: number } | null = null
  try {
    const fs = statfsSync(paths.dataDir)
    volume = { size: Number(fs.blocks) * Number(fs.bsize), free: Number(fs.bavail) * Number(fs.bsize) }
  } catch { volume = null }
  return {
    data_dir: paths.dataDir,
    total: areas.reduce((n, a) => n + a.bytes, 0),
    areas,
    db: { path: paths.dbPath, bytes: dbBytes, wal, page_size: pageSize, free_bytes: freePages * pageSize, tables: rows, breakdown },
    volume,
    measured_at: Date.now(),
    took_ms: Date.now() - started,
  }
}
