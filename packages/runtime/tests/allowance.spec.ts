/** Endpoint schedules: which Window is in force, and what its Allowance admits. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Allowances, windowInForce, type AllowanceHost, type ScheduleWindow } from '../src/allowance.ts'

function win(w: Partial<ScheduleWindow>): ScheduleWindow {
  return { days: [], from: '00:00', to: '24:00', closed: false, rate: 0, total: 0, concurrency: 0, label: '', ...w }
}

/** Local-time helper: the tests are written in the server's own timezone, as the schedule is. */
function at(day: number, hour: number, minute = 0): number {
  // 2026-09-07 is a Monday, so `day` 0..6 is Monday..Sunday.
  return new Date(2026, 8, 7 + day, hour, minute, 0, 0).getTime()
}

describe('windowInForce', () => {
  const office = win({ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '06:00', to: '19:00', rate: 50_000, total: 2_000_000 })
  const night = win({ from: '19:00', to: '06:00' })
  const schedule = [office, night]

  it('picks the first matching window', () => {
    expect(windowInForce(schedule, at(0, 9))?.index).toBe(0)
    expect(windowInForce(schedule, at(0, 21))?.index).toBe(1)
  })

  it('matches a window that runs past midnight, on the day it opened', () => {
    const force = windowInForce(schedule, at(1, 2))
    expect(force?.index).toBe(1)
    // 02:00 Tuesday belongs to the Window that opened 19:00 Monday.
    expect(force?.openedAt).toBe(at(0, 19))
  })

  it('leaves a time no window covers unrestricted', () => {
    // Saturday 09:00: the office window is weekdays only and the night window has not opened. Nothing is in force,
    // which is the weekend the schedule meant — a weekend rule is written only when the weekend needs a limit.
    expect(windowInForce(schedule, at(5, 9))).toBeUndefined()
  })

  it('falls through to a later window when the day does not match', () => {
    const weekend = win({ days: ['sat', 'sun'], from: '00:00', to: '24:00', label: 'weekend' })
    expect(windowInForce([office, weekend, night], at(5, 9))?.window.label).toBe('weekend')
    // A weekday still takes the office window, which is listed first.
    expect(windowInForce([office, weekend, night], at(0, 9))?.index).toBe(0)
  })

  it('reports when the current occurrence opened', () => {
    expect(windowInForce(schedule, at(0, 9))?.openedAt).toBe(at(0, 6))
    expect(windowInForce(schedule, at(0, 23))?.openedAt).toBe(at(0, 19))
  })

  it('is undefined when no window matches', () => {
    expect(windowInForce([win({ days: ['sun'], from: '08:00', to: '09:00' })], at(0, 9))).toBeUndefined()
  })
})

function setup(schedule: ScheduleWindow[], ledger: () => number = () => 0) {
  const events: { type: string; payload: Record<string, unknown> }[] = []
  const host: AllowanceHost = {
    schedule: () => schedule,
    tokensSince: () => ledger(),
    record: (type, _actor, payload) => { events.push({ type, payload }); return undefined },
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as unknown as AllowanceHost['logger'],
  }
  return { allowances: new Allowances(host), events }
}

describe('Allowances', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(at(0, 9)) })
  afterEach(() => { vi.useRealTimers() })

  it('admits at once when no window restricts the endpoint', async () => {
    const { allowances } = setup([])
    const reservation = await allowances.reserve('lmstudio', 10_000)
    reservation.settle(9_000)
    expect(allowances.check('lmstudio')).toBe('ok')
  })

  it('makes a turn wait for the rate instead of failing it', async () => {
    const { allowances } = setup([win({ rate: 60_000 })])
    const first = await allowances.reserve('lmstudio', 60_000)
    let admitted = false
    const second = allowances.reserve('lmstudio', 30_000).then(r => { admitted = true; return r })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(admitted).toBe(false)
    // Half a minute of refill is what 30k tokens of a 60k/min rate costs; a full minute is more than enough.
    await vi.advanceTimersByTimeAsync(60_000)
    await second
    expect(admitted).toBe(true)
    first.settle(60_000)
  })

  it('starts every hour with a full bucket, so an overshoot is not repaid forever', async () => {
    // One turn reserved 1k and used 500k: the bucket owes 499k, which at 1k/min is over eight hours of waiting.
    // The Endpoint has to stay inside its rate over an hour, not repay a spike until tomorrow.
    const { allowances } = setup([win({ rate: 1_000 })])
    const big = await allowances.reserve('lmstudio', 1_000)
    big.settle(500_000)
    let admitted = false
    const next = allowances.reserve('lmstudio', 1_000).then(r => { admitted = true; return r })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(admitted, 'still inside the hour the debt was incurred in').toBe(false)
    vi.setSystemTime(at(0, 10, 0))
    await vi.advanceTimersByTimeAsync(1_000)
    await next
    expect(admitted, 'the hour turned and the bucket is full again').toBe(true)
  })

  it('admits a turn larger than a minute of rate rather than deadlocking', async () => {
    const { allowances } = setup([win({ rate: 1_000 })])
    const r = await allowances.reserve('lmstudio', 50_000)
    expect(r).toBeTruthy()
    r.settle(50_000)
  })

  it('gives back what a turn did not use', async () => {
    const { allowances } = setup([win({ rate: 60_000 })])
    const first = await allowances.reserve('lmstudio', 60_000)
    first.settle(1_000) // reconciled down: the bucket is nearly full again
    const second = await allowances.reserve('lmstudio', 1_000)
    expect(second).toBeTruthy()
  })

  it('counts a reservation against the window total before the provider reports', async () => {
    const { allowances } = setup([win({ total: 100_000 })])
    const r = await allowances.reserve('lmstudio', 100_000)
    expect(allowances.check('lmstudio')).toBe('exhausted')
    r.settle(1_000)
    expect(allowances.check('lmstudio')).toBe('ok')
  })

  it('counts what the ledger already booked in this occurrence of the window', () => {
    const { allowances } = setup([win({ from: '06:00', to: '19:00', total: 100_000 })], () => 150_000)
    expect(allowances.check('lmstudio')).toBe('exhausted')
  })

  it('replenishes when the next window opens', () => {
    let booked = 150_000
    const { allowances, events } = setup([win({ from: '06:00', to: '19:00', total: 100_000 }), win({ from: '19:00', to: '06:00' })], () => booked)
    expect(allowances.check('lmstudio')).toBe('exhausted')
    vi.setSystemTime(at(0, 20))
    booked = 0
    expect(allowances.check('lmstudio')).toBe('ok')
    expect(events.map(e => e.type)).toContain('endpoint/replenished')
    expect(events.map(e => e.type)).toContain('endpoint/window-changed')
  })

  it('reports a closed window without probing or failing', () => {
    const { allowances } = setup([win({ days: ['mon'], from: '06:00', to: '19:00', closed: true })])
    expect(allowances.check('lmstudio')).toBe('closed')
  })

  it('bounds how many turns a window runs at once', async () => {
    const { allowances } = setup([win({ concurrency: 1 })])
    const first = await allowances.reserve('lmstudio', 10)
    let admitted = false
    const second = allowances.reserve('lmstudio', 10).then(r => { admitted = true; return r })
    await vi.advanceTimersByTimeAsync(100)
    expect(admitted).toBe(false)
    first.settle(10)
    await second
    expect(admitted).toBe(true)
  })

  it('holds a waiting turn when the window that opens under it admits nothing', async () => {
    const { allowances } = setup([win({ from: '06:00', to: '19:00', rate: 60_000 }), win({ from: '19:00', to: '06:00', closed: true })])
    const first = await allowances.reserve('lmstudio', 60_000)
    let admitted = false
    const second = allowances.reserve('lmstudio', 30_000).then(r => { admitted = true; return r })
    vi.setSystemTime(at(0, 19, 1))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(admitted).toBe(false)
    expect(allowances.check('lmstudio')).toBe('closed')
    // The morning window opens and the turn goes through, rather than having slipped in while the endpoint was closed.
    vi.setSystemTime(at(1, 6, 1))
    await vi.advanceTimersByTimeAsync(2_000)
    await second
    expect(admitted).toBe(true)
    first.settle(60_000)
  })

  it('does not charge a window for a turn the previous one admitted', async () => {
    // The ledger stamps tokens when they are booked, so a turn that finishes after 19:00 lands inside the evening window.
    let booked = 0
    const { allowances } = setup([win({ from: '06:00', to: '19:00' }), win({ from: '19:00', to: '06:00', total: 100_000 })], () => booked)
    const turn = await allowances.reserve('lmstudio', 80_000)
    vi.setSystemTime(at(0, 19, 5))
    expect(allowances.check('lmstudio')).toBe('ok')
    booked = 80_000
    turn.settle(80_000)
    expect(allowances.status('lmstudio').used).toBe(0)
    expect(allowances.check('lmstudio')).toBe('ok')
  })

  it('adopts an edited allowance without waiting for the window to come round again', async () => {
    const schedule = [win({ from: '06:00', to: '19:00', total: 100_000 })]
    const { allowances } = setup(schedule, () => 150_000)
    expect(allowances.check('lmstudio')).toBe('exhausted')
    schedule[0]!.total = 500_000
    expect(allowances.check('lmstudio')).toBe('ok')
  })

  it('releases a waiting turn when the window changes under it', async () => {
    const { allowances } = setup([win({ from: '06:00', to: '19:00', rate: 60_000 }), win({ from: '19:00', to: '06:00' })])
    const first = await allowances.reserve('lmstudio', 60_000)
    let admitted = false
    const second = allowances.reserve('lmstudio', 10_000).then(r => { admitted = true; return r })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(admitted).toBe(false)
    vi.setSystemTime(at(0, 19, 1))
    await vi.advanceTimersByTimeAsync(2_000)
    await second
    expect(admitted).toBe(true)
    first.settle(60_000)
  })
})
