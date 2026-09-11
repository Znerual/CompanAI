/**
 * Preparation planning — the arithmetic behind a meeting's preparation window.
 *
 * A meeting scheduled for next week used to prepare once, for at most an hour, and then sat idle for six days. The
 * window is now cut into **prep rounds**: each round is a short turn per participant that revises its pre-read, reads
 * what colleagues revised, answers what arrived in its messages, and — from round two — hands real work to a worker.
 *
 * Everything here is pure: the engine decides *what* a round does, this module decides *how many*, *when*, *how long*
 * and *when to stop*.
 */

/** The knobs, as they appear under `meeting.*` in the config. */
export interface PrepConfig {
  /** 0 = derive the count from the window; anything else is the count the human asked for. */
  prepRounds: number
  prepRoundDivisor: number
  prepRoundMinSpacingMs: number
  prepRoundMaxSpacingMs: number
  prepSpendUsd: number
  prepMaxTurns: number
  prepConvergedRounds: number
  prepWorkersFromRound: number
  prepNoWorkerLastRounds: number
  prepRefreshGraceMs: number
}

/** The wall clock a single round's turn may use when the window gives it no more than that. */
export const ROUND_BUDGET_FLOOR_MS = 600_000
/** No single round turn runs longer than this, however wide the spacing is. */
export const ROUND_BUDGET_CEILING_MS = 3_600_000
/** The window ends this long before the meeting starts: the last revisions and the deck need it. */
export const PREP_START_MARGIN_MS = 180_000

export interface PrepPlan {
  /** How many rounds the window carries; at least one. */
  rounds: number
  spacingMs: number
  /** Wall-clock time of every round. `at[0]` is now; the last one is the end of the window. */
  at: number[]
  /** When the window closes — `scheduled_at - margin`, or `now` for a meeting with no date. */
  endsAt: number
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/**
 * Cut `[now, scheduled_at - margin]` into rounds. A meeting with no date, or one starting within the margin, gets the
 * single immediate round that preparation always used to be.
 */
export function planPrep(opts: { now: number; scheduledAt?: number | undefined; cfg: PrepConfig; override?: number | undefined }): PrepPlan {
  const { now, cfg } = opts
  const endsAt = opts.scheduledAt ? opts.scheduledAt - PREP_START_MARGIN_MS : now
  const window = endsAt - now
  const override = opts.override ?? (cfg.prepRounds > 0 ? cfg.prepRounds : undefined)
  if (window <= 0) return { rounds: 1, spacingMs: ROUND_BUDGET_FLOOR_MS, at: [now], endsAt: now }
  const spacing = override && override > 1
    ? window / (override - 1)
    : clamp(window / Math.max(1, cfg.prepRoundDivisor), cfg.prepRoundMinSpacingMs, cfg.prepRoundMaxSpacingMs)
  const rounds = override ?? Math.max(1, Math.floor(window / spacing))
  if (rounds <= 1) return { rounds: 1, spacingMs: spacing, at: [now], endsAt }
  const at = Array.from({ length: rounds }, (_, i) => Math.round(now + spacing * i))
  at[rounds - 1] = endsAt
  return { rounds, spacingMs: spacing, at, endsAt }
}

/**
 * How long this round's turn may take: half the gap to the next round, but never below the floor (as far as the gap
 * holds it) and never above the ceiling — a 12-hour spacing must not buy a 6-hour turn. `plan` is always planned from
 * `now`, so the round in question is `plan.at[0]` and the next one `plan.at[1]`.
 */
export function roundBudgetMs(plan: PrepPlan, now: number): number {
  const next = plan.at[1] ?? plan.endsAt
  const gap = Math.max(0, next - now)
  const wanted = plan.rounds === 1 ? ROUND_BUDGET_FLOOR_MS : gap / 2
  return clamp(Math.round(wanted), Math.min(ROUND_BUDGET_FLOOR_MS, Math.max(60_000, gap)), ROUND_BUDGET_CEILING_MS)
}

/** What a preparation has spent so far. */
export interface PrepState {
  round: number
  spendUsd: number
  turns: number
}

export type PrepStop = 'rounds' | 'spend' | 'turns' | 'converged'

/**
 * Why preparation should not run another round — or undefined when it should. Ceilings are checked before a round, so
 * an exhausted budget stops the next round rather than aborting one in flight.
 */
export function stopReason(state: PrepState, plan: PrepPlan, cfg: PrepConfig, opts: { allConverged?: boolean } = {}): PrepStop | undefined {
  if (state.spendUsd >= cfg.prepSpendUsd && cfg.prepSpendUsd > 0) return 'spend'
  if (state.turns >= cfg.prepMaxTurns && cfg.prepMaxTurns > 0) return 'turns'
  if (opts.allConverged) return 'converged'
  if (state.round >= plan.rounds) return 'rounds'
  return undefined
}

/** Actors that said `no_change` often enough in a row to be left out of the following rounds. */
export function convergedActors(noChange: Record<string, number>, cfg: PrepConfig): string[] {
  return Object.entries(noChange).filter(([, n]) => n >= cfg.prepConvergedRounds).map(([actor]) => actor)
}

/**
 * May a pre-read of this round hand work to a worker? Not in the first round (there is nothing to delegate yet, and
 * a worker's artefact would have no pre-read to land in) and not in the last ones, whose job is to fold what the
 * workers produced into the pre-read before the meeting opens.
 */
export function workersAllowed(round: number, plan: PrepPlan, cfg: PrepConfig): boolean {
  return round >= cfg.prepWorkersFromRound && round <= plan.rounds - cfg.prepNoWorkerLastRounds
}

/**
 * A meeting nobody started: after the grace, one refresh round a day keeps the pre-reads current for a fraction of the
 * turns a full cadence would cost. The ceilings are not reset — the same preparation budget carries.
 */
export function nextRefreshAt(opts: { scheduledAt?: number | undefined; lastRefreshAt?: number | undefined; cfg: PrepConfig }): number | undefined {
  if (!opts.scheduledAt) return undefined
  const from = opts.lastRefreshAt ?? opts.scheduledAt
  return from + opts.cfg.prepRefreshGraceMs
}
