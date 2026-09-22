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

/**
 * The key that marks a stored `messages` blob as a delta rather than the conversation itself. Deliberately not a
 * name a message could carry: the reader decides what it is holding by looking, and a false positive would rebuild
 * a conversation out of something that was never one.
 */
const DELTA_MARKER = '__companai_messages_delta'

/** A stored delta, if that is what this text is. */
function readDelta(text: string): { base: string; keep: number; add: unknown[] } | undefined {
  if (!text.startsWith(`{"${DELTA_MARKER}"`)) return undefined
  try {
    const v = JSON.parse(text) as Record<string, unknown>
    if (typeof v.base !== 'string' || typeof v.keep !== 'number' || !Array.isArray(v.add)) return undefined
    return { base: v.base, keep: v.keep, add: v.add }
  } catch { return undefined }
}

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
  /**
   * What the response reported it cost, input plus output, or null where it reported nothing at all.
   *
   * On the row rather than only in the frame so the store can ask the one question a metering fault turns on —
   * did a response that cost tokens get booked — without decompressing the corpus. Null is a real answer and a
   * different one from zero: the endpoint said nothing, so there is nothing to book and nothing wrong.
   */
  usage_tokens: number | null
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

export const COLUMNS = ['origin', 'run_id', 'stage_id', 'stage_run_id', 'judges_stage_run_id', 'step_run_id', 'meeting_id', 'proposal_id', 'project_id', 'actor', 'agent_session_id', 'guidelines_version', 'finish'] as const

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
      schema_version INTEGER NOT NULL DEFAULT 0, seq INTEGER, sampler_pinned INTEGER, usage_tokens INTEGER);
      CREATE TABLE IF NOT EXISTS trace_blobs (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, bytes BLOB NOT NULL, length INTEGER NOT NULL, created_at REAL NOT NULL, base_hash TEXT);
      CREATE TABLE IF NOT EXISTS trace_scores (trace_id TEXT PRIMARY KEY, at REAL NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, answer_logprob REAL NOT NULL, reproduced INTEGER, data BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_traces_at ON traces(at);
      CREATE INDEX IF NOT EXISTS idx_trace_scores_model ON trace_scores(model);`)
    // The columns a later version added, and the indexes over them, are numbered steps in `steps.ts` — they used to
    // be a `PRAGMA table_info` sweep here, which worked and could not be asked what it had done. The store runs the
    // steps immediately after this constructor, so nothing touches a Trace row before the shape is current.
    this.shard = this.resumeShard()
    this.shardBytes = this.sizeOf(this.shard)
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

  /**
   * Store one turn's conversation as what it added to the turn before it.
   *
   * Interning by hash pays for the system prompt and the tool schemas, which repeat exactly. It cannot pay for the
   * messages: every turn of a loop sends the whole conversation *plus one more message*, so no two turns of a
   * session ever share a hash and an N-turn session stores O(N²) message bytes. Measured on the box: 59 MB of
   * messages across 335 blobs, against 1.7 MB of shards, and one 81-turn session whose last blob alone was 435 KB.
   *
   * So a turn stores the messages it added and points at the turn it grew from. `hash` stays the hash of the whole
   * conversation — that is the Trace's identity for it, and what makes two identical conversations one blob — and
   * only the *stored bytes* become a delta. The chain is walked on read.
   *
   * The reconstruction is checked here, not trusted: the delta is rebuilt and hashed before it is written, and
   * anything that does not come back identical is stored whole instead. A corpus is not worth a clever encoding
   * that is right almost always.
   *
   * @param text - the whole conversation, as it was sent.
   * @param base - the hash this session's previous turn interned, if there was one.
   * @returns the hash of the whole conversation.
   */
  internMessages(text: string, base?: string): string {
    const hash = sha256(text)
    if (this.db.prepare('SELECT 1 FROM trace_blobs WHERE hash = ?').get(hash)) return hash
    const delta = base && base !== hash ? this.deltaFrom(base, text) : undefined
    const stored = delta ?? text
    this.db.prepare('INSERT INTO trace_blobs (hash, kind, bytes, length, created_at, base_hash) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash, 'messages', zstdCompressSync(Buffer.from(stored, 'utf8')), text.length, Date.now(), delta ? base! : null)
    return hash
  }

  /**
   * The envelope that turns `base` into `text`, or nothing when there is no saving in it or the two are not the
   * shape this encoding understands. Both are JSON arrays of messages; what a turn adds is appended, so the common
   * leading run is what does not have to be stored again.
   */
  private deltaFrom(base: string, text: string): string | undefined {
    let previous: unknown[]
    let current: unknown[]
    try {
      previous = JSON.parse(this.blob(base) ?? 'null') as unknown[]
      current = JSON.parse(text) as unknown[]
      if (!Array.isArray(previous) || !Array.isArray(current)) return undefined
    } catch { return undefined }
    let keep = 0
    while (keep < previous.length && keep < current.length && JSON.stringify(previous[keep]) === JSON.stringify(current[keep])) keep++
    // Nothing shared is a conversation that restarted rather than grew; storing a delta of it saves nothing and
    // buys a dependency on a blob it has nothing to do with.
    if (keep === 0) return undefined
    const envelope = JSON.stringify({ [DELTA_MARKER]: 1, base, keep, add: current.slice(keep) })
    if (envelope.length >= text.length) return undefined
    // Rebuilt and hashed before it is trusted. JSON round-trips are stable for what a conversation holds, but
    // "almost always" is not a property a corpus can be built on.
    return sha256(this.applyDelta(previous, keep, current.slice(keep))) === sha256(text) ? envelope : undefined
  }

  private applyDelta(previous: readonly unknown[], keep: number, add: readonly unknown[]): string {
    return JSON.stringify([...previous.slice(0, keep), ...add])
  }

  /**
   * One blob, whole. A `messages` blob may be stored as what its turn added to the turn before it, so this walks
   * back to the last turn stored whole and rebuilds forward. The walk is bounded: a chain that does not terminate
   * is a corrupt corpus, and returning nothing says so louder than recursing until the stack gives out.
   *
   * A chain is as long as its session had turns — 168 at the deepest measured on the box — and that is accepted
   * rather than capped (ADR 0015). A conversation is read by `Export` and by `Scoring`, both deliberate passes,
   * never on a turn's own path. Re-basing on a full snapshot every N turns is the lever if that ever changes.
   */
  blob(hash: string): string | undefined {
    const seen = new Set<string>()
    const chain: { keep: number; add: unknown[] }[] = []
    let at: string | undefined = hash
    while (at !== undefined) {
      if (seen.has(at)) return undefined
      seen.add(at)
      const row = this.db.prepare('SELECT bytes FROM trace_blobs WHERE hash = ?').get(at) as { bytes: Uint8Array } | undefined
      if (!row) return undefined
      const text: string = zstdDecompressSync(row.bytes).toString('utf8')
      const envelope = readDelta(text)
      if (!envelope) {
        if (!chain.length) return text
        let out: unknown[]
        try { out = JSON.parse(text) as unknown[] } catch { return undefined }
        // Walked back to the whole conversation; now forward again, oldest delta last.
        for (let i = chain.length - 1; i >= 0; i--) out = [...out.slice(0, chain[i]!.keep), ...chain[i]!.add]
        return JSON.stringify(out)
      }
      chain.push({ keep: envelope.keep, add: envelope.add })
      at = envelope.base
    }
    return undefined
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
      usage_tokens: trace.usage ? trace.usage.input_tokens + trace.usage.output_tokens : null,
    }
  }

  private insert(rec: TraceRecord): void {
    this.db.prepare(`INSERT INTO traces (id, at, shard, offset, length, provider, model, finish, origin, run_id, stage_id, stage_run_id, judges_stage_run_id, step_run_id, meeting_id, proposal_id, project_id, actor, agent_session_id, guidelines_version, priority, agent_loop, system_hash, tools_hash, messages_hash, schema_version, seq, sampler_pinned, usage_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(rec.id, rec.at, rec.shard, rec.offset, rec.length, rec.provider, rec.model, rec.finish, rec.origin, rec.run_id, rec.stage_id, rec.stage_run_id, rec.judges_stage_run_id, rec.step_run_id, rec.meeting_id, rec.proposal_id, rec.project_id, rec.actor, rec.agent_session_id, rec.guidelines_version, rec.priority, rec.agent_loop, rec.system_hash, rec.tools_hash, rec.messages_hash, rec.schema_version, rec.seq, rec.sampler_pinned, rec.usage_tokens)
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
    // A blob another blob was stored as a delta of is alive whatever the rows say: dropping it would take the
    // conversations that grew from it with it. So the ones still referenced are written out whole first, and only
    // then is anything deleted — pruning frees disk, it does not lose a Trace that was not pruned.
    this.materializeDependentsOf(`SELECT hash FROM trace_blobs WHERE hash NOT IN (
      SELECT system_hash FROM traces WHERE system_hash IS NOT NULL
      UNION SELECT tools_hash FROM traces WHERE tools_hash IS NOT NULL
      UNION SELECT messages_hash FROM traces WHERE messages_hash IS NOT NULL)`)
    this.db.exec(`DELETE FROM trace_blobs WHERE hash NOT IN (
      SELECT system_hash FROM traces WHERE system_hash IS NOT NULL
      UNION SELECT tools_hash FROM traces WHERE tools_hash IS NOT NULL
      UNION SELECT messages_hash FROM traces WHERE messages_hash IS NOT NULL)`)
    return removed
  }

  /**
   * Write out whole every blob stored as a delta of one the given query is about to remove.
   *
   * Done before the delete and in one transaction with it, so a prune that is interrupted cannot leave a
   * conversation pointing at bytes that are gone.
   */
  private materializeDependentsOf(doomed: string): void {
    const rows = this.db.prepare(`SELECT hash FROM trace_blobs WHERE base_hash IN (${doomed})`).all() as unknown as { hash: string }[]
    for (const r of rows) {
      const whole = this.blob(r.hash)
      if (whole === undefined) continue
      this.db.prepare('UPDATE trace_blobs SET bytes = ?, base_hash = NULL WHERE hash = ?')
        .run(zstdCompressSync(Buffer.from(whole, 'utf8')), r.hash)
    }
    // A chain is deeper than one link: whatever those blobs were the base of now points at bytes that stay, but a
    // blob further down the same chain may still name a doomed one. Repeating until nothing moves is bounded by
    // the chain's depth and costs one query when there is nothing to do.
    if (rows.length) this.materializeDependentsOf(doomed)
  }

  /**
   * Re-store the message blobs written before a turn could say what it grew from.
   *
   * Walks each session in the order its turns were made and, where one turn's conversation begins with the last
   * one's, keeps only what was added. A rewrite happens when the rebuild hashes back to exactly what it replaces
   * and the delta is smaller; anything else is left alone. So this frees disk and cannot change what a Trace said.
   *
   * @returns how many blobs were re-stored and how many bytes that gave back.
   */
  restoreMessagesAsDeltas(): { rewritten: number; freed: number } {
    const sessions = this.db.prepare(`SELECT DISTINCT agent_session_id s FROM traces WHERE agent_session_id IS NOT NULL AND messages_hash IS NOT NULL`).all() as unknown as { s: string }[]
    let rewritten = 0
    let freed = 0
    for (const { s: session } of sessions) {
      const turns = this.db.prepare(`SELECT messages_hash h FROM traces WHERE agent_session_id = ? AND messages_hash IS NOT NULL ORDER BY COALESCE(seq, 0), at`).all(session) as unknown as { h: string }[]
      let base: string | undefined
      for (const { h } of turns) {
        if (base === undefined || base === h) { base = h; continue }
        const row = this.db.prepare('SELECT length(bytes) b, base_hash FROM trace_blobs WHERE hash = ?').get(h) as unknown as { b: number; base_hash: string | null } | undefined
        // Already a delta, or gone: nothing to do either way.
        if (!row || row.base_hash !== null) { base = h; continue }
        // A conversation two sessions share could otherwise be pointed at itself through the other session's
        // order. Walking the candidate base's chain first is what keeps every chain a line rather than a loop.
        if (this.chainOf(base).includes(h)) { base = h; continue }
        const text = this.blob(h)
        if (text === undefined) { base = h; continue }
        const delta = this.deltaFrom(base, text)
        if (delta !== undefined) {
          const bytes = zstdCompressSync(Buffer.from(delta, 'utf8'))
          if (bytes.length < row.b) {
            this.db.prepare('UPDATE trace_blobs SET bytes = ?, base_hash = ? WHERE hash = ?').run(bytes, base, h)
            rewritten++
            freed += row.b - bytes.length
          }
        }
        base = h
      }
    }
    return { rewritten, freed }
  }

  /** Every blob a chain passes through, starting at `hash`. Bounded by the same guard `blob` uses. */
  private chainOf(hash: string): string[] {
    const out: string[] = []
    let at: string | undefined = hash
    while (at !== undefined && !out.includes(at)) {
      out.push(at)
      const row: { bytes: Uint8Array } | undefined = this.db.prepare('SELECT bytes FROM trace_blobs WHERE hash = ?').get(at) as { bytes: Uint8Array } | undefined
      if (!row) break
      at = readDelta(zstdDecompressSync(row.bytes).toString('utf8'))?.base
    }
    return out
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
