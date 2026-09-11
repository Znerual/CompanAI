/** The Usage read model: what `ledger.series` buckets, what it groups, and what it refuses to count. */
import { describe, expect, it } from 'vitest'
import { CompanaiStore } from '../src/index.ts'

const HOUR = 3_600_000
const DAY = 86_400_000
const base = Date.UTC(2026, 8, 7, 0, 0, 0) // a Monday, 00:00 UTC

function seeded(): CompanaiStore {
  const s = CompanaiStore.memory()
  const add = (ts: number, project_id: string | undefined, provider: string, model: string, input: number, output: number, cost: number) =>
    s.ledger.add({ ts, kind: 'actual', ...(project_id ? { project_id } : {}), provider, model, input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: cost })
  add(base + 30 * 60_000, 'alpha', 'lmstudio', 'qwen3-30b', 1000, 200, 0)
  add(base + 90 * 60_000, 'alpha', 'mistral', 'mistral-large', 500, 100, 0.25)
  add(base + 2 * HOUR, 'beta', 'lmstudio', 'qwen3-30b', 300, 50, 0)
  add(base + 26 * HOUR, 'alpha', 'lmstudio', 'qwen3-30b', 700, 70, 0)
  add(base + 26 * HOUR, undefined, 'mistral', 'mistral-large', 200, 20, 0.1) // booked to no project
  return s
}

describe('ledger.series', () => {
  it('buckets by hour and keeps the empty buckets', () => {
    const s = seeded()
    const r = s.ledger.series({ group_by: 'project', bucket: 'hour', since: base, until: base + 4 * HOUR })
    expect(r.bucket_ms).toBe(HOUR)
    expect(r.buckets).toEqual([base, base + HOUR, base + 2 * HOUR, base + 3 * HOUR])
    const alpha = r.series.find(x => x.key === 'alpha')!
    expect(alpha.points.map(p => p.input_tokens)).toEqual([1000, 500, 0, 0])
    expect(r.series.find(x => x.key === 'beta')!.points.map(p => p.input_tokens)).toEqual([0, 0, 300, 0])
    expect(r.total).toMatchObject({ input_tokens: 1800, output_tokens: 350, entries: 3 })
    s.close()
  })

  it('groups by Endpoint and by model, and sorts the heaviest first', () => {
    const s = seeded()
    const byEndpoint = s.ledger.series({ group_by: 'endpoint', bucket: 'day', since: base, until: base + 2 * DAY })
    expect(byEndpoint.series.map(x => x.key)).toEqual(['lmstudio', 'mistral'])
    expect(byEndpoint.series[0]!.totals).toMatchObject({ input_tokens: 2000, output_tokens: 320, cost_usd: 0 })
    const byModel = s.ledger.series({ group_by: 'model', bucket: 'day', since: base, until: base + 2 * DAY })
    expect(byModel.series.map(x => x.key)).toEqual(['qwen3-30b', 'mistral-large'])
    expect(byModel.series[1]!.totals.cost_usd).toBeCloseTo(0.35, 10)
    s.close()
  })

  it('keeps the entries booked to no project as their own null series', () => {
    const s = seeded()
    const r = s.ledger.series({ group_by: 'project', bucket: 'day', since: base, until: base + 2 * DAY })
    expect(r.series.find(x => x.key === null)!.totals).toMatchObject({ input_tokens: 200, entries: 1 })
    expect(r.series.reduce((a, x) => a + x.totals.input_tokens, 0)).toBe(r.total.input_tokens)
    const only = s.ledger.series({ group_by: 'endpoint', project_id: null, bucket: 'day', since: base, until: base + 2 * DAY })
    expect(only.series.map(x => x.key)).toEqual(['mistral'])
    s.close()
  })

  it('filters by Endpoint and by model', () => {
    const s = seeded()
    const r = s.ledger.series({ group_by: 'project', provider: 'lmstudio', model: 'qwen3-30b', bucket: 'day', since: base, until: base + 2 * DAY })
    expect(r.series.map(x => x.key).sort()).toEqual(['alpha', 'beta'])
    expect(r.total).toMatchObject({ input_tokens: 2000, entries: 3 })
    s.close()
  })

  it('counts actual entries only: a reserve is a budget hold, not consumption', () => {
    const s = seeded()
    s.ledger.add({ ts: base + HOUR, kind: 'reserve', project_id: 'alpha', provider: 'mistral', model: 'mistral-large', input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 9 })
    const r = s.ledger.series({ group_by: 'project', bucket: 'day', since: base, until: base + 2 * DAY })
    expect(r.total.cost_usd).toBeCloseTo(0.35, 10)
    expect(r.total.entries).toBe(5)
    s.close()
  })

  it("aligns day buckets on the reader's midnight, not on UTC", () => {
    const s = CompanaiStore.memory()
    // 23:30 UTC is 01:30 the next day at UTC+2, so the two rows fall in one local day and in two UTC days.
    s.ledger.add({ ts: base + 23 * HOUR + 30 * 60_000, kind: 'actual', provider: 'p', model: 'm', input_tokens: 10, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    s.ledger.add({ ts: base + 25 * HOUR, kind: 'actual', provider: 'p', model: 'm', input_tokens: 10, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    const utc = s.ledger.series({ group_by: 'model', bucket: 'day', since: base, until: base + 2 * DAY })
    expect(utc.series[0]!.points.map(p => p.input_tokens)).toEqual([10, 10])
    const vienna = s.ledger.series({ group_by: 'model', bucket: 'day', offset_minutes: 120, since: base, until: base + 2 * DAY })
    // The local day starts two hours before the UTC one, so the same range spans one bucket more.
    expect(vienna.buckets[0]).toBe(base - 2 * HOUR)
    expect(vienna.series[0]!.points.map(p => p.input_tokens)).toEqual([0, 20, 0])
    s.close()
  })

  it('starts a week bucket on Monday', () => {
    const s = seeded()
    const r = s.ledger.series({ group_by: 'model', bucket: 'week', since: base, until: base + 2 * DAY })
    expect(r.buckets).toEqual([base])
    expect(new Date(r.buckets[0]!).getUTCDay()).toBe(1)
    s.close()
  })

  it('picks the bucket from the span when none is asked for', () => {
    const s = seeded()
    expect(s.ledger.series({ group_by: 'model', since: base, until: base + 2 * DAY }).bucket).toBe('hour')
    expect(s.ledger.series({ group_by: 'model', since: base, until: base + 30 * DAY }).bucket).toBe('day')
    expect(s.ledger.series({ group_by: 'model', since: base, until: base + 300 * DAY }).bucket).toBe('week')
    s.close()
  })

  it('answers an empty ledger without inventing a range', () => {
    const s = CompanaiStore.memory()
    const r = s.ledger.series({ group_by: 'project' })
    expect(r.series).toEqual([])
    expect(r.total.entries).toBe(0)
    s.close()
  })
})
