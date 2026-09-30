/**
 * Endpoints — which Endpoint a turn runs on, when one is Down, and what a turn falls over to.
 *
 * An Endpoint is a named place a model can be called (see `CONTEXT.md`). A Tier lists its Candidates in the order
 * they are tried; this module filters that order by policy (`enabled`) and by health, and hands the caller a chain
 * to walk. Health is passive plus a probe and lives only in memory: after a restart every Endpoint is presumed
 * healthy and the first turn discovers the truth (see `docs/adr/0002-turn-level-candidate-failover.md`).
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { endpointPolicy, endpointRoutes, type Config, type EndpointPolicy, type ModelRoute, type ModelTier, type ResolvedModels } from './config.ts'
import type { BackendDirectory } from './backends.ts'
import { Allowances, type AllowanceHost, type AllowanceReason, type ScheduleWindow } from './allowance.ts'

/** One Endpoint's health, as this process currently believes it. */
export interface EndpointHealth {
  route: string
  down: boolean
  /** When the current state began. */
  since: number
  /** Qualifying failures since the last success. */
  failures: number
  /** Successful probes since the Endpoint went Down. */
  successes: number
  lastError?: string
}

/**
 * Why an Endpoint may or may not take a turn now. `down` is broken and gets probed; `exhausted` and `closed` are
 * an `Allowance` saying "not now" about an Endpoint that works, and are never probed.
 */
export type UsableReason = 'ok' | 'disabled' | 'down' | 'exhausted' | 'closed'

/** Why a failure did or did not count against an Endpoint. */
export type FailureVerdict = 'immediate' | 'counts' | 'ignored'

/** What the host must provide: the config, the resolved tiers, and an audit sink. */
export interface EndpointHost {
  readonly config: Config
  readonly models: ResolvedModels
  record(type: string, actor: string, payload: Record<string, unknown>): unknown
  readonly logger: Context['logger']
  /** Input plus output tokens booked to one Endpoint since a moment: what a Window total is measured against. */
  tokensSince?(route: string, since: number): number
}

/**
 * Failures that say something about the Endpoint rather than about one request: a refused or unresolvable host,
 * a gateway error, a missing credential, an evicted model, a vLLM engine that died (`EngineCore encountered an
 * issue`, after which its gateway answers every request with a bare `400 status code (no body)` — on 2026-09-28 that
 * failed four stages while the Endpoint stayed in selection). A stream idle timeout is deliberately absent — a local
 * 27B model thinks for minutes before its first token, and parking the only local Endpoint over that would be wrong.
 */
const ENDPOINT_FAILURE = /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|connect(ion)? (refused|error)|\b(429|500|502|503|504)\b|bad gateway|service unavailable|gateway timeout|model is unloaded|no models loaded|failed to load model|engine protocol startup|EngineCore encountered an issue|EngineDeadError|400 status code \(no body\)/i
const MISSING_CREDENTIAL = /MISSING_CREDENTIAL|missing credential|invalid api key|unauthorized|\b401\b|\b403\b/i
/**
 * Failures a server reports with a 5xx that are about this one request, not about the Endpoint: a local server
 * rejecting its own constrained-decoding output ("does not match the expected peg-native format") and a prompt too
 * long for the model. Counting those parked the only healthy local Endpoint over a request the next one would serve.
 */
const REQUEST_FAULT = /peg-native|does not match the expected|CONTEXT_WINDOW_EXCEEDED|context (window|length) exceeded|too many tokens|maximum context length/i

/** How a failure text counts against an Endpoint. */
export function classifyFailure(error: string | undefined): FailureVerdict {
  if (!error) return 'ignored'
  if (MISSING_CREDENTIAL.test(error)) return 'immediate'
  if (REQUEST_FAULT.test(error)) return 'ignored'
  return ENDPOINT_FAILURE.test(error) ? 'counts' : 'ignored'
}

export class Endpoints {
  private readonly state = new Map<string, EndpointHealth>()
  private probing = false
  /** The Allowances of every Endpoint: which Window is in force and what it still admits. */
  readonly allowances: Allowances

  constructor(private readonly host: EndpointHost, private readonly backends: BackendDirectory, private readonly now: () => number = Date.now) {
    const allowanceHost: AllowanceHost = {
      schedule: route => this.schedule(route),
      tokensSince: (route, since) => this.host.tokensSince?.(route, since) ?? 0,
      record: (type, actor, payload) => this.host.record(type, actor, payload),
      logger: this.host.logger,
    }
    this.allowances = new Allowances(allowanceHost, this.now)
  }

  private get policyConfig(): Pick<Config, 'endpoints' | 'freeProviders'> { return this.host.config }
  private get health(): Config['health'] { return this.host.config.health }

  // -- policy ---------------------------------------------------------------------------
  policy(route: string): EndpointPolicy { return endpointPolicy(this.policyConfig, route) }
  enabled(route: string): boolean { return this.policy(route).enabled }
  isFree(route: string): boolean { return this.policy(route).free }
  /** The `Endpoint schedule` of one route; empty means unrestricted. */
  schedule(route: string): ScheduleWindow[] { return this.policy(route).schedule }
  /**
   * Every Endpoint the console should see: the ones a tier names, the ones policy mentions, and the ones the
   * harness has a provider profile for. The last source matters because a freshly saved endpoint has a profile
   * and nothing else yet — without it the row the human just saved would not be listed at all.
   */
  routes(): string[] {
    const routes = new Set(endpointRoutes(this.policyConfig, this.host.models))
    for (const route of Object.keys(this.backends.profiles())) routes.add(route)
    return [...routes].sort()
  }

  // -- health ---------------------------------------------------------------------------
  private entry(route: string): EndpointHealth {
    let e = this.state.get(route)
    if (!e) { e = { route, down: false, since: this.now(), failures: 0, successes: 0 }; this.state.set(route, e) }
    return e
  }

  /** Health of every Endpoint, for the console. */
  list(): (EndpointHealth & { policy: EndpointPolicy; allowance: ReturnType<Allowances['status']> })[] {
    return this.routes().map(route => ({ ...this.entry(route), policy: this.policy(route), allowance: this.allowances.status(route) }))
  }

  /**
   * Whether an Endpoint may take a turn now: enabled, and either not Down or Down long enough that one request is
   * allowed through. The cooldown is the safety net for a process where probing is off or cannot reach the box.
   *
   * `claim` makes that one request literal: the claimant restarts the cooldown, so a meeting round's parallel turns
   * send one trial at the dead Endpoint rather than all of them. Read-only callers (the console, a display) leave
   * it off and see the same answer without consuming the trial.
   */
  usable(route: string, opts: { claim?: boolean } = {}): boolean { return this.reason(route, opts) === 'ok' }

  /**
   * Why an Endpoint may or may not take a turn now: disabled by policy, Down, or held by its `Allowance` —
   * `closed` for a Window that admits nothing, `exhausted` for one whose token total is spent. A rate is not a
   * reason: reaching it makes a turn wait rather than move, so it never takes an Endpoint out of selection.
   */
  reason(route: string, opts: { claim?: boolean } = {}): UsableReason {
    if (!this.enabled(route)) return 'disabled'
    const e = this.state.get(route)
    if (e?.down) {
      if (this.now() - e.since < this.health.downCooldownMs) return 'down'
      if (opts.claim) e.since = this.now()
    }
    const allowance: AllowanceReason = this.allowances.check(route)
    return allowance === 'ok' ? 'ok' : allowance
  }

  isDown(route: string): boolean { return this.state.get(route)?.down ?? false }

  /** Count one failure against an Endpoint; marks it Down at the threshold, or at once for a missing credential. */
  markFailure(route: string, error: string | undefined): FailureVerdict {
    const verdict = classifyFailure(error)
    if (verdict === 'ignored') return verdict
    const e = this.entry(route)
    e.failures++
    e.successes = 0
    if (error) e.lastError = error
    if (!e.down && (verdict === 'immediate' || e.failures >= this.health.failureThreshold)) {
      e.down = true
      e.since = this.now()
      this.host.logger.warn('companai: endpoint %s is down after %d failure(s): %s', route, e.failures, error ?? 'unknown')
      this.host.record('endpoint/health-changed', 'system', { route, down: true, failures: e.failures, reason: error ?? 'unknown', immediate: verdict === 'immediate' })
    } else if (e.down) {
      e.since = this.now() // a failure while Down restarts the cooldown
    }
    return verdict
  }

  /** Count one success (a completed turn or a passed probe); brings a Down Endpoint back at the threshold. */
  markSuccess(route: string): void {
    const e = this.entry(route)
    e.failures = 0
    if (!e.down) { e.successes = 0; return }
    e.successes++
    if (e.successes >= this.health.successThreshold) {
      e.down = false
      e.since = this.now()
      e.successes = 0
      delete e.lastError
      this.host.logger.info('companai: endpoint %s is back', route)
      this.host.record('endpoint/health-changed', 'system', { route, down: false })
    }
  }

  // -- candidate chains -----------------------------------------------------------------
  /**
   * The tier a route belongs to. The name the caller knows wins, because one route can appear in several tiers —
   * `mistral/mistral-medium-latest` is the head of `large` and the degrade path of `small`, and a large-tier turn
   * must walk large's candidates, not small's. Without a name: the tier whose *head* is this route, else any tier
   * listing it.
   */
  tierOf(route: ModelRoute, tierName?: string): ModelTier | undefined {
    const tiers = this.host.models.tiers
    const named = tierName ? tiers.find(t => t.name === tierName) : undefined
    if (named) return named
    const is = (c: ModelRoute) => c.provider === route.provider && c.model === route.model
    return tiers.find(t => t.candidates[0] && is(t.candidates[0])) ?? tiers.find(t => t.candidates.some(is))
  }

  /**
   * The Candidates a turn may try, in order, starting at the requested route.
   *
   * The requested route comes first when its Endpoint is usable; the rest are that Tier's later Candidates, minus
   * the ones whose Endpoint is disabled or Down. `maxAttempts` caps how far a single turn walks.
   */
  chain(route: ModelRoute, opts: { tier?: string; maxAttempts?: number } = {}): ModelRoute[] {
    const max = opts.maxAttempts ?? 2
    const tier = this.tierOf(route, opts.tier)
    const ordered: ModelRoute[] = []
    const at = tier?.candidates.findIndex(c => c.provider === route.provider && c.model === route.model) ?? -1
    if (at >= 0 && tier) ordered.push(...tier.candidates.slice(at), ...tier.candidates.slice(0, at))
    else ordered.push(route, ...(tier?.candidates ?? []))
    const seen = new Set<string>()
    const out: ModelRoute[] = []
    for (const c of ordered) {
      const key = `${c.provider}/${c.model}`
      if (seen.has(key)) continue
      seen.add(key)
      if (!this.usable(c.provider, { claim: true })) continue
      out.push(c)
      if (out.length >= max) break
    }
    // Nothing usable: keep the requested route so the caller fails with a real provider error, not a silent no-op.
    return out.length ? out : [route]
  }

  /** First usable Candidate of a Tier, for the call sites that start from a Tier rather than from a route. */
  pick(tier: ModelTier): ModelRoute {
    return tier.candidates.find(c => this.usable(c.provider)) ?? tier.candidates[0]!
  }

  // -- probes ---------------------------------------------------------------------------
  /** Probe every Endpoint currently believed Down. Probes never go to an Endpoint believed healthy. */
  async probeDown(): Promise<void> {
    if (this.probing) return
    this.probing = true
    try {
      for (const e of [...this.state.values()].filter(s => s.down)) {
        if (!this.enabled(e.route)) continue
        const result = await this.backends.probe(e.route, this.health.probeTimeoutMs)
        if (result.ok) this.markSuccess(e.route)
        else this.host.logger.debug('companai: probe of endpoint %s failed: %s', e.route, result.error ?? result.status)
      }
    } finally { this.probing = false }
  }

  /** Start the probe loop on a timer context; returns a disposer. */
  startProbes(timer: { setInterval(fn: () => void, ms: number): () => void }): () => void {
    const ms = this.health.probeIntervalMs
    if (!ms) return () => undefined
    return timer.setInterval(() => { void this.probeDown() }, ms)
  }
}
