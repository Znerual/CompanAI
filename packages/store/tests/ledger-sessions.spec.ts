/** The LLM session index: `ledger.sessions` sums a session's entries in SQL and lists the newest sessions first. */
import { describe, expect, it } from 'vitest'
import { CompanaiStore } from '../src/index.ts'

const base = Date.UTC(2026, 8, 7, 0, 0, 0)

function seeded(): CompanaiStore {
  const s = CompanaiStore.memory()
  const add = (ts: number, session: string | undefined, extra: Record<string, unknown>, input = 100, output = 10) =>
    s.ledger.add({ ts, kind: 'actual', ...(session ? { agent_session_id: session } : {}), provider: 'lmstudio', model: 'qwen3-30b', input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.01, ...extra } as Parameters<typeof s.ledger.add>[0])
  add(base, 'old', { run_id: 'run_a', actor: 'writer:alpha', stage_id: 's1' })
  add(base + 1000, 'old', { run_id: 'run_a', actor: 'writer:alpha', stage_id: 's1', model: 'qwen3-8b' }, 50, 5)
  add(base + 5000, 'mid', { run_id: 'run_b', actor: 'reviewer:beta' })
  add(base + 9000, 'new', { meeting_id: 'mtg_1', actor: 'chair:company' })
  add(base + 9500, undefined, {}) // no session: not a row
  s.ledger.add({ ts: base + 9800, kind: 'reserve', agent_session_id: 'new', provider: 'lmstudio', model: 'qwen3-30b', input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 1 })
  return s
}

describe('ledger.sessions', () => {
  it('one row per session, newest last entry first, sums over the actual entries only', () => {
    const rows = seeded().ledger.sessions()
    expect(rows.map(r => r.session_id)).toEqual(['new', 'mid', 'old'])
    const old = rows[2]!
    expect(old).toMatchObject({ first_at: base, last_at: base + 1000, requests: 2, input_tokens: 150, output_tokens: 15 })
    expect(old.cost_usd).toBeCloseTo(0.02)
    expect(old.last).toMatchObject({ model: 'qwen3-8b', actor: 'writer:alpha', run_id: 'run_a', stage_id: 's1' })
    expect(rows[0]).toMatchObject({ requests: 1, cost_usd: 0.01 })
  })

  it('names the newest actual entry, whatever the aggregates around it are doing', () => {
    const rows = seeded().ledger.sessions()
    // The row `last` comes from is chosen by its own subquery, not taken as a bare column beside MIN(ts) and
    // MAX(ts) — with two such aggregates SQLite does not say which row a bare column is read from, so the answer
    // would otherwise depend on the order the aggregates happen to be written in.
    expect(rows.find(r => r.session_id === 'old')!.last.model, 'the last model this session ran on').toBe('qwen3-8b')
    // And it is an `actual` entry: the newest row of session `new` is a reserve, which is not a response.
    expect(rows.find(r => r.session_id === 'new')!.last).toMatchObject({ kind: 'actual', actor: 'chair:company' })
  })

  it('the limit cuts sessions, not ledger rows, so the newest session is always in', () => {
    const s = seeded()
    expect(s.ledger.sessions({}, 1).map(r => r.session_id)).toEqual(['new'])
  })

  it('filters by run, meeting, actor and session', () => {
    const s = seeded()
    expect(s.ledger.sessions({ run_id: 'run_a' }).map(r => r.session_id)).toEqual(['old'])
    expect(s.ledger.sessions({ meeting_id: 'mtg_1' }).map(r => r.session_id)).toEqual(['new'])
    expect(s.ledger.sessions({ actor: 'reviewer:beta' }).map(r => r.session_id)).toEqual(['mid'])
    expect(s.ledger.sessions({ agent_session_id: 'mid' })).toHaveLength(1)
  })
})
