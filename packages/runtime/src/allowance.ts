/**
 * Allowances — when an Endpoint may be used, and how hard.
 *
 * An `Endpoint schedule` is an ordered list of `Windows`; the first Window matching the current local time is in
 * force, and its `Allowance` says what is permitted while it lasts (see `CONTEXT.md`). Two token limits fail in
 * opposite directions: reaching the **rate** makes a turn wait here, spending the **total** makes the Endpoint
 * `Exhausted`, which takes it out of candidate selection so the turn falls over instead
 * (see `docs/adr/0006-endpoint-allowances.md`).
 *
 * Both limits are charged at admission from an estimate and reconciled when the provider reports what it used,
 * because a provider reports usage only after the response and a purely retrospective counter would notice a
 * blown minute long after it was blown.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'

const MINUTE = 60_000
const HOUR = 3_600_000

/** Which wall-clock hour a moment falls in. The rate bucket starts every one of them full (see `fill`). */
function hourOf(ts: number): number { return Math.floor(ts / HOUR) }
/** How long a turn waiting on a rate sleeps before it looks at the clock again, so a Window that opens under it is seen. */
const WAKE_MS = 1_000

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'
/** `Date.getDay()` order. */
const WEEKDAYS: Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** One rule in an `Endpoint schedule`: when it applies, and the `Allowance` that holds while it does. */
export interface ScheduleWindow {
  /** Days the Window opens on; empty means every day. For a Window running past midnight this is the day it opens. */
  days: Weekday[]
  /** Local `HH:MM`. `to` at or before `from` means the Window runs past midnight. */
  from: string
  to: string
  /** The Endpoint is not used at all while this Window is in force. */
  closed: boolean
  /** Tokens per minute; 0 is unlimited. Reaching it makes a turn wait. */
  rate: number
  /** Tokens for this occurrence of the Window; 0 is unlimited. Spending it makes the Endpoint Exhausted. */
  total: number
  /** Turns at once while this Window is in force; 0 leaves the Endpoint's own pool width in charge. */
  concurrency: number
  /** What the console calls this Window. */
  label: string
}

/** The Window in force, and when this occurrence of it opened. */
export interface WindowInForce { window: ScheduleWindow; index: number; openedAt: number }

/** Why an Endpoint's `Allowance` does or does not admit work right now. */
export type AllowanceReason = 'ok' | 'exhausted' | 'closed'

/** A turn's claim on an `Allowance`, settled with what the provider actually reported. */
export interface Reservation {
  /** Give back the difference between the estimate and the real usage; releases the Window's concurrency slot. */
  settle(actualTokens: number): void
}

/** What the Allowances need from the runtime: the schedules, the ledger, and an audit sink. */
export interface AllowanceHost {
  schedule(route: string): ScheduleWindow[]
  /** Input plus output tokens booked to this Endpoint at or after `since`. */
  tokensSince(route: string, since: number): number
  record(type: string, actor: string, payload: Record<string, unknown>): unknown
  readonly logger: Context['logger']
}

/** `HH:MM` as minutes past local midnight; `24:00` is the end of the day. */
export function parseTime(value: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return 0
  return Math.min(1440, Number(m[1]) * 60 + Number(m[2]))
}

function startOfDay(ts: number, offsetDays = 0): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays).getTime()
}

/** When this occurrence of `w` opened, if it is in force at `now`. */
function occurrenceStart(w: ScheduleWindow, now: number): number | undefined {
  const today = startOfDay(now)
  const nowMin = (now - today) / MINUTE
  const from = parseTime(w.from)
  const to = parseTime(w.to)
  const opensOn = (dayStart: number) => !w.days.length || w.days.includes(WEEKDAYS[new Date(dayStart).getDay()]!)
  if (to > from) return nowMin >= from && nowMin < to && opensOn(today) ? today + from * MINUTE : undefined
  // Past midnight: either the part before midnight today, or the tail of the one that opened yesterday.
  if (nowMin >= from && opensOn(today)) return today + from * MINUTE
  const yesterday = startOfDay(now, -1)
  if (nowMin < to && opensOn(yesterday)) return yesterday + from * MINUTE
  return undefined
}

/** The first Window of a schedule that is in force at `now`. */
export function windowInForce(schedule: ScheduleWindow[], now: number): WindowInForce | undefined {
  for (const [index, window] of schedule.entries()) {
    const openedAt = occurrenceStart(window, now)
    if (openedAt !== undefined) return { window, index, openedAt }
  }
  return undefined
}

interface RouteState {
  route: string
  force: WindowInForce | undefined
  reason: AllowanceReason
  /** Rate bucket, in tokens, capped at one minute of rate. Goes negative for a turn larger than the whole rate. */
  tokens: number
  filledAt: number
  /** Tokens claimed by turns in flight, and tokens settled in this occurrence of the Window (the ledger catches up a moment later). */
  reserved: number
  spent: number
  /** Tokens the ledger stamped into this Window that belong to the previous one: a turn that finished after the boundary. */
  carried: number
  active: number
  /** Turns waiting for a concurrency slot, in arrival order. */
  slotWaiters: (() => void)[]
}

/**
 * The Allowances of every Endpoint this process has looked at.
 *
 * State lives in memory and is re-learned after a restart, like `EndpointHealth`: nothing is in flight after a
 * restart, so the reservations *should* be gone, and the Window total is read from the ledger, which is not.
 */
export class Allowances {
  private readonly state = new Map<string, RouteState>()

  constructor(private readonly host: AllowanceHost, private readonly now: () => number = Date.now) {}

  /** Whether this Endpoint's Allowance admits work at all: `exhausted` and `closed` both mean "not now, and not broken". */
  check(route: string): AllowanceReason { return this.refresh(route).reason }

  /** What the console shows for one Endpoint. */
  status(route: string): { reason: AllowanceReason; window?: string; index?: number; openedAt?: number; rate: number; total: number; used: number } {
    const st = this.refresh(route)
    const w = st.force?.window
    return {
      reason: st.reason,
      ...(w ? { window: w.label || `${w.from}–${w.to}`, index: st.force!.index, openedAt: st.force!.openedAt } : {}),
      rate: w?.rate ?? 0, total: w?.total ?? 0, used: this.used(st),
    }
  }

  /**
   * Claim room for one turn: waits for the Window's concurrency and for its rate, then charges `estimateTokens`
   * against both. A Window that opens while a turn waits is seen on the turn's next wake — the Window a turn is
   * admitted under is the one it keeps, and the one its tokens are booked to.
   */
  async reserve(route: string, estimateTokens: number): Promise<Reservation> {
    const estimate = Math.max(0, Math.round(estimateTokens))
    for (;;) {
      const st = this.refresh(route)
      const w = st.force?.window
      // A Window that admits nothing holds this turn rather than letting it through. Candidate selection keeps a
      // closed or exhausted Endpoint out of a turn's way in the first place; this is the turn that was already
      // waiting when the Window rotated under it, and it has no Tier left to move to.
      if (st.reason !== 'ok') { await this.sleep(WAKE_MS); continue }
      if (w?.concurrency && st.active >= w.concurrency) { await new Promise<void>(r => st.slotWaiters.push(r)); continue }
      if (w?.rate) {
        this.fill(st, w)
        // A turn bigger than the whole rate waits for a full bucket and then runs into the red; it never deadlocks.
        const need = Math.min(estimate, w.rate)
        if (st.tokens < need) { await this.sleep(Math.min(WAKE_MS, Math.max(50, ((need - st.tokens) / w.rate) * MINUTE))); continue }
        st.tokens -= estimate
      }
      st.active++
      st.reserved += estimate
      const opened = st.force?.openedAt
      let settled = false
      return {
        settle: (actual: number) => {
          if (settled) return
          settled = true
          const current = this.state.get(route)
          if (!current) return
          current.active = Math.max(0, current.active - 1)
          current.reserved = Math.max(0, current.reserved - estimate)
          // Only book against the Window that admitted this turn; a later one starts its own total from the ledger.
          if (current.force?.openedAt === opened) {
            current.spent += Math.max(0, Math.round(actual))
            if (w?.rate) current.tokens = Math.min(w.rate, current.tokens + (estimate - Math.max(0, Math.round(actual))))
          } else {
            // The Window rotated while this turn was still answering. The ledger stamps the tokens when they were
            // booked, which is inside the new Window; carrying them out keeps the new Window's total honest about
            // what it actually admitted.
            current.carried += Math.max(0, Math.round(actual))
          }
          current.slotWaiters.shift()?.()
        },
      }
    }
  }

  private sleep(ms: number): Promise<void> { return new Promise(r => { setTimeout(r, ms) }) }

  /**
   * Refill the rate bucket, and start each hour from a full one.
   *
   * The bucket goes into debt whenever a turn used more than it reserved, and it only climbs back at the rate — so a
   * single turn that overshot by a million tokens bought days of waiting, and the Endpoint sat idle through all of
   * it. Debt that outlives the hour it was incurred in is not pacing, it is an outage. On the hour the bucket is
   * simply full again: what the Endpoint owes the institute is that it stays inside its rate over an hour, not that
   * it repays a spike forever.
   */
  private fill(st: RouteState, w: ScheduleWindow): void {
    const now = this.now()
    if (hourOf(now) !== hourOf(st.filledAt)) {
      st.filledAt = now
      st.tokens = w.rate
      return
    }
    const gained = ((now - st.filledAt) / MINUTE) * w.rate
    st.filledAt = now
    st.tokens = Math.min(w.rate, st.tokens + gained)
  }

  /** Tokens spent in this occurrence of the Window: what the ledger has, what a settle booked before the ledger caught up, and what is in flight. */
  private used(st: RouteState): number {
    if (!st.force) return 0
    return Math.max(0, Math.max(this.host.tokensSince(st.route, st.force.openedAt) - st.carried, st.spent) + st.reserved)
  }

  /** Re-read the clock for one Endpoint: rotate the Window if it changed, recompute the reason, and record transitions. */
  private refresh(route: string): RouteState {
    let st = this.state.get(route)
    if (!st) { st = { route, force: undefined, reason: 'ok', tokens: 0, filledAt: this.now(), reserved: 0, spent: 0, carried: 0, active: 0, slotWaiters: [] }; this.state.set(route, st) }
    const force = windowInForce(this.host.schedule(route), this.now())
    // An edited Allowance counts as a change too: a console edit of the rate reaches the next turn rather than
    // waiting for the Window to come round again.
    const shape = (f: WindowInForce | undefined) => (f ? `${f.index}@${f.openedAt}:${f.window.rate}/${f.window.total}/${f.window.concurrency}/${f.window.closed}` : '')
    const changed = shape(force) !== shape(st.force)
    if (changed) {
      const from = st.force
      st.force = force
      st.spent = 0
      st.carried = 0
      st.tokens = force?.window.rate ?? 0
      st.filledAt = this.now()
      // A Window with a wider concurrency lets the turns it held back through at once.
      while (st.slotWaiters.length) st.slotWaiters.shift()?.()
      if (from || force) this.host.record('endpoint/window-changed', 'system', { route, window: force?.window.label || (force ? `${force.window.from}–${force.window.to}` : null), closed: force?.window.closed ?? false, rate: force?.window.rate ?? 0, total: force?.window.total ?? 0 })
    }
    const w = st.force?.window
    const reason: AllowanceReason = w?.closed ? 'closed' : w?.total && this.used(st) >= w.total ? 'exhausted' : 'ok'
    if (reason !== st.reason) {
      const was = st.reason
      st.reason = reason
      if (reason === 'ok') this.host.record('endpoint/replenished', 'system', { route, was })
      else this.host.record('endpoint/exhausted', 'system', { route, reason, used: this.used(st), total: w?.total ?? 0 })
      this.host.logger.info('companai: endpoint %s allowance %s → %s', route, was, reason)
    }
    return st
  }
}
