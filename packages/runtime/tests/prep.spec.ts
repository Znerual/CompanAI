import { describe, expect, it } from 'vitest'
import { PREP_START_MARGIN_MS, ROUND_BUDGET_CEILING_MS, ROUND_BUDGET_FLOOR_MS, convergedActors, nextRefreshAt, planPrep, roundBudgetMs, stopReason, workersAllowed, type PrepConfig } from '../src/prep.ts'

const cfg: PrepConfig = {
  prepRounds: 0,
  prepRoundDivisor: 12,
  prepRoundMinSpacingMs: 900_000,
  prepRoundMaxSpacingMs: 43_200_000,
  prepSpendUsd: 2,
  prepMaxTurns: 400,
  prepConvergedRounds: 2,
  prepWorkersFromRound: 2,
  prepNoWorkerLastRounds: 2,
  prepRefreshGraceMs: 86_400_000,
}
const NOW = 1_700_000_000_000
const DAY = 86_400_000

describe('planPrep', () => {
  it('a meeting with no date prepares once, immediately', () => {
    const plan = planPrep({ now: NOW, cfg })
    expect(plan.rounds).toBe(1)
    expect(plan.at).toEqual([NOW])
    expect(roundBudgetMs(plan, NOW)).toBe(ROUND_BUDGET_FLOOR_MS)
  })

  it('a meeting starting inside the margin prepares once', () => {
    const plan = planPrep({ now: NOW, scheduledAt: NOW + 60_000, cfg })
    expect(plan.rounds).toBe(1)
  })

  it('a meeting next week gets rounds spaced by the maximum, the last one before the start', () => {
    const scheduledAt = NOW + 7 * DAY
    const plan = planPrep({ now: NOW, scheduledAt, cfg })
    expect(plan.spacingMs).toBe(cfg.prepRoundMaxSpacingMs)
    expect(plan.rounds).toBe(13)
    expect(plan.at[0]).toBe(NOW)
    expect(plan.at.at(-1)).toBe(scheduledAt - PREP_START_MARGIN_MS)
    expect(plan.endsAt).toBe(scheduledAt - PREP_START_MARGIN_MS)
  })

  it('a short window falls back to the minimum spacing', () => {
    const plan = planPrep({ now: NOW, scheduledAt: NOW + 90 * 60_000, cfg })
    expect(plan.spacingMs).toBe(cfg.prepRoundMinSpacingMs)
    expect(plan.rounds).toBe(5)
  })

  it('an override spreads exactly that many rounds over the window', () => {
    const scheduledAt = NOW + 7 * DAY
    const plan = planPrep({ now: NOW, scheduledAt, cfg, override: 4 })
    expect(plan.rounds).toBe(4)
    expect(plan.at).toHaveLength(4)
    expect(plan.at.at(-1)).toBe(scheduledAt - PREP_START_MARGIN_MS)
  })

  it('the config override does the same as an explicit one', () => {
    const scheduledAt = NOW + 7 * DAY
    expect(planPrep({ now: NOW, scheduledAt, cfg: { ...cfg, prepRounds: 4 } }).rounds).toBe(4)
  })
})

describe('roundBudgetMs', () => {
  it('never gives one round more than the ceiling', () => {
    const plan = planPrep({ now: NOW, scheduledAt: NOW + 7 * DAY, cfg })
    expect(roundBudgetMs(plan, NOW)).toBe(ROUND_BUDGET_CEILING_MS)
  })

  it('keeps the floor when half the gap is less than it and the gap still holds it', () => {
    const plan = planPrep({ now: NOW, scheduledAt: NOW + 90 * 60_000, cfg })
    // Half of the 15-minute spacing is 7.5 min; the floor wins and still fits before the next round.
    expect(roundBudgetMs(plan, NOW)).toBe(ROUND_BUDGET_FLOOR_MS)
  })

  it('a round started late keeps at least a minute', () => {
    const plan = planPrep({ now: NOW, scheduledAt: NOW + 90 * 60_000, cfg })
    expect(roundBudgetMs(plan, plan.at[1]! - 1000)).toBeGreaterThanOrEqual(500)
  })
})

describe('stopReason', () => {
  const plan = planPrep({ now: NOW, scheduledAt: NOW + 7 * DAY, cfg })

  it('runs while budget and rounds are left', () => {
    expect(stopReason({ round: 3, spendUsd: 0.5, turns: 20 }, plan, cfg)).toBeUndefined()
  })

  it('stops after the last round', () => {
    expect(stopReason({ round: 13, spendUsd: 0, turns: 0 }, plan, cfg)).toBe('rounds')
  })

  it('stops on the spend ceiling', () => {
    expect(stopReason({ round: 2, spendUsd: 2, turns: 3 }, plan, cfg)).toBe('spend')
  })

  it('stops on the turn ceiling — the bound that bites on a free endpoint', () => {
    expect(stopReason({ round: 2, spendUsd: 0, turns: 400 }, plan, cfg)).toBe('turns')
  })

  it('stops when everybody converged', () => {
    expect(stopReason({ round: 2, spendUsd: 0, turns: 10 }, plan, cfg, { allConverged: true })).toBe('converged')
  })
})

describe('convergedActors', () => {
  it('drops an actor after the configured number of no-change rounds', () => {
    expect(convergedActors({ a: 2, b: 1, c: 3 }, cfg)).toEqual(['a', 'c'])
  })
})

describe('workersAllowed', () => {
  const plan = planPrep({ now: NOW, scheduledAt: NOW + 7 * DAY, cfg })

  it('not in the first round', () => { expect(workersAllowed(1, plan, cfg)).toBe(false) })
  it('from the second round on', () => { expect(workersAllowed(2, plan, cfg)).toBe(true) })
  it('not in the last two rounds — they fold worker output into the pre-read', () => {
    expect(workersAllowed(11, plan, cfg)).toBe(true)
    expect(workersAllowed(12, plan, cfg)).toBe(false)
    expect(workersAllowed(13, plan, cfg)).toBe(false)
  })
  it('never in a single-round preparation', () => {
    expect(workersAllowed(1, planPrep({ now: NOW, cfg }), cfg)).toBe(false)
  })
})

describe('nextRefreshAt', () => {
  it('is a grace after the meeting time nobody used', () => {
    expect(nextRefreshAt({ scheduledAt: NOW, cfg })).toBe(NOW + cfg.prepRefreshGraceMs)
  })
  it('repeats a grace after the last refresh', () => {
    expect(nextRefreshAt({ scheduledAt: NOW, lastRefreshAt: NOW + DAY, cfg })).toBe(NOW + 2 * DAY)
  })
  it('a meeting with no date never refreshes', () => {
    expect(nextRefreshAt({ cfg })).toBeUndefined()
  })
})
