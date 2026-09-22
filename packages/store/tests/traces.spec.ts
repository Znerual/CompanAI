import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { CompanaiStore } from '../src/index.ts'
import type { Trace } from '@companai/domain'

function store(): { s: CompanaiStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'companai-traces-'))
  return { s: new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') }), dir }
}

function trace(over: Partial<Trace> = {}): Omit<Trace, 'id' | 'at'> {
  return {
    request: { provider: 'test', model: 'fake', messages_hash: 'unset' },
    parts: [{ type: 'reasoning', text: 'we should answer' }, { type: 'text', text: 'ok' }],
    finish: 'stop',
    usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 },
    agent_loop: false,
    ...over,
  } as Omit<Trace, 'id' | 'at'>
}

describe('TraceStore', () => {
  it('round-trips a trace through a shard, keeping the answer parts in emitted order', () => {
    const { s } = store()
    const written = s.traces.append(trace())
    const read = s.traces.get(written.id)
    expect(read).toBeDefined()
    expect(read!.parts.map(p => p.type)).toEqual(['reasoning', 'text'])
    expect(read!.parts[1]!.text).toBe('ok')
    expect(read!.finish).toBe('stop')
    expect(read!.usage!.output_tokens).toBe(2)
    s.close()
  })

  it('interns a repeated system prompt and tool schema once', () => {
    const { s } = store()
    const system = 'You are a scientific persona. '.repeat(200)
    const tools = JSON.stringify([{ name: 'companai_submit' }])
    const systemHash = s.traces.intern('system', system)
    expect(s.traces.intern('system', system)).toBe(systemHash)
    const toolsHash = s.traces.intern('tools', tools)
    for (let i = 0; i < 20; i++) {
      s.traces.append(trace({ request: { provider: 'test', model: 'fake', messages_hash: 'm', system_hash: systemHash, tools_hash: toolsHash } }))
    }
    expect(s.traces.blobCount()).toBe(2)
    expect(s.traces.blob(systemHash)).toBe(system)
    expect(s.traces.blob(toolsHash)).toBe(tools)
    s.close()
  })

  it('writes one shard of self-contained frames, readable back in written order', () => {
    const { s, dir } = store()
    const first = s.traces.append(trace())
    const second = s.traces.append(trace({ finish: 'max-tokens' }))
    const files = readdirSync(join(dir, 'traces')).filter(f => f.endsWith('.jsonl.zst'))
    expect(files).toHaveLength(1)
    expect(s.traces.shards()).toEqual(files)
    expect(s.traces.readShard(files[0]!).map(t => t.finish)).toEqual(['stop', 'max-tokens'])
    // Each frame stands alone: the first record's bytes decompress without the second's being present.
    const bytes = readFileSync(join(dir, 'traces', files[0]!))
    const line = zstdDecompressSync(bytes.subarray(first.offset, first.offset + first.length)).toString('utf8')
    expect(JSON.parse(line).id).toBe(first.id)
    expect(second.offset).toBe(first.length)
    s.close()
  })

  it('the shard file is a zstd stream `zstd -d` turns back into jsonl', () => {
    const { s, dir } = store()
    s.traces.append(trace())
    s.traces.append(trace({ finish: 'max-tokens' }))
    s.close()
    const shard = join(dir, 'traces', readdirSync(join(dir, 'traces')).find(f => f.endsWith('.jsonl.zst'))!)
    // node:zlib's zstd decoder stops at the first frame; every standard decoder reads a concatenation whole.
    const out = execFileSync('zstd', ['-d', '-c', shard], { encoding: 'utf8' })
    const lines = out.trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]!).finish).toBe('max-tokens')
  })

  it('rotates to a new shard once the current one is full, and still reads the old one', () => {
    const { s, dir } = store()
    s.traces.maxShardBytes = 256
    const ids: string[] = []
    for (let i = 0; i < 12; i++) ids.push(s.traces.append(trace({ parts: [{ type: 'text', text: `answer number ${i} `.repeat(20) }] })).id)
    const shards = readdirSync(join(dir, 'traces')).filter(f => f.endsWith('.jsonl.zst'))
    expect(shards.length).toBeGreaterThan(1)
    expect(s.traces.get(ids[0]!)!.parts[0]!.text).toContain('answer number 0')
    expect(s.traces.get(ids.at(-1)!)!.parts[0]!.text).toContain('answer number 11')
    s.close()
  })

  it('a shard is only ever appended to: an earlier record keeps its bytes when later ones arrive', () => {
    const { s, dir } = store()
    const first = s.traces.append(trace({ parts: [{ type: 'text', text: 'first' }] }))
    const shard = join(dir, 'traces', first.shard)
    const sizeAfterFirst = statSync(shard).size
    const firstBytes = readFileSync(shard).subarray(0, sizeAfterFirst)
    s.traces.append(trace({ parts: [{ type: 'text', text: 'second' }] }))
    expect(readFileSync(shard).subarray(0, sizeAfterFirst)).toEqual(firstBytes)
    expect(s.traces.get(first.id)!.parts[0]!.text).toBe('first')
    s.close()
  })

  it('finds traces by the keys the ledger books usage under', () => {
    const { s } = store()
    s.traces.append(trace({ run_id: 'run_a', step_run_id: 'stp_1', actor: 'scientific:p:default' }))
    s.traces.append(trace({ run_id: 'run_a', step_run_id: 'stp_2', actor: 'scientific:p:default' }))
    s.traces.append(trace({ meeting_id: 'mtg_1', actor: 'management:p:default' }))
    expect(s.traces.list({ run_id: 'run_a' })).toHaveLength(2)
    expect(s.traces.list({ meeting_id: 'mtg_1' })).toHaveLength(1)
    expect(s.traces.list({ step_run_id: 'stp_2' })[0]!.actor).toBe('scientific:p:default')
    expect(s.traces.count()).toBe(3)
    s.close()
  })

  it('keeps a trace with no attribution rather than hiding it', () => {
    const { s } = store()
    s.traces.append(trace())
    expect(s.traces.list({ run_id: null })).toHaveLength(1)
    s.close()
  })

  it('keeps a failed call, with the provider failure on it', () => {
    const { s } = store()
    const rec = s.traces.append(trace({ parts: [], finish: 'error', failure: { code: 'ECONNREFUSED', message: 'connection refused' } }))
    const read = s.traces.get(rec.id)!
    expect(read.parts).toEqual([])
    expect(read.failure).toEqual({ code: 'ECONNREFUSED', message: 'connection refused' })
    s.close()
  })

  it('hydrates a whole trace including the blobs its request referenced', () => {
    const { s } = store()
    const systemHash = s.traces.intern('system', 'be brief')
    const messagesHash = s.traces.intern('messages', '[{"role":"user"}]')
    const rec = s.traces.append(trace({ request: { provider: 'test', model: 'fake', system_hash: systemHash, messages_hash: messagesHash } }))
    const full = s.traces.hydrate(rec.id)!
    expect(full.system).toBe('be brief')
    expect(full.messages).toBe('[{"role":"user"}]')
    expect(full.tools).toBeUndefined()
    expect(full.trace.parts[1]!.text).toBe('ok')
    s.close()
  })

  it('adds the columns a later version put on a trace, to a store an earlier one wrote', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companai-traces-old-'))
    const dbPath = join(dir, 'companai.sqlite')
    // A traces table as the first version of this store wrote it: no `origin`, no `stage_id`, no prompt hashes.
    const old = new DatabaseSync(dbPath)
    old.exec(`CREATE TABLE traces (
      id TEXT PRIMARY KEY, at REAL NOT NULL, shard TEXT NOT NULL, offset INTEGER NOT NULL, length INTEGER NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, finish TEXT NOT NULL,
      run_id TEXT, stage_run_id TEXT, step_run_id TEXT, meeting_id TEXT, proposal_id TEXT, project_id TEXT,
      actor TEXT, agent_session_id TEXT, guidelines_version TEXT, priority TEXT, agent_loop INTEGER NOT NULL DEFAULT 0)`)
    old.exec("INSERT INTO traces (id, at, shard, offset, length, provider, model, finish) VALUES ('trc_old', 1, 's', 0, 1, 'p', 'm', 'stop')")
    old.close()

    const s = new CompanaiStore({ path: dbPath, tracesDir: join(dir, 'traces') })
    // The old row takes the default, which is the true answer for it: it was the company's own work.
    expect(s.traces!.list({ origin: 'company' }).map(r => r.id)).toEqual(['trc_old'])
    // And a new Trace can still be written, which is what actually broke without the migration.
    const written = s.traces!.append(trace())
    expect(s.traces!.get(written.id)!.parts[1]!.text).toBe('ok')
    s.close()
  })

  it('keeps the shape a trace was written in on the pointer row, so a reader need not decompress to know', () => {
    const { s } = store()
    const written = s.traces.append(trace({ schema_version: 1, seq: 3 } as Partial<Trace>))
    const row = s.traces.record(written.id)!
    expect(row.schema_version).toBe(1)
    expect(row.seq).toBe(3)
    expect(s.traces.get(written.id)!.seq).toBe(3)
    s.close()
  })

  it('reads a row an earlier version wrote as schema version 0, with no place in a turn', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companai-traces-v0-'))
    const dbPath = join(dir, 'companai.sqlite')
    const old = new DatabaseSync(dbPath)
    old.exec(`CREATE TABLE traces (
      id TEXT PRIMARY KEY, at REAL NOT NULL, shard TEXT NOT NULL, offset INTEGER NOT NULL, length INTEGER NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, finish TEXT NOT NULL,
      run_id TEXT, stage_run_id TEXT, step_run_id TEXT, meeting_id TEXT, proposal_id TEXT, project_id TEXT,
      actor TEXT, agent_session_id TEXT, guidelines_version TEXT, priority TEXT, agent_loop INTEGER NOT NULL DEFAULT 0)`)
    old.exec("INSERT INTO traces (id, at, shard, offset, length, provider, model, finish) VALUES ('trc_v0', 1, 's', 0, 1, 'p', 'm', 'stop')")
    old.close()
    const s = new CompanaiStore({ path: dbPath, tracesDir: join(dir, 'traces') })
    const row = s.traces!.record('trc_v0')!
    expect(row.schema_version).toBe(0)
    expect(row.seq).toBeNull()
    s.close()
  })

  it('orders the calls of one turn by where they stood in it, not by the clock they landed on', () => {
    const { s } = store()
    // Two calls of one agent loop, written in order but stamped with the same millisecond.
    s.traces.append(trace({ at: 1000, seq: 1, stage_run_id: 'stg_1', parts: [{ type: 'text', text: 'second' }] } as Partial<Trace>))
    s.traces.append(trace({ at: 1000, seq: 0, stage_run_id: 'stg_1', parts: [{ type: 'text', text: 'first' }] } as Partial<Trace>))
    expect(s.traces.list({ stage_run_id: 'stg_1' }).map(r => r.seq)).toEqual([0, 1])
    s.close()
  })

  it('says which trace and which shard when the bytes are gone, rather than failing inside a decoder', () => {
    const { s, dir } = store()
    const written = s.traces.append(trace())
    // What happens when a traces directory is cleared by hand, or a file is removed while the process that was
    // appending to it keeps writing from its own byte counter: the row outlives the bytes it addresses.
    writeFileSync(join(dir, 'traces', written.shard), '')
    expect(() => s.traces.get(written.id)).toThrow(new RegExp(`${written.id}.*${written.shard}.*0 bytes long`))
    s.close()
  })

  it('counts the pointer rows that no longer address readable bytes', () => {
    const { s, dir } = store()
    const kept = s.traces.append(trace())
    expect(s.traces.doctor()).toEqual({ rows: 1, unreadable: 0, unreferenced: 0 })
    writeFileSync(join(dir, 'traces', kept.shard), '')
    expect(s.traces.doctor()).toEqual({ rows: 1, unreadable: 1, unreferenced: 0 })
    // And the company's own check reports it beside every other table.
    expect(s.doctor().tables['traces']).toEqual({ rows: 1, unreadable: 1, unreferenced: 0 })
    expect(s.doctor().unreadable_total).toBe(1)
    s.close()
  })

  it('counts the bytes that no pointer row addresses, which is the direction nothing counted', () => {
    const { s } = store()
    const written = s.traces!.append(trace())
    expect(s.traces!.doctor().unreferenced, 'a healthy shard is addressed end to end').toBe(0)
    // The failure found on the box: the frames are intact and the rows that pointed at them are gone.
    s.traces!.db.exec(`DELETE FROM traces WHERE id = '${written.id}'`)
    const after = s.traces!.doctor()
    expect(after.rows).toBe(0)
    expect(after.unreadable, 'no row is broken — there is no row').toBe(0)
    expect(after.unreferenced, 'and the bytes of that Trace are still on disk, seen by nobody').toBeGreaterThan(0)
    // Adoption is the repair, and it puts the count back to zero.
    expect(s.traces!.adoptOrphans().adopted).toBe(1)
    expect(s.traces!.doctor().unreferenced).toBe(0)
    s.close()
  })

  it('does not count a response the endpoint reported no usage for: there is nothing to book', () => {
    const { s } = store()
    const add = (session: string) => s.ledger.add({ ts: Date.now(), kind: 'actual', agent_session_id: session, provider: 'test', model: 'fake', input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    s.traces!.append(trace({ agent_session_id: 'sess_a' }))
    add('sess_a')
    // Seen on the box: an agent turn that came back with `usage` absent altogether. It has no ledger row and
    // should not: counting it kept the number at 1 forever, which is a detector that can never fire again.
    const { usage: _none, ...withoutUsage } = trace({ agent_session_id: 'sess_a', finish: 'stop' }) as Record<string, unknown>
    s.traces!.append(withoutUsage as never)
    expect(s.doctor().traces_without_usage, 'the endpoint said nothing, so nothing is missing').toBe(0)
    // A response that did report tokens and was not booked is still the fault this counts.
    s.traces!.append(trace({ agent_session_id: 'sess_a', finish: 'max-tokens' }))
    expect(s.doctor().traces_without_usage).toBe(1)
    s.close()
  })

  it('counts the responses a session traced and never booked, which is ADR 0013\'s other direction', () => {
    const { s } = store()
    const add = (session: string) => s.ledger.add({ ts: Date.now(), kind: 'actual', agent_session_id: session, provider: 'test', model: 'fake', input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    s.traces!.append(trace({ agent_session_id: 'sess_a' }))
    add('sess_a')
    expect(s.doctor().traces_without_usage, 'one Trace, one usage row: the join holds').toBe(0)
    // A response the meter never saw: on the box this was every Trace whose finish was not `tool-calls`.
    s.traces!.append(trace({ agent_session_id: 'sess_a', finish: 'max-tokens' }))
    expect(s.doctor().traces_without_usage).toBe(1)
    // A session with no Trace at all is not this failure, and must not be counted as one.
    add('sess_b')
    expect(s.doctor().traces_without_usage).toBe(1)
    s.close()
  })

  it('brings a database written before the later columns existed up to shape, and records that it did', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companai-traces-old-'))
    const path = join(dir, 'companai.sqlite')
    // A store as an earlier build wrote it: the first shape of `traces`, and no history table at all.
    const old = new DatabaseSync(path)
    old.exec(`CREATE TABLE traces (id TEXT PRIMARY KEY, at REAL NOT NULL, shard TEXT NOT NULL, offset INTEGER NOT NULL, length INTEGER NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, finish TEXT NOT NULL, run_id TEXT, stage_run_id TEXT, step_run_id TEXT,
      meeting_id TEXT, proposal_id TEXT, project_id TEXT, actor TEXT, agent_session_id TEXT, guidelines_version TEXT, agent_loop INTEGER NOT NULL DEFAULT 0)`)
    old.exec(`INSERT INTO traces (id, at, shard, offset, length, provider, model, finish, agent_loop)
      VALUES ('trc_old', 1, 'traces-2026-01-01-000.jsonl.zst', 0, 1, 'test', 'fake', 'stop', 0)`)
    old.close()

    const s = new CompanaiStore({ path, tracesDir: join(dir, 'traces') })
    const columns = (s.db.prepare('PRAGMA table_info(traces)').all() as unknown as { name: string }[]).map(c => c.name)
    for (const c of ['origin', 'stage_id', 'system_hash', 'tools_hash', 'messages_hash', 'schema_version', 'seq', 'judges_stage_run_id', 'sampler_pinned']) {
      expect(columns, `${c} is on the table`).toContain(c)
    }
    // The row that predates the columns takes the defaults, which is the honest answer for it.
    expect(s.db.prepare("SELECT origin, schema_version FROM traces WHERE id = 'trc_old'").get()).toMatchObject({ origin: 'company', schema_version: 0 })
    // And, unlike the sweep this replaced, the database can now say what it has run.
    expect(s.migrations).toContain('0007-traces-column-sweep')
    s.close()

    // Opening it again runs nothing: a step runs once.
    const again = new CompanaiStore({ path, tracesDir: join(dir, 'traces') })
    expect(again.migrations).toEqual([])
    again.close()
  })

  it('is absent, not broken, when no traces directory is configured', () => {
    const s = CompanaiStore.memory()
    expect(s.traces).toBeUndefined()
    s.close()
  })
})

describe('adopting orphan frames', () => {
  it('gives a pointer row back to bytes that lost theirs', () => {
    const { s } = store()
    const traces = s.traces!
    const kept = traces.append(trace())
    const lost = traces.append(trace())
    s.db.prepare('DELETE FROM traces WHERE id = ?').run(lost.id)
    expect(traces.count()).toBe(1)

    expect(traces.adoptOrphans()).toEqual({ shards: 1, adopted: 1 })
    expect(traces.count()).toBe(2)
    expect(traces.get(lost.id)?.id).toBe(lost.id)
    expect(traces.record(lost.id)).toMatchObject({ offset: lost.offset, length: lost.length, shard: lost.shard })
    expect(traces.get(kept.id)?.id).toBe(kept.id)
  })

  it('adopts a shard whose rows are all gone, which `shards()` cannot even name', () => {
    const { s } = store()
    const traces = s.traces!
    traces.append(trace())
    traces.append(trace())
    s.db.exec('DELETE FROM traces')
    expect(traces.shards()).toEqual([])

    expect(traces.adoptOrphans().adopted).toBe(2)
    expect(traces.count()).toBe(2)
  })

  it('is a no-op the second time, and leaves rows that already point somewhere alone', () => {
    const { s } = store()
    const traces = s.traces!
    traces.append(trace())
    expect(traces.adoptOrphans()).toEqual({ shards: 0, adopted: 0 })
    expect(traces.count()).toBe(1)
  })

  it('finds every frame across a rotation', () => {
    const { s } = store()
    const traces = s.traces!
    traces.maxShardBytes = 1
    traces.append(trace())
    traces.rotate()
    traces.append(trace())
    s.db.exec('DELETE FROM traces')
    expect(traces.adoptOrphans()).toEqual({ shards: 2, adopted: 2 })
  })
})

describe('reading frames out of a damaged shard', () => {
  it('reads the frames it can and does not stall on the one it cannot', () => {
    const { s, dir } = store()
    const traces = s.traces!
    const good = traces.append(trace())
    const path = join(dir, 'traces', good.shard)
    // A frame cut off mid-stream, as a hard kill during `appendFileSync` would leave it.
    writeFileSync(path, Buffer.concat([readFileSync(path), readFileSync(path).subarray(0, 12)]))
    const after = traces.append(trace())

    const started = Date.now()
    const frames = traces.framesIn(good.shard)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(frames.map(f => f.trace.id)).toContain(good.id)
    expect(frames.map(f => f.trace.id)).toContain(after.id)
  })
})
