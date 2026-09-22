/**
 * TraceStore — where `Trace`s live: append-only compressed shards on disk, a pointer row per Trace in SQLite,
 * and the repeated halves of a request interned once by hash (ADR 0015).
 *
 * A shard is a sequence of zstd frames, one per Trace, concatenated. Two properties fall out of that and both
 * are load-bearing: a pointer row can address one Trace by byte offset and decompress it alone, and the file as
 * a whole is a valid zstd stream that `zstd -d` turns back into JSONL, because concatenated frames are how the
 * format says a stream may be built. Note that `node:zlib` is the exception that proves it — its zstd decoder
 * stops at the first frame — so reading a whole shard inside this process walks the frames (`readShard`).
 * A shard is only ever appended to; nothing rewrites one, so a crash costs at most the record being written.
 *
 * Nothing here decides what may be trained on. `Export` reads from here, resolves the interned blobs, and takes
 * out what must not leave the machine (ADR 0014).
 */
import { appendFileSync, mkdirSync, openSync, readFileSync, readSync, closeSync, statSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { DatabaseSync } from 'node:sqlite'
import { Trace, TraceScore, newId, sha256 } from '@companai/domain'

/** How many magic-number candidates past a frame's start `framesIn` will try before calling that start unreadable. */
const MAX_FRAME_WIDENING = 8

/** What an interned blob is. Kinds are separate so `Export` can redact a tool result differently from a prompt. */
export type BlobKind = 'system' | 'tools' | 'messages'

/** The pointer row: where a Trace's bytes are, plus the keys anything queries it by. */
export interface TraceRecord {
  id: string
  at: number
  /** The shape this record was written in; 0 is a row written before capture recorded its own shape. */
  schema_version: number
  /** Where the call stood in its turn, counted from 0. Null for a call nobody opened a turn for. */
  seq: number | null
  /** Shard file name, relative to the traces directory. */
  shard: string
  offset: number
  length: number
  provider: string
  model: string
  finish: string
  /** Whether the call could be placed as the company's work. `Export` leaves `unknown` out unless asked. */
  origin: string
  run_id: string | null
  stage_id: string | null
  stage_run_id: string | null
  /** The Attempt a judging turn decided, when this turn judged rather than worked. */
  judges_stage_run_id: string | null
  /**
   * Whether the company's own sampler settings reached this call. Null on a row written before the column existed:
   * unknown, not false — and for the filter that reads it, unknown is the thing being filtered out anyway.
   */
  sampler_pinned: number | null
  step_run_id: string | null
  meeting_id: string | null
  proposal_id: string | null
  project_id: string | null
  actor: string | null
  agent_session_id: string | null
  guidelines_version: string | null
  priority: string | null
  agent_loop: number
  /** The interned halves this request referenced. On the row as well as in the frame, so a blob's last reader is findable. */
  system_hash: string | null
  tools_hash: string | null
  messages_hash: string
}

/** A Trace with the blobs its request referenced put back — what `Scoring`, `Re-roll` and `Export` all need. */
export interface HydratedTrace {
  trace: Trace
  system?: string
  tools?: string
  messages?: string
}

export interface TraceQuery {
  origin?: string
  run_id?: string | null
  stage_id?: string | null
  stage_run_id?: string | null
  judges_stage_run_id?: string | null
  step_run_id?: string | null
  meeting_id?: string | null
  proposal_id?: string | null
  project_id?: string | null
  actor?: string
  agent_session_id?: string
  guidelines_version?: string
  finish?: string
  since?: number
  until?: number
  limit?: number
}

const COLUMNS = ['origin', 'run_id', 'stage_id', 'stage_run_id', 'judges_stage_run_id', 'step_run_id', 'meeting_id', 'proposal_id', 'project_id', 'actor', 'agent_session_id', 'guidelines_version', 'finish'] as const

/** 64 MiB: big enough that a busy day is a handful of files, small enough to copy one out for an experiment. */
const DEFAULT_MAX_SHARD_BYTES = 64 * 1024 * 1024

export class TraceStore {
  /** Rotation threshold in compressed bytes. Mutable so a test does not have to write 64 MiB to see a rotation. */
  maxShardBytes = DEFAULT_MAX_SHARD_BYTES
  private shard: string
  private shardBytes: number

  constructor(private readonly db: DatabaseSync, readonly dir: string) {
    mkdirSync(dir, { recursive: true })
    this.db.exec(`CREATE TABLE IF NOT EXISTS traces (
      id TEXT PRIMARY KEY, at REAL NOT NULL, shard TEXT NOT NULL, offset INTEGER NOT NULL, length INTEGER NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, finish TEXT NOT NULL, origin TEXT NOT NULL DEFAULT 'company',
      run_id TEXT, stage_id TEXT, stage_run_id TEXT, judges_stage_run_id TEXT, step_run_id TEXT, meeting_id TEXT, proposal_id TEXT, project_id TEXT,
      actor TEXT, agent_session_id TEXT, guidelines_version TEXT, priority TEXT, agent_loop INTEGER NOT NULL DEFAULT 0,
      system_hash TEXT, tools_hash TEXT, messages_hash TEXT,
      schema_version INTEGER NOT NULL DEFAULT 0, seq INTEGER, sampler_pinned INTEGER);
      CREATE TABLE IF NOT EXISTS trace_blobs (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, bytes BLOB NOT NULL, length INTEGER NOT NULL, created_at REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS trace_scores (trace_id TEXT PRIMARY KEY, at REAL NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, answer_logprob REAL NOT NULL, reproduced INTEGER, data BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_traces_at ON traces(at);
      CREATE INDEX IF NOT EXISTS idx_trace_scores_model ON trace_scores(model);`)
    this.migrate()
    for (const c of COLUMNS) this.db.exec(`CREATE INDEX IF NOT EXISTS idx_traces_${c} ON traces(${c})`)
    this.shard = this.resumeShard()
    this.shardBytes = this.sizeOf(this.shard)
  }

  /**
   * Add the columns a later version put on a Trace. `CREATE TABLE IF NOT EXISTS` never touches a table that already
   * exists, so without this a store written by an earlier build keeps its old shape and every `append` fails on the
   * missing column — silently, because capture is not allowed to fail a turn. Existing rows take the default, which
   * is the honest answer for them: a Trace written before `origin` existed was the company's own work.
   */
  private migrate(): void {
    const have = new Set((this.db.prepare('PRAGMA table_info(traces)').all() as unknown as { name: string }[]).map(c => c.name))
    const added: [string, string][] = [
      ['origin', "TEXT NOT NULL DEFAULT 'company'"], ['stage_id', 'TEXT'],
      ['system_hash', 'TEXT'], ['tools_hash', 'TEXT'], ['messages_hash', 'TEXT'],
      // A row written before capture stamped its own shape is version 0, and stood in no turn anyone counted.
      ['schema_version', 'INTEGER NOT NULL DEFAULT 0'], ['seq', 'INTEGER'],
      // A jury vote is about an Attempt without being part of it, and had nowhere to say so.
      ['judges_stage_run_id', 'TEXT'],
      // Export filters on this, so it has to be answerable without decompressing every frame first.
      ['sampler_pinned', 'INTEGER'],
    ]
    for (const [name, type] of added) if (!have.has(name)) this.db.exec(`ALTER TABLE traces ADD COLUMN ${name} ${type}`)
  }

  /**
   * Store one blob once and return its hash. The system prompt and the tool schemas are identical across every
   * call of a session, so interning is the difference between storing them once and storing them thousands of times.
   */
  intern(kind: BlobKind, text: string): string {
    const hash = sha256(text)
    const exists = this.db.prepare('SELECT 1 FROM trace_blobs WHERE hash = ?').get(hash)
    if (!exists) {
      this.db.prepare('INSERT INTO trace_blobs (hash, kind, bytes, length, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(hash, kind, zstdCompressSync(Buffer.from(text, 'utf8')), text.length, Date.now())
    }
    return hash
  }

  blob(hash: string): string | undefined {
    const row = this.db.prepare('SELECT bytes FROM trace_blobs WHERE hash = ?').get(hash) as { bytes: Uint8Array } | undefined
    return row ? zstdDecompressSync(row.bytes).toString('utf8') : undefined
  }

  blobCount(): number { return (this.db.prepare('SELECT count(*) c FROM trace_blobs').get() as { c: number }).c }

  /** Append one Trace. The shard write happens before the pointer row, so a crash leaves unreferenced bytes, never a dangling row. */
  append(input: Omit<Trace, 'id' | 'at'> & Partial<Pick<Trace, 'id' | 'at'>>): TraceRecord {
    const trace = Trace.parse({ ...input, id: input.id ?? newId('trc'), at: input.at ?? Date.now() })
    if (this.shardBytes >= this.maxShardBytes || !this.shard.startsWith(`traces-${this.today()}-`)) this.rotate()
    const frame = zstdCompressSync(Buffer.from(JSON.stringify(trace) + '\n', 'utf8'))
    const offset = this.shardBytes
    appendFileSync(join(this.dir, this.shard), frame)
    this.shardBytes += frame.length
    const rec = this.recordFor(trace, this.shard, offset, frame.length)
    this.insert(rec)
    return rec
  }

  /** The pointer row a Trace gets, given where its frame landed. Shared by `append` and by orphan adoption. */
  private recordFor(trace: Trace, shard: string, offset: number, length: number): TraceRecord {
    return {
      id: trace.id, at: trace.at, shard, offset, length,
      provider: trace.request.provider, model: trace.request.model, finish: trace.finish, origin: trace.origin,
      run_id: trace.run_id ?? null, stage_id: trace.stage_id ?? null, stage_run_id: trace.stage_run_id ?? null,
      judges_stage_run_id: trace.judges_stage_run_id ?? null, step_run_id: trace.step_run_id ?? null,
      meeting_id: trace.meeting_id ?? null, proposal_id: trace.proposal_id ?? null, project_id: trace.project_id ?? null,
      actor: trace.actor ?? null, agent_session_id: trace.agent_session_id ?? null,
      guidelines_version: trace.guidelines_version ?? null, priority: trace.priority ?? null,
      agent_loop: trace.agent_loop ? 1 : 0,
      system_hash: trace.request.system_hash ?? null, tools_hash: trace.request.tools_hash ?? null,
      messages_hash: trace.request.messages_hash,
      schema_version: trace.schema_version, seq: trace.seq ?? null,
      sampler_pinned: trace.request.sampler_pinned ? 1 : 0,
    }
  }

  private insert(rec: TraceRecord): void {
    this.db.prepare(`INSERT INTO traces (id, at, shard, offset, length, provider, model, finish, origin, run_id, stage_id, stage_run_id, judges_stage_run_id, step_run_id, meeting_id, proposal_id, project_id, actor, agent_session_id, guidelines_version, priority, agent_loop, system_hash, tools_hash, messages_hash, schema_version, seq, sampler_pinned)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(rec.id, rec.at, rec.shard, rec.offset, rec.length, rec.provider, rec.model, rec.finish, rec.origin, rec.run_id, rec.stage_id, rec.stage_run_id, rec.judges_stage_run_id, rec.step_run_id, rec.meeting_id, rec.proposal_id, rec.project_id, rec.actor, rec.agent_session_id, rec.guidelines_version, rec.priority, rec.agent_loop, rec.system_hash, rec.tools_hash, rec.messages_hash, rec.schema_version, rec.seq, rec.sampler_pinned)
  }

  /**
   * Walk a shard's bytes and return every frame it actually contains, whether or not a row points at it.
   *
   * Frames are found by their magic number and then proved by decoding: a four-byte sequence can occur inside
   * compressed data, so a candidate is only a frame if the bytes from it to the next candidate decompress and parse
   * as a Trace. Candidates that do not are folded into the frame they sit inside, which is why the loop extends the
   * slice rather than giving up. This is the one read in the store that trusts the file over the database.
   *
   * The widening is bounded. Without a bound, a shard truncated mid-frame by a hard kill — or one frame written
   * under a shape the current `Trace` rejects — makes every later candidate decompress a slice that grows to the
   * whole file, which on a 64 MiB shard is tens of gigabytes of work to discover that one frame is unreadable. A
   * false magic inside compressed data is a run of a few bytes, never a run of a hundred frames, so a handful of
   * candidates is as far as a real frame ever needs to reach.
   */
  framesIn(shard: string): { offset: number; length: number; trace: Trace }[] {
    const path = join(this.dir, shard)
    if (!existsSync(path)) return []
    const buf = readFileSync(path)
    const starts: number[] = []
    for (let i = 0; i + 4 <= buf.length; i++) {
      if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i)
    }
    const found: { offset: number; length: number; trace: Trace }[] = []
    let i = 0
    while (i < starts.length) {
      let taken = false
      const limit = Math.min(starts.length, i + MAX_FRAME_WIDENING)
      for (let j = i + 1; j <= limit; j++) {
        const end = j < starts.length ? starts[j]! : buf.length
        try {
          const trace = Trace.parse(JSON.parse(zstdDecompressSync(buf.subarray(starts[i]!, end)).toString('utf8')))
          found.push({ offset: starts[i]!, length: end - starts[i]!, trace })
          i = j
          taken = true
          break
        } catch { /* not a frame boundary yet: widen to the next candidate */ }
      }
      if (!taken) i++
    }
    return found
  }

  /**
   * Give a pointer row back to every frame on disk that has none, and say how many that was.
   *
   * The shard is the record and the row is an index into it, so bytes without a row are Traces the company made and
   * cannot see — 310 of them were found this way on the always-on box, sitting at the front of a shard whose other
   * 337 frames were addressed normally. Nothing in the code explains how the rows went missing, which is the whole
   * argument for rebuilding from the bytes rather than deciding the bytes were wrong.
   *
   * Shards are read off the filesystem rather than out of `shards()`: a shard whose rows are *all* missing does not
   * appear in the table at all, and that is exactly the case this has to cover.
   */
  adoptOrphans(): { shards: number; adopted: number } {
    if (!existsSync(this.dir)) return { shards: 0, adopted: 0 }
    const known = new Set((this.db.prepare('SELECT id FROM traces').all() as unknown as { id: string }[]).map(r => r.id))
    const files = readdirSync(this.dir).filter(f => f.endsWith('.jsonl.zst')).sort()
    let adopted = 0
    let shards = 0
    for (const shard of files) {
      let here = 0
      for (const f of this.framesIn(shard)) {
        if (known.has(f.trace.id)) continue
        this.insert(this.recordFor(f.trace, shard, f.offset, f.length))
        known.add(f.trace.id)
        here++
      }
      if (here) { shards++; adopted += here }
    }
    return { shards, adopted }
  }

  record(id: string): TraceRecord | undefined {
    return this.db.prepare('SELECT * FROM traces WHERE id = ?').get(id) as unknown as TraceRecord | undefined
  }

  get(id: string): Trace | undefined {
    const rec = this.record(id)
    return rec ? this.read(rec) : undefined
  }

  /**
   * Read one Trace's own frame out of its shard, without touching the rest of the file.
   *
   * A pointer row can outlive the bytes it points at — someone clears the traces directory by hand, a shard is
   * restored from a partial copy, or a file is removed while the process that was appending to it still holds its
   * own byte counter and carries on writing from the old offset. The row then addresses a range past the end of
   * the file, and the raw failure is a zstd decoder error from three frames down with nothing in it about which
   * Trace or which shard. Saying so plainly here is the difference between a five-minute diagnosis and an hour.
   */
  read(rec: TraceRecord): Trace {
    const path = join(this.dir, rec.shard)
    const size = existsSync(path) ? statSync(path).size : 0
    if (rec.offset + rec.length > size) {
      throw new Error(`trace ${rec.id} points at bytes ${rec.offset}..${rec.offset + rec.length} of ${rec.shard}, which is ${size} bytes long: the shard was replaced or truncated under its pointer rows (see store.doctor)`)
    }
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.allocUnsafe(rec.length)
      readSync(fd, buf, 0, rec.length, rec.offset)
      return Trace.parse(JSON.parse(zstdDecompressSync(buf).toString('utf8')))
    } finally { closeSync(fd) }
  }

  /**
   * How many pointer rows no longer address readable bytes, and how many bytes no pointer row addresses.
   *
   * Both counted by arithmetic against each shard's size rather than by decompressing every Trace: a store of any
   * size would be unusable to check otherwise.
   *
   * The two directions fail differently and only one of them used to be counted. A row without bytes is what a
   * deleted or truncated shard leaves behind. Bytes without a row are Traces the company made and cannot see —
   * 310 of them were found on the always-on box by counting frames with `zstd` by hand, months after the fact,
   * and nothing in the store would have said so. `unreferenced` is the cheap version of that count: a shard's
   * size less what its rows address. It does not say how many Traces are in those bytes; it says there are some,
   * which is the thing worth knowing on the day it happens. `adoptOrphans` does the expensive, exact version.
   */
  doctor(): { rows: number; unreadable: number; unreferenced: number } {
    const rows = this.db.prepare('SELECT shard, offset, length FROM traces').all() as unknown as { shard: string; offset: number; length: number }[]
    const sizes = new Map<string, number>()
    const addressed = new Map<string, number>()
    const sizeOf = (shard: string): number => {
      let size = sizes.get(shard)
      if (size === undefined) {
        const path = join(this.dir, shard)
        size = existsSync(path) ? statSync(path).size : 0
        sizes.set(shard, size)
      }
      return size
    }
    let unreadable = 0
    for (const r of rows) {
      if (r.offset + r.length > sizeOf(r.shard)) unreadable++
      else addressed.set(r.shard, (addressed.get(r.shard) ?? 0) + r.length)
    }
    // Every shard on disk, not only the ones with rows: a shard whose rows all went missing is in no row at all,
    // and that is the case this exists for.
    let unreferenced = 0
    if (existsSync(this.dir)) {
      for (const shard of readdirSync(this.dir).filter(f => f.endsWith('.jsonl.zst'))) {
        unreferenced += Math.max(0, sizeOf(shard) - (addressed.get(shard) ?? 0))
      }
    }
    return { rows: rows.length, unreadable, unreferenced }
  }

  hydrate(id: string): HydratedTrace | undefined {
    const trace = this.get(id)
    if (!trace) return undefined
    const system = trace.request.system_hash ? this.blob(trace.request.system_hash) : undefined
    const tools = trace.request.tools_hash ? this.blob(trace.request.tools_hash) : undefined
    const messages = this.blob(trace.request.messages_hash)
    return { trace, ...(system !== undefined ? { system } : {}), ...(tools !== undefined ? { tools } : {}), ...(messages !== undefined ? { messages } : {}) }
  }

  /**
   * Every Trace in one shard, in the order it was written. The frames are walked through the pointer rows rather
   * than decoded as one stream, because `node:zlib` stops at the first frame where `zstd -d` would read them all.
   */
  readShard(shard: string): Trace[] {
    const rows = this.db.prepare('SELECT * FROM traces WHERE shard = ? ORDER BY offset ASC').all(shard) as unknown as TraceRecord[]
    return rows.map(r => this.read(r))
  }

  /** The shards on disk, oldest first — what `Export` iterates and what retention prunes. */
  shards(): string[] {
    return (this.db.prepare('SELECT DISTINCT shard FROM traces ORDER BY shard ASC').all() as { shard: string }[]).map(r => r.shard)
  }

  private where(query: TraceQuery): { sql: string; params: (string | number)[] } {
    const clauses: string[] = []
    const params: (string | number)[] = []
    for (const c of COLUMNS) {
      const v = query[c as keyof TraceQuery]
      if (v === undefined) continue
      if (v === null) { clauses.push(`${c} IS NULL`); continue }
      clauses.push(`${c} = ?`); params.push(v as string)
    }
    if (query.since !== undefined) { clauses.push('at >= ?'); params.push(query.since) }
    if (query.until !== undefined) { clauses.push('at < ?'); params.push(query.until) }
    return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params }
  }

  /** Pointer rows only: a listing never decompresses a shard, which is why the query columns are on the row. */
  list(query: TraceQuery = {}): TraceRecord[] {
    const { sql, params } = this.where(query)
    // `seq` breaks the tie: two calls of one agent loop can land in the same millisecond, and the order they were
    // made in is the order a trajectory is assembled in.
    return this.db.prepare(`SELECT * FROM traces${sql} ORDER BY at ASC, seq ASC LIMIT ?`).all(...params, query.limit ?? 1000) as unknown as TraceRecord[]
  }

  count(query: TraceQuery = {}): number {
    const { sql, params } = this.where(query)
    return (this.db.prepare(`SELECT count(*) c FROM traces${sql}`).get(...params) as { c: number }).c
  }

  /**
   * Record what `Scoring` found for one Trace. The token arrays are long and compress well, so they are one
   * compressed blob rather than columns; what stays queryable is the number a comparison actually uses.
   */
  putScore(score: TraceScore): TraceScore {
    const parsed = TraceScore.parse(score)
    this.db.prepare('INSERT INTO trace_scores (trace_id, at, provider, model, answer_logprob, reproduced, data) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(trace_id) DO UPDATE SET at = excluded.at, provider = excluded.provider, model = excluded.model, answer_logprob = excluded.answer_logprob, reproduced = excluded.reproduced, data = excluded.data')
      .run(parsed.trace_id, parsed.at, parsed.provider, parsed.model, parsed.answer_logprob, parsed.reproduced === undefined ? null : parsed.reproduced ? 1 : 0, zstdCompressSync(Buffer.from(JSON.stringify(parsed), 'utf8')))
    return parsed
  }

  score(traceId: string): TraceScore | undefined {
    const row = this.db.prepare('SELECT data FROM trace_scores WHERE trace_id = ?').get(traceId) as { data: Uint8Array } | undefined
    return row ? TraceScore.parse(JSON.parse(zstdDecompressSync(row.data).toString('utf8'))) : undefined
  }

  /**
   * Traces that have no score yet — what a `Scoring` pass works through. The scored ones are excluded in the
   * query, not after it: filtering a page would mean that once its first page was scored, the pass found nothing
   * more to do however many unscored Traces were behind it.
   */
  unscored(query: TraceQuery = {}): TraceRecord[] {
    const { sql, params } = this.where(query)
    const clause = sql ? `${sql} AND` : ' WHERE'
    return this.db.prepare(`SELECT * FROM traces${clause} id NOT IN (SELECT trace_id FROM trace_scores) ORDER BY at ASC, seq ASC LIMIT ?`)
      .all(...params, query.limit ?? 1000) as unknown as TraceRecord[]
  }

  /** Forget one Trace's pointer row. The shard bytes stay: a shard is append-only, so a record inside one cannot be removed. */
  forget(id: string): void {
    this.db.prepare('DELETE FROM trace_scores WHERE trace_id = ?').run(id)
    this.db.prepare('DELETE FROM traces WHERE id = ?').run(id)
  }

  /**
   * Delete shard files no pointer row refers to any more, and the blobs no remaining Trace references. This is
   * where pruning actually frees disk: forgetting rows alone leaves the bytes on the shard they were written to.
   * The shard currently being appended to is never removed, however empty it looks.
   */
  collectGarbage(): number {
    const live = new Set(this.shards())
    let removed = 0
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.jsonl.zst') || live.has(file) || file === this.shard) continue
      rmSync(join(this.dir, file))
      removed++
    }
    // A blob is alive while any remaining pointer row names it. That is only answerable because the hashes are
    // columns on the row as well as fields inside the frame — interning without a way back is a leak by design.
    this.db.exec(`DELETE FROM trace_blobs WHERE hash NOT IN (
      SELECT system_hash FROM traces WHERE system_hash IS NOT NULL
      UNION SELECT tools_hash FROM traces WHERE tools_hash IS NOT NULL
      UNION SELECT messages_hash FROM traces WHERE messages_hash IS NOT NULL)`)
    return removed
  }

  /** Start a new shard. Called on rotation and on the day rolling over; never rewrites what is already written. */
  rotate(): void {
    this.shard = this.nextShardName()
    this.shardBytes = 0
  }

  private sizeOf(shard: string): number {
    const path = join(this.dir, shard)
    return existsSync(path) ? statSync(path).size : 0
  }

  /** Resume the newest shard of today if it has room, so a restart does not litter the directory with tiny files. */
  private resumeShard(): string {
    const today = this.today()
    const row = this.db.prepare('SELECT shard FROM traces ORDER BY at DESC LIMIT 1').get() as { shard: string } | undefined
    if (row?.shard.startsWith(`traces-${today}-`) && this.sizeOf(row.shard) < this.maxShardBytes) return row.shard
    return this.nextShardName()
  }

  private today(): string { return new Date().toISOString().slice(0, 10) }

  private nextShardName(): string {
    const today = this.today()
    let n = 0
    while (existsSync(join(this.dir, `traces-${today}-${String(n).padStart(3, '0')}.jsonl.zst`))) n++
    return `traces-${today}-${String(n).padStart(3, '0')}.jsonl.zst`
  }
}
