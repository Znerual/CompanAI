/**
 * A turn's conversation, stored as what it added to the turn before it.
 *
 * Interning by hash pays for the halves that repeat exactly and cannot pay for the messages: every turn sends the
 * whole conversation plus one more message, so no two turns of a session share a hash. These pin the encoding that
 * replaces it — including that it is checked rather than trusted, and that a prune may not take a base away from a
 * conversation that grew out of it.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompanaiStore } from '../src/index.ts'
import { createHash } from 'node:crypto'
import type { Trace } from '@companai/domain'

const sha256Of = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

function store(): { s: CompanaiStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'companai-deltas-'))
  return { s: new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') }), dir }
}

/**
 * One turn of a loop: everything said so far, plus what this turn added.
 *
 * The text is varied rather than repeated on purpose. zstd already squeezes repetition *inside* one blob, so a
 * conversation of the same sentence over and over compresses to nothing whole and makes any encoding look pointless
 * — which says something about that text, not about the corpus. Real turns are tool results and prose that do not
 * compress away, and that is the case the encoding exists for.
 */
function conversation(turns: number): string {
  const noise = (seed: number, n: number): string => {
    let x = seed * 2654435761 % 2147483647
    let out = ''
    while (out.length < n) { x = (x * 48271) % 2147483647; out += x.toString(36) }
    return out.slice(0, n)
  }
  const messages = [{ role: 'system', content: noise(1, 2_000) }]
  for (let i = 0; i < turns; i++) messages.push({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${noise(i + 2, 500)}` })
  return JSON.stringify(messages)
}

function stored(s: CompanaiStore, hash: string): { length: number; base: string | null; bytes: number } {
  const row = s.db.prepare('SELECT length, base_hash, length(bytes) AS b FROM trace_blobs WHERE hash = ?').get(hash) as unknown as { length: number; base_hash: string | null; b: number }
  return { length: row.length, base: row.base_hash, bytes: row.b }
}

describe('a conversation stored as what it added', () => {
  it('reads back exactly what was interned, whole', () => {
    const { s } = store()
    const first = conversation(1)
    const second = conversation(2)
    const a = s.traces!.internMessages(first)
    const b = s.traces!.internMessages(second, a)
    expect(s.traces!.blob(a)).toBe(first)
    expect(s.traces!.blob(b), 'the whole conversation, not the part this turn added').toBe(second)
    expect(stored(s, b).base, 'and it is stored as a delta of the turn before it').toBe(a)
  })

  it('keeps the hash of the whole conversation, so two identical ones are still one blob', () => {
    const { s } = store()
    const text = conversation(3)
    const a = s.traces!.internMessages(text)
    const b = s.traces!.internMessages(text, a)
    expect(b, 'the identity of a conversation is the conversation, not how it was stored').toBe(a)
    expect(s.traces!.blobCount()).toBe(1)
  })

  it('costs a session what it said, not what it said times how often', () => {
    const { s } = store()
    let base: string | undefined
    const hashes: string[] = []
    for (let turn = 1; turn <= 20; turn++) { base = s.traces!.internMessages(conversation(turn), base); hashes.push(base) }
    const delta = s.db.prepare('SELECT sum(length(bytes)) AS b FROM trace_blobs').get() as unknown as { b: number }

    const { s: plain } = store()
    for (let turn = 1; turn <= 20; turn++) plain.traces!.intern('messages', conversation(turn))
    const whole = plain.db.prepare('SELECT sum(length(bytes)) AS b FROM trace_blobs').get() as unknown as { b: number }

    expect(delta.b, 'the whole point: the growth is what was added, not the sum of every prefix').toBeLessThan(whole.b / 3)
    // And every turn still reads back exactly.
    for (let turn = 1; turn <= 20; turn++) expect(s.traces!.blob(hashes[turn - 1]!)).toBe(conversation(turn))
    s.close(); plain.close()
  })

  it('stores a conversation that restarted whole, rather than as a delta of one it has nothing to do with', () => {
    const { s } = store()
    const a = s.traces!.internMessages(JSON.stringify([{ role: 'user', content: 'one thing' }]))
    const b = s.traces!.internMessages(JSON.stringify([{ role: 'user', content: 'something else entirely' }]), a)
    expect(stored(s, b).base, 'nothing shared is nothing to build on').toBeNull()
    expect(s.traces!.blob(b)).toBe(JSON.stringify([{ role: 'user', content: 'something else entirely' }]))
  })

  it('reports nothing rather than a wrong conversation when the chain is broken', () => {
    const { s } = store()
    const a = s.traces!.internMessages(conversation(1))
    const b = s.traces!.internMessages(conversation(2), a)
    s.db.prepare('DELETE FROM trace_blobs WHERE hash = ?').run(a)
    expect(s.traces!.blob(b), 'a conversation that cannot be rebuilt is not half a conversation').toBeUndefined()
  })
})

describe('pruning a corpus that shares its history', () => {
  it('writes out whole what a deleted blob was the base of', () => {
    const { s } = store()
    const traces = s.traces!
    const keep: string[] = []
    let base: string | undefined
    for (let turn = 1; turn <= 4; turn++) {
      base = traces.internMessages(conversation(turn), base)
      const rec = traces.append({ request: { provider: 'test', model: 'fake', messages_hash: base }, parts: [{ type: 'text', text: 'ok' }], finish: 'stop', agent_loop: true, agent_session_id: 'sess', seq: turn } as Omit<Trace, 'id' | 'at'>)
      keep.push(rec.id)
    }
    // The first two turns are pruned; the last two grew out of them.
    traces.forget(keep[0]!)
    traces.forget(keep[1]!)
    traces.collectGarbage()

    expect(traces.blob(traces.get(keep[3]!)!.request.messages_hash), 'a Trace nobody pruned still reads').toBe(conversation(4))
    expect(traces.blob(traces.get(keep[2]!)!.request.messages_hash)).toBe(conversation(3))
    expect(s.db.prepare('SELECT count(*) n FROM trace_blobs WHERE base_hash IS NOT NULL AND base_hash NOT IN (SELECT hash FROM trace_blobs)').get()).toMatchObject({ n: 0 })
    s.close()
  })
})

describe('a corpus written before a turn could say what it grew from', () => {
  it('is re-stored as deltas, byte for byte the same conversations', () => {
    const { s } = store()
    const traces = s.traces!
    // The old shape: every turn of the session interned whole.
    const hashes: string[] = []
    for (let turn = 1; turn <= 12; turn++) {
      const h = traces.intern('messages', conversation(turn))
      traces.append({ request: { provider: 'test', model: 'fake', messages_hash: h }, parts: [{ type: 'text', text: 'ok' }], finish: 'stop', agent_loop: true, agent_session_id: 'sess', seq: turn } as Omit<Trace, 'id' | 'at'>)
      hashes.push(h)
    }
    const before = (s.db.prepare('SELECT sum(length(bytes)) b FROM trace_blobs').get() as unknown as { b: number }).b

    const report = traces.restoreMessagesAsDeltas()
    const after = (s.db.prepare('SELECT sum(length(bytes)) b FROM trace_blobs').get() as unknown as { b: number }).b

    expect(report.rewritten, 'every turn but the first grew out of the one before it').toBe(11)
    expect(after, 'and the corpus is smaller for it').toBeLessThan(before / 2)
    expect(report.freed).toBe(before - after)
    // The point of the whole exercise: nothing about what was said changed.
    for (let turn = 1; turn <= 12; turn++) expect(traces.blob(hashes[turn - 1]!)).toBe(conversation(turn))
    s.close()
  })

  it('leaves alone a session whose turns are not one another\'s beginnings', () => {
    const { s } = store()
    const traces = s.traces!
    const unrelated = [conversation(4), JSON.stringify([{ role: 'user', content: 'a different conversation' }])]
    for (const [i, text] of unrelated.entries()) {
      traces.append({ request: { provider: 'test', model: 'fake', messages_hash: traces.intern('messages', text) }, parts: [{ type: 'text', text: 'ok' }], finish: 'stop', agent_loop: true, agent_session_id: 'sess', seq: i } as Omit<Trace, 'id' | 'at'>)
    }
    expect(traces.restoreMessagesAsDeltas().rewritten).toBe(0)
    for (const text of unrelated) expect(traces.blob(sha256Of(text))).toBe(text)
    s.close()
  })

  it('runs once, as a numbered step, and says so', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companai-deltas-migration-'))
    const first = new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') })
    expect(first.migrations).toContain('0009-trace-messages-as-deltas')
    first.close()
    const again = new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') })
    expect(again.migrations).toEqual([])
    again.close()
  })
})
