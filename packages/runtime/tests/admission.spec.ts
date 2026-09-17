/** Per-request admission: the rate is claimed around each model request, not once per turn. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { estimateRequest, paceRequests, usageTotal, type RequestAdmission } from '../src/admission.ts'
import { Allowances, type AllowanceHost, type ScheduleWindow } from '../src/allowance.ts'

function win(w: Partial<ScheduleWindow>): ScheduleWindow {
  return { days: [], from: '00:00', to: '24:00', closed: false, rate: 0, total: 0, concurrency: 0, label: '', ...w }
}

type Listener = (options: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>

/** Stands in for the harness waterfall: captures the listener `paceRequests` registers and drives it. */
function fakeCtx() {
  let listener: Listener | undefined
  const ctx = { on: (_event: string, fn: Listener) => { listener = fn } } as never
  const run = (provider: string, maxTokens: number, inner: () => AsyncIterable<unknown>) =>
    listener!({ provider, messages: [], system: '', maxTokens }, inner)
  const drain = async (it: AsyncIterable<unknown>) => { const out: unknown[] = []; for await (const c of it) out.push(c); return out }
  return { ctx, run, drain, armed: () => !!listener }
}

const stream = (...chunks: unknown[]) => async function* () { for (const c of chunks) yield c }

describe('what one request is estimated at', () => {
  it('counts what it sends plus what the model may write back', () => {
    // `[]` is the two characters of an empty message list; 400 chars of system is 100 tokens.
    expect(estimateRequest({ messages: [], system: 'x'.repeat(400), maxTokens: 1_000 }, 99)).toBe(1_101)
  })

  it('falls back to the configured ceiling when the request names no maximum', () => {
    expect(estimateRequest({ messages: [], system: '', maxTokens: undefined }, 4_096)).toBe(4_097)
  })

  it('counts cache tokens in what a response really cost', () => {
    expect(usageTotal({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 3 })).toBe(20)
    expect(usageTotal({})).toBe(0)
  })
})

describe('pacing each request', () => {
  it('settles each request with what that request reported, not with a turn total', async () => {
    const seen: { route: string; estimate: number; actual: number }[] = []
    const admission: RequestAdmission = {
      reserve: async (route, estimate) => { const row = { route, estimate, actual: -1 }; seen.push(row); return { settle: (actual: number) => { row.actual = actual } } },
    }
    const f = fakeCtx()
    paceRequests(f.ctx, admission, () => 4_096)
    expect(f.armed()).toBe(true)
    const out = await f.drain(f.run('ait-internal', 500, stream({ type: 'text-delta', delta: 'hi' }, { type: 'usage', usage: { inputTokens: 700, outputTokens: 300 } }, { type: 'finish' })))
    expect(out, 'every chunk still reaches the caller').toHaveLength(3)
    expect(seen).toEqual([{ route: 'ait-internal', estimate: 501, actual: 1_000 }])
  })

  it('claims room once per request, so a turn of many requests pays for all of them', async () => {
    const claims: number[] = []
    const settles: number[] = []
    const admission: RequestAdmission = { reserve: async (_r, estimate) => { claims.push(estimate); return { settle: a => settles.push(a) } } }
    const f = fakeCtx()
    paceRequests(f.ctx, admission, () => 100)
    for (let i = 0; i < 3; i++) await f.drain(f.run('ait-internal', 10, stream({ type: 'usage', usage: { inputTokens: 1_000, outputTokens: 0 } })))
    expect(claims).toEqual([11, 11, 11])
    expect(settles, 'each request books its own actual; a turn total never lands in one reservation').toEqual([1_000, 1_000, 1_000])
  })

  it('gives the room back when a request fails part way through', async () => {
    const settles: number[] = []
    const admission: RequestAdmission = { reserve: async () => ({ settle: a => settles.push(a) }) }
    const f = fakeCtx()
    paceRequests(f.ctx, admission, () => 100)
    const dying = async function* () { yield { type: 'text-delta', delta: 'a' }; throw new Error('stream died') }
    await expect(f.drain(f.run('ait-internal', 10, dying))).rejects.toThrow('stream died')
    expect(settles, 'a request that reported no usage gives its room back rather than holding it').toEqual([0])
  })

  it('makes the next request wait when the last one emptied the bucket', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 8, 7, 9, 0, 0, 0))
    try {
      const host: AllowanceHost = { schedule: () => [win({ rate: 1_000 })], tokensSince: () => 0, record: () => undefined, logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as unknown as AllowanceHost['logger'] }
      const f = fakeCtx()
      paceRequests(f.ctx, new Allowances(host), () => 0)
      await f.drain(f.run('ait-internal', 1_000, stream({ type: 'usage', usage: { inputTokens: 900, outputTokens: 100 } })))
      let admitted = false
      const second = f.drain(f.run('ait-internal', 1_000, stream())).then(() => { admitted = true })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(admitted, 'the bucket is empty, so this request waits for refill').toBe(false)
      await vi.advanceTimersByTimeAsync(120_000)
      await second
      expect(admitted).toBe(true)
    } finally { vi.useRealTimers() }
  })
})
