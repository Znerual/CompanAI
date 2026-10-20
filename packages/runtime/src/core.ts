/**
 * Companai — the `ctx.companai` service: store, config, pricing, model routing, budget metering,
 * artefact publishing, background jobs, and the audit/event fan-out every other module uses.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import {
  ARTEFACT_EXT, DEFAULT_PRICING, artefactContentHash, costUsd, newId, parsePricingYaml, preflightEstimateUsd,
  runPriority, ratingProvenance, type Rating, type Artefact, type ArtefactKind, type ParticipantSnapshot, type Priority, type ProcessRun, type Project, type PricingTable, type Usage, DEFAULT_GATE_TYPES, type GateType, type GateTypePolicy } from '@companai/domain'
import { CompanaiStore, type Job } from '@companai/store'
import { AgentRunner, clampCeiling, isInfrastructureFailure, type AgentSpec, type PersonaAgent, type TurnHooks, type TurnResult, type UsageReport } from './agents.ts'
import { paceRequests } from './admission.ts'
import { CharsPerToken, type AgentCompaction, type CompactionPass, type RouteCalibration } from './compaction.ts'

/** Where the `CharsPerToken` calibration is kept between restarts. */
const CHARS_PER_TOKEN_KEY = 'compaction.chars_per_token'
/** How much of an elided body the summarizing `Direct call` is shown. A summary of the first pages is still a summary. */
const COMPACTION_SUMMARY_INPUT_CHARS = 24_000
import { resolveModels, type Config, type ModelRoute, type ResolvedModels, configSnapshot, LIVE_FIELDS, type LiveConfig } from './config.ts'
import { Backends } from './backends.ts'
import { Endpoints, classifyFailure } from './endpoints.ts'
import { Operators } from './operators.ts'
import type { AllowanceReason } from './allowance.ts'
import { createEmbeddings, type Embeddings } from './embeddings.ts'
import { EventHub, type CompanaiEvent } from './events.ts'
import { DirectLlm } from './llm.ts'
// Caller-input errors speak the runtime's own vocabulary, which the API maps to a status code. The import points
// back at a module that imports this one; it is referenced inside a method body, never while either is evaluating.
import { ProcessError } from './engine.ts'
import { TextStreams } from './textstream.ts'
import { Traces, type TraceContext } from './traces.ts'
import { codeVersion } from './codeversion.ts'
import { Sampler } from './sampler.ts'
import { Specialists } from './specialists.ts'
import { Staffing } from './staffing.ts'
import { Collaboration } from './collaboration.ts'
import { MemoryEngine } from './memory.ts'
import { GuidelineEngine } from './guidelines.ts'
import { SearchEngine } from './search.ts'
import { DreamEngine } from './dream.ts'
import { Timetables } from './timetables.ts'
import { Workspace } from './workspace.ts'
import { Scheduler } from './scheduler.ts'
import { TemplateEngine } from './templates.ts'
import { Catalogue } from './catalogue.ts'
import { Documents } from './documents.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { companai: Companai }
}

/** Where the "this stop was asked for AND was granted" mark lives, so it survives the process that set it. */
const PLANNED_STOP = 'system.planned_stop'
/** How long the store waits for in-flight jobs after the agents are disposed. The launcher force-exits at 5 s after SIGTERM. */
const TEARDOWN_SETTLE_MS = 3_000
const BOOT = 'system.boot'

/** One start of the process: when it began, and when it had been up long enough to be called ready. */
export interface BootRecord { started_at: number; ready_at?: number }

/** Stands in for a promise that has not settled, so a drain can count what finished without awaiting again. */
const UNSETTLED = Symbol('unsettled')

/** What a drain found: how much was in flight, how much of it finished, and what is still going if anything. */
export interface DrainReport {
  waited_for: number
  finished: number
  still_running: number
  /** True when the wait ran out before the work did. The caller decides whether to stop anyway. */
  timed_out: boolean
  running: { id: string; kind: string; title: string; ref: Record<string, unknown> }[]
  /** Runs parked because their work outlasted the wait. They are put back to work by the next boot. */
  parked: string[]
}

export interface Attribution {
  run_id?: string; stage_id?: string; stage_run_id?: string; step_run_id?: string; meeting_id?: string; proposal_id?: string; actor?: string
  /** The Attempt a judging turn is about. Never the Attempt it belongs to — see `Trace.judges_stage_run_id`. */
  judges_stage_run_id?: string
  /** Booked project; derived from the run or meeting when absent, else the default-booking Leitprojekt. */
  project_id?: string
}

export interface ResolvedPaths { templatesDir: string; projectsDir: string; rootDir: string; dataDir: string; dbPath: string; tracesDir: string; artefactsDir: string; processesDir: string; guidelinesDir: string; specialistsDir: string; pricingPath: string; uiDist: string; workspaceDir: string }

export class BudgetExceededError extends Error {
  constructor(message: string, readonly details: Record<string, unknown>) { super(message); this.name = 'BudgetExceededError' }
}

/**
 * A run reached its `Usage cap`, or the `Stage split` in force. Distinct from `BudgetExceededError` because the two
 * are raised differently: adding dollars to a run that never lacked dollars would leave it exactly as stuck.
 */
export class UsageExceededError extends Error {
  constructor(message: string, readonly details: { scope: 'run' | 'stage'; stage_id?: string; used_tokens: number; cap_tokens: number } & Record<string, unknown>) { super(message); this.name = 'UsageExceededError' }
}

export interface JobTrace {
  /** Streamed assistant text per agent label. */
  streams: Record<string, string>
  events: { ts: number; label: string; kind: 'tool' | 'result'; name: string; detail: string }[]
  sessions: Record<string, string>
  started_at: number
}

/** One Endpoint as the console reads it: health, policy flags, and what its `Allowance` admits right now. */
export interface EndpointStatus {
  healthy: boolean; down: boolean; since: number; failures: number; last_error?: string
  enabled: boolean; free: boolean
  allowance: { reason: AllowanceReason; window?: string; index?: number; openedAt?: number; rate: number; total: number; used: number }
}

export class Companai extends Service {
  /** Gate-type policy: domain defaults overridden by config `gates`. */
  get gateTypes(): Record<GateType, GateTypePolicy> {
    const out = { ...DEFAULT_GATE_TYPES } as Record<GateType, GateTypePolicy>
    for (const [k, v] of Object.entries(this.config.gates ?? {})) if (k in out) out[k as GateType] = { jury: v.jury.length ? v.jury : out[k as GateType].jury, deciders: v.deciders.length ? v.deciders : out[k as GateType].deciders, risk: (v.risk as GateTypePolicy['risk']) || out[k as GateType].risk }
    return out
  }
  /** Set by the wiring; the guideline effect uses it to settle meeting deltas. */
  meetings?: { settleDeltas(runId: string, status: 'applied' | 'rejected', actor: string): void }
  readonly paths: ResolvedPaths
  readonly store: CompanaiStore
  readonly hub: EventHub
  readonly llm: DirectLlm
  /** Trace capture: every model call the company makes, kept so it can learn from its own work. */
  readonly traces: Traces
  /** The sampling settings the company puts on a call that names none. */
  readonly sampler: Sampler
  /** Live answer text, taken off the `llm/stream` waterfall and handed to whoever is watching that session. */
  readonly textStreams: TextStreams
  readonly runner: AgentRunner
  readonly embeddings: Embeddings
  readonly specialists: Specialists
  readonly staffing: Staffing
  readonly collaboration: Collaboration
  readonly memory: MemoryEngine
  readonly guidelines: GuidelineEngine
  readonly workspace: Workspace
  readonly scheduler: Scheduler
  readonly templates: TemplateEngine
  readonly catalogue: Catalogue
  readonly search: SearchEngine
  readonly dream: DreamEngine
  readonly timetables: Timetables
  readonly documents: Documents
  pricing: PricingTable
  models: ResolvedModels
  /** The harness side of an Endpoint: its provider profile and its credential. */
  readonly backends: Backends
  /** Endpoint policy, health and the Candidate chain a failing turn walks. */
  readonly endpoints: Endpoints
  /** Who is at the console, and what that person may change (ADR 0017). */
  readonly operators: Operators

  /** The host logger, for the modules that hang off this service (re-embedding, recovery). */
  get logger(): Context['logger'] { return this.ctx.logger }

  /** The plugin's own Config as the Loader validated it: plain fields, plus one stable reference per live field. */
  private readonly live: LiveConfig
  /** The snapshot last handed out, and the references it was read from, so an unchanged read costs one comparison. */
  private currentConfig: Config
  private currentRefs: readonly unknown[]

  /**
   * The configuration as it stands right now.
   *
   * There is no change event to hang off: the harness keeps live fields as references and a committed edit reaches
   * whoever next reads one. So the references are read here, on every access, and the snapshot is rebuilt only when
   * one of them hands back something new — which is cheap, because a reference returns the same frozen object until
   * its value changes. Anything derived from the configuration rather than read out of it is re-derived there, by
   * {@link applyConfig}, at the moment the change is first seen.
   */
  get config(): Config {
    const refs = LIVE_FIELDS.map(field => (this.live[field] as Volatile<unknown>).get())
    if (refs.every((ref, i) => ref === this.currentRefs[i])) return this.currentConfig
    // The references are remembered only once the new configuration was adopted. `applyConfig` resolves the tiers
    // and throws on a configuration that has none — and it is reached from what every call site treats as reading
    // a property. Remembering first would swallow that: the bad configuration would compare equal from then on,
    // never be retried, and the company would go on running the old one with nothing said.
    this.applyConfig(configSnapshot(this.live))
    this.currentRefs = refs
    return this.currentConfig
  }

  constructor(ctx: Context, live: LiveConfig) {
    super(ctx, 'companai')
    this.live = live
    this.currentRefs = LIVE_FIELDS.map(field => (live[field] as Volatile<unknown>).get())
    const config = configSnapshot(live)
    this.currentConfig = config
    this.models = resolveModels(config.models)
    const rootDir = resolve(process.env.COMPANAI_ROOT ?? process.cwd())
    const abs = (p: string) => (isAbsolute(p) ? p : resolve(rootDir, p))
    const dataDir = abs(config.dataDir)
    this.paths = {
      rootDir, dataDir, dbPath: join(dataDir, 'companai.sqlite'), artefactsDir: join(dataDir, 'artefacts'), tracesDir: join(dataDir, 'traces'),
      processesDir: abs(config.processesDir), guidelinesDir: abs(config.guidelinesDir), specialistsDir: abs(config.specialistsDir),
      pricingPath: abs(config.pricingPath), uiDist: abs(config.uiDist), workspaceDir: config.workspaceDir ? abs(config.workspaceDir) : join(dataDir, 'workspace'),
      projectsDir: config.projectsDir ? abs(config.projectsDir) : join(dataDir, 'projects'),
      templatesDir: config.templatesDir ? abs(config.templatesDir) : join(abs(config.guidelinesDir), '..', 'templates'),
    }
    mkdirSync(this.paths.projectsDir, { recursive: true })
    mkdirSync(this.paths.artefactsDir, { recursive: true })
    mkdirSync(this.paths.workspaceDir, { recursive: true })
    this.backends = new Backends()
    this.endpoints = new Endpoints(this, this.backends)
    this.store = new CompanaiStore({ path: this.paths.dbPath, tracesDir: this.paths.tracesDir })
    this.operators = new Operators(this.store, () => this.config.identity)
    this.pricing = existsSync(this.paths.pricingPath) ? parsePricingYaml(readFileSync(this.paths.pricingPath, 'utf8')) : DEFAULT_PRICING
    this.hub = new EventHub(ctx)
    this.llm = new DirectLlm(ctx)
    this.llm.attribute = (attribution, fn) => this.traces.within(this.traceContext({}, attribution), fn)
    // A direct call fails over like an agent turn does, within its own Tier and under the same budget gate
    // (docs/adr/0027-a-direct-call-is-not-an-agent-turn.md). The Tier is the boundary: a cheap call must not become
    // an expensive one by walking into a richer Tier's Candidates.
    this.llm.candidates = tier => {
      const name = (tier === 'utility' ? this.models.utilityTier : this.models.defaultTier).name
      return this.endpoints.chain(this.route(tier), { tier: name, maxAttempts: this.tierCandidateCount(name) })
    }
    this.llm.affordable = (route, attribution, promptChars) => this.affordable(route, attribution, promptChars)
    // Read, never counted: see `DirectLlm.classifyFailure`.
    this.llm.classifyFailure = error => classifyFailure(error)
    this.llm.onRouteEvent = (type, payload) => {
      const from = payload.from as ModelRoute | undefined
      const to = payload.to as ModelRoute | undefined
      this.record(`endpoint/${type}`, 'system', {
        ...payload, direct: true,
        ...(from && to ? { free_to_paid: this.endpoints.isFree(from.provider) && !this.endpoints.isFree(to.provider) } : {}),
      })
    }
    // A sampler the company chose rather than one the server happened to hold that day: what a Trace records as
    // pinned. Only the direct calls can be pinned from here (see `DirectLlm.temperature`).
    if (config.agents.temperature !== undefined) this.llm.temperature = config.agents.temperature
    // Every model call the company makes is traced at the one waterfall they all pass through (ADR 0013), and
    // answered under the sampler the company chose rather than whatever its endpoint held that day.
    // Read once, here, rather than on the first Trace: it shells out to git, and the first Trace is written in the
    // `finally` of a live stream.
    ctx.logger.info('companai build %s', codeVersion() ?? 'unknown')
    this.traces = new Traces(ctx, this.store)
    // Every response is booked where it is captured: one waterfall, one row, and a Trace that joins to it by
    // construction (ADR 0013). Reading `assistant/message` instead missed every response the agent loop never
    // accepted as a message — a turn cut off at `max-tokens`, or a wrap-up — which on the box was every Trace
    // whose `finish` was not `tool-calls`.
    this.traces.meter = (report, attribution) => this.meter({
      provider: report.provider, model: report.model, sessionId: report.sessionId,
      usage: { inputTokens: report.usage.input_tokens, outputTokens: report.usage.output_tokens, cacheReadTokens: report.usage.cache_read_tokens, cacheWriteTokens: report.usage.cache_write_tokens },
    }, attribution)
    ctx.effect(() => this.traces.install(), 'companai: trace capture')
    this.sampler = new Sampler(ctx, () => ({
      ...(this.config.agents.temperature !== undefined ? { temperature: this.config.agents.temperature } : {}),
      ...(this.config.agents.topP !== undefined ? { top_p: this.config.agents.topP } : {}),
      ...(this.config.agents.topK !== undefined ? { top_k: this.config.agents.topK } : {}),
      ...(this.config.agents.seed !== undefined ? { seed: this.config.agents.seed } : {}),
    }))
    ctx.effect(() => this.sampler.install(), 'companai: the sampler the company chose')
    this.embeddings = createEmbeddings(ctx, config.embeddings)
    this.specialists = new Specialists(this.store, this.embeddings, { specialistsDir: this.paths.specialistsDir, guidelinesDir: this.paths.guidelinesDir })
    this.specialists.audit = (type, actor, payload, ref) => this.record(type, actor, payload, ref)
    this.specialists.tiers = this.models.tiers
    this.specialists.syncTiers()
    this.staffing = new Staffing(ctx, this)
    this.collaboration = new Collaboration(ctx, this)
    this.memory = new MemoryEngine(ctx, this)
    this.guidelines = new GuidelineEngine(ctx, this)
    this.workspace = new Workspace(ctx, this)
    this.catalogue = new Catalogue(this)
    this.search = new SearchEngine(ctx, this)
    this.dream = new DreamEngine(ctx, this)
    this.timetables = new Timetables(ctx, this)
    this.documents = new Documents(ctx)
    this.scheduler = new Scheduler(ctx, this)
    this.templates = new TemplateEngine(ctx, this)
    this.specialists.guidelineSource = this.guidelines
    this.textStreams = new TextStreams(ctx)
    ctx.effect(() => this.textStreams.install(), 'companai: live answer text')
    this.runner = new AgentRunner(ctx, { maxTokens: config.agents.maxTokens, stepTimeoutMs: config.agents.stepTimeoutMs, maxToolCallsPerTurn: config.agents.maxToolCallsPerTurn, cwd: this.paths.workspaceDir, temperature: config.agents.temperature, topP: config.agents.topP, topK: config.agents.topK, seed: config.agents.seed, maxConcurrentPerProvider: config.agents.maxConcurrentPerProvider, workerConcurrentPerProvider: config.agents.workerConcurrentPerProvider, backgroundFloorMs: config.agents.backgroundFloorMs }, this.textStreams)
    // Every model request passes its Endpoint's Allowance: the Window's rate makes a request wait, the Window's
    // total takes the Endpoint out of candidate selection (docs/adr/0006-endpoint-allowances.md). The rate is
    // claimed per request rather than per turn, because a turn is not a unit the provider bills in — see
    // `admission.ts` and ADR 0032.
    paceRequests(ctx, this.endpoints.allowances, () => this.config.agents.maxTokens)
    ctx.effect(() => () => this.teardown(), 'companai: close store')
    ctx.logger.info('companai ready — db %s, embeddings %s, roles %s', this.paths.dbPath, this.embeddings.describe(), this.specialists.listRoles().map(r => r.role).join(','))
  }

  /**
   * Adopt a changed `companai` settings section. Live fields (Tiers and Candidates, Endpoint policy, health,
   * budget, autonomy, timeouts, gates and roles) bind at the next turn; the fields resolved once at construction
   * — the paths, the store, the embeddings provider — keep what they booted with and are labelled `restart` in
   * the console.
   */
  applyConfig(next: Config): void {
    const before = JSON.stringify(this.models.tiers)
    const models = resolveModels(next.models) // may throw; nothing is adopted until it does not
    this.currentConfig = next
    this.models = models
    if (JSON.stringify(this.models.tiers) !== before) {
      this.specialists.tiers = this.models.tiers
      this.specialists.syncTiers()
    }
    this.runner.configure({ maxTokens: next.agents.maxTokens, stepTimeoutMs: next.agents.stepTimeoutMs,
      // Passed unconditionally, including as `undefined`: `configure` merges, so a conditional spread would leave a
      // temperature pinned forever once set, while the `Sampler` (which reads its thunk fresh) stopped pinning.
      temperature: next.agents.temperature, topP: next.agents.topP, topK: next.agents.topK, seed: next.agents.seed, maxConcurrentPerProvider: next.agents.maxConcurrentPerProvider, workerConcurrentPerProvider: next.agents.workerConcurrentPerProvider, backgroundFloorMs: next.agents.backgroundFloorMs })
    this.ctx.logger.info('companai: settings applied — tiers %s', this.models.tiers.map(t => `${t.name}=${t.candidates.map(c => `${c.provider}/${c.model}`).join('|')}`).join(', '))
  }

  // -- audit + events -----------------------------------------------------------------
  /** Durable event: written to the audit chain, then fanned out to Cordis + UI subscribers. */
  record(type: string, actor: string, payload: Record<string, unknown>, ref?: { kind: string; id: string }, sessionId?: string): CompanaiEvent {
    const ev = this.store.audit.append({ type, actor, payload, ...(ref ? { ref_kind: ref.kind, ref_id: ref.id } : {}), ...(sessionId ? { session_id: sessionId } : {}) })
    const project = this.projectOf(payload, ref)
    return this.hub.publish({ type, actor, payload, ...(ref ? { ref_kind: ref.kind, ref_id: ref.id } : {}), ...(sessionId ? { session_id: sessionId } : {}), ...(project ? { project_id: project } : {}), seq: ev.seq })
  }

  /**
   * Which project an event is about, where that is cheap to know. The stream is never filtered by it — a console
   * uses it to skip a refresh it does not need, and an event with no project simply refreshes everything (ADR 0019).
   */
  private projectOf(payload: Record<string, unknown>, ref?: { kind: string; id: string }): string | undefined {
    const direct = payload.project_id
    if (typeof direct === 'string' && direct) return direct
    if (ref?.kind === 'project') return ref.id
    // `get` parses, and a row written by an older schema throws rather than returning undefined. Every durable event
    // goes through here, so a single drifted run would otherwise turn `job/failed` into a 500. A tag is a nicety.
    try {
      if (ref?.kind === 'run') return this.store.runs.get(ref.id)?.project_id
      if (ref?.kind === 'meeting') { const m = this.store.meetings.get(ref.id); return m?.project_id ?? (m?.linked_run_id ? this.store.runs.get(m.linked_run_id)?.project_id : undefined) }
    } catch { return undefined }
    return undefined
  }
  /** Ephemeral event (stream deltas, progress): UI only, no audit row. */
  emitEphemeral(type: string, actor: string, payload: Record<string, unknown>, ref?: { kind: string; id: string }): void {
    this.hub.publish({ type, actor, payload, ephemeral: true, ...(ref ? { ref_kind: ref.kind, ref_id: ref.id } : {}) })
  }

  // -- model routing ------------------------------------------------------------------
  /** The route a plain (`primary`) or cheap (`utility`) call runs on: the first usable Candidate of that tier. */
  route(kind: 'primary' | 'utility' = 'primary'): ModelRoute {
    const tier = kind === 'utility' ? this.models.utilityTier : this.models.defaultTier
    const explicit = kind === 'utility' ? this.models.utility : this.models.primary
    if (explicit && this.endpoints.usable(explicit.provider)) return explicit
    return this.endpoints.pick(tier)
  }
  /** How far a direct call may walk: every Candidate the Tier has, and not one beyond it. */
  private tierCandidateCount(tier: string): number {
    return this.models.tiers.find(t => t.name === tier)?.candidates.length ?? 1
  }
  isHealthy(endpoint: string): boolean { return this.endpoints.usable(endpoint) }
  /** Input plus output tokens booked to one Endpoint since a moment: what an `Allowance`'s Window total is measured against. */
  tokensSince(route: string, since: number): number { return this.store.ledger.tokensByProvider(route, since) }
  /** One Endpoint as the console reads it: its health, its policy flags, and what its `Allowance` admits now. */
  providerHealth(): Record<string, EndpointStatus> {
    const out: Record<string, EndpointStatus> = {}
    for (const e of this.endpoints.list()) {
      out[e.route] = { healthy: !e.down, down: e.down, since: e.since, failures: e.failures, ...(e.lastError ? { last_error: e.lastError } : {}), enabled: e.policy.enabled, free: e.policy.free, allowance: e.allowance }
    }
    return out
  }

  /**
   * Whether a paid Candidate may take this turn: a free Endpoint always may; a paid one only while the run's
   * remaining cap (and the global cap) still covers a worst-case estimate for the prompt at hand. Crossing from a
   * free Endpoint to a paid one is allowed, but never silently past a cap (`docs/adr/0002-turn-level-candidate-failover.md`).
   */
  affordable(route: ModelRoute, attribution: Attribution, promptChars: number): { ok: true } | { ok: false; reason: string } {
    if (this.endpoints.isFree(route.provider)) return { ok: true }
    const worst = preflightEstimateUsd(this.pricing, route.provider, route.model, 1, promptChars)
    const global = this.config.budget.globalCapUsd
    if (global !== undefined && this.store.ledger.total() + worst > global) return { ok: false, reason: `global cap $${global.toFixed(2)} would be exceeded by an estimated $${worst.toFixed(2)}` }
    // A turn outside a run (a meeting round, a jury question, a memory review) has no cap of its own. Bounding it
    // by the default run cap keeps a long meeting during a local outage from billing without limit.
    const remaining = attribution.run_id ? this.runCap(attribution.run_id) - this.runSpend(attribution.run_id) : this.config.budget.defaultRunCapUsd
    const where = attribution.run_id ? `run ${attribution.run_id}` : 'a turn outside a run (bounded by budget.defaultRunCapUsd)'
    if (worst > remaining) return { ok: false, reason: `${where} has $${remaining.toFixed(2)} left, an estimated $${worst.toFixed(2)} needed` }
    return { ok: true }
  }

  /**
   * Run a one-shot specialist agent with metering and Candidate failover: a turn that fails before producing
   * anything (credentials, connectivity) counts against its Endpoint and restarts on the Tier's next Candidate.
   * A turn walks at most two Candidates, and a paid Candidate is taken only while the budget covers it.
   */
  async runAgent(spec: Omit<AgentSpec, 'onUsage' | 'onIncident' | 'onSession' | 'onWrapUp'>, prompt: string, attribution: Attribution, hooks: TurnHooks = {}): Promise<TurnResult> {
    // A turn's model calls are made deep inside the agent loop, where nothing knows whose work they are. Running
    // the whole turn in the trace context is what lets a Trace carry the same keys as the ledger row beside it.
    //
    // One object, used both as the scope here and as the session's binding below. Two would be worse than
    // redundant: the context carries what happened to the turn while it ran and the counter that orders its
    // calls, so a loop call placed by session and a direct call placed by this scope would count from 0
    // independently and two calls of one turn would claim the same place in it.
    const context = this.traceContext(spec, attribution)
    return this.traces.within(context, () => this.runAgentTraced(spec, prompt, attribution, hooks, context))
  }

  /**
   * Whose work a turn is, in the words a `Trace` stores it in. The project is resolved here rather than copied from
   * the attribution, because `Attribution.project_id` is the field a caller may leave out and the booking rule fills
   * in — which is what the ledger does at `book`. Capture used to write the raw field, so every turn that did not
   * name its project (every persona turn does not) wrote a Trace with no project on it, and a `TraceExport` selected
   * by project returned nothing. One rule, `bookingProject`, now answers for both, so a Trace and the ledger rows
   * beside it always agree about whose work it was.
   */
  traceContext(spec: { tier?: string; priority?: Priority; label?: string }, attribution: Attribution): TraceContext {
    const persona = attribution.actor?.includes(':') ? this.store.personas.get(attribution.actor) : undefined
    const project = this.bookingProject(attribution)
    return {
      ...strip(attribution),
      ...(project ? { project_id: project } : {}),
      ...(spec.tier ?? persona?.tier ? { tier: (spec.tier ?? persona?.tier)! } : {}),
      ...(spec.priority ? { priority: spec.priority } : {}),
      ...(persona?.role ? { role: persona.role } : {}),
      ...(persona?.guideline_hash ? { guidelines_version: persona.guideline_hash } : {}),
    }
  }

  /**
   * What each model really does with characters, learned from what it reported and kept across restarts: without
   * it every estimate is the same flat four-to-one, which is wrong in both directions depending on the model.
   */
  private charsPerTokenMemo?: CharsPerToken
  private get charsPerToken(): CharsPerToken {
    // Built on first use rather than as a field: a field initializer runs before the constructor opens the store.
    this.charsPerTokenMemo ??= new CharsPerToken(
      () => this.store.kvGet<Record<string, RouteCalibration>>(CHARS_PER_TOKEN_KEY),
      all => this.store.kvSet(CHARS_PER_TOKEN_KEY, all),
    )
    return this.charsPerTokenMemo
  }

  private async runAgentTraced(spec: Omit<AgentSpec, 'onUsage' | 'onIncident' | 'onSession' | 'onWrapUp'>, prompt: string, attribution: Attribution, hooks: TurnHooks = {}, context: TraceContext = this.traceContext(spec, attribution)): Promise<TurnResult> {
    const ref = attribution.run_id ? { kind: 'run', id: attribution.run_id } : attribution.meeting_id ? { kind: 'meeting', id: attribution.meeting_id } : undefined
    const attempt = async (route: ModelRoute): Promise<TurnResult> => {
      const bound: string[] = []
      // The context is one object per turn and it is mutated as the turn goes: an answer written after the tools
      // closed carries the wrap-up, the ones written before it do not.
      const result = await this.runner.runOnce({
        ...spec, route,
        onSession: id => { bound.push(id); this.traces.bind(id, context) },
        // Chained, never replaced: the engine passes its own `onCeilingRaise` to carry the raise into the stage,
        // and spreading `...spec` above means a plain assignment here would quietly drop it.
        onWrapUp: reason => { context.wrap_up = reason },
        onCeilingRaise: (maxTokens, reason) => { context.ceiling_raised = true; spec.onCeilingRaise?.(maxTokens, reason) },
        maxTokens: spec.maxTokens ?? this.maxTokensFor(route), ...(this.contextWindowFor(route) !== undefined ? { contextWindow: this.contextWindowFor(route)! } : {}), wrapUp: this.wrapUp,
        answerSoftFraction: this.config.agents.answerSoftFraction, ceilingLimit: this.ceilingLimitFor(route, spec.maxTokens ?? this.maxTokensFor(route)),
        compaction: this.compactionFor(route, attribution, () => context, ref),
        onIncident: i => {
          this.ctx.logger.warn('companai agent %s [%s] %s: %s', spec.label, i.sessionId.slice(0, 8), i.kind, i.detail)
          this.emitEphemeral(`agent/${i.kind}`, attribution.actor ?? 'agent', { label: spec.label, session_id: i.sessionId, detail: i.detail, route }, ref)
        },
      }, prompt, hooks)
      for (const id of bound) this.traces.release(id)
      if (result.error) this.record('agent/turn-failed', attribution.actor ?? 'agent', { label: spec.label, error: result.error, retries: result.retries, route, turn_end: result.turnEnd }, ref, result.sessionId)
      return result
    }
    const chain = this.endpoints.chain(spec.route, { ...(spec.tier ? { tier: spec.tier } : {}) })
    // The *first* Candidate is budget-checked like every other one. Skipping this is how a run with nothing left
    // would still spend: with the local Endpoint down, the first Candidate a chain offers is already the paid one,
    // and the stage preflight priced the persona's free local route.
    let from: ModelRoute | undefined
    let declined = ''
    for (const c of chain) {
      const afford = this.affordable(c, attribution, prompt.length)
      if (afford.ok) { from = c; break }
      declined = afford.reason
      this.record('endpoint/declined', 'system', { route: c, label: spec.label, reason: afford.reason }, ref)
    }
    if (!from) throw new BudgetExceededError(`no affordable endpoint for ${spec.label}: ${declined}`, { label: spec.label, chain, reason: declined, ...strip(attribution) })
    let result = await attempt(from)
    let counted = false
    for (const next of chain.slice(chain.indexOf(from) + 1)) {
      if (!isInfrastructureFailure(result)) break
      // Only a failure that says something about the Endpoint is worth another Candidate: a rejected prompt would
      // be rejected there too, and the turn would be paid for twice.
      if (this.endpoints.markFailure(from.provider, result.error) === 'ignored') break
      counted = true
      const afford = this.affordable(next, attribution, prompt.length)
      if (!afford.ok) {
        this.record('endpoint/failover-declined', 'system', { from, to: next, label: spec.label, reason: afford.reason, error: result.error ?? null }, ref)
        break
      }
      this.record('endpoint/failover', 'system', { from, to: next, label: spec.label, error: result.error ?? null, free_to_paid: this.endpoints.isFree(from.provider) && !this.endpoints.isFree(next.provider) }, ref)
      // Everything the restarted turn writes was written on a different Candidate than the stage was staffed on.
      // The rest is forgotten: the new session has its own context window and its own ceiling, so a watchdog that
      // closed the tools of the attempt we threw away says nothing about this one.
      delete context.wrap_up
      delete context.ceiling_raised
      delete context.compacted
      delete context.compaction_elided
      delete context.compaction_chars_freed
      delete context.compaction_summarized
      context.failover = true
      result = await attempt(next)
      from = next
      counted = false
    }
    // One failed turn is one failure: without the flag the loop's count and this one would both land on the same
    // route, and a single hiccup would reach the two-strike threshold on its own.
    if (isInfrastructureFailure(result)) { if (!counted) this.endpoints.markFailure(from.provider, result.error) }
    else if (!result.error) this.endpoints.markSuccess(from.provider)
    return result
  }

  /**
   * Create a persistent specialist agent (meetings) on a usable Candidate. A turn that failed before producing
   * anything restarts on the Tier's next Candidate by recreating the agent there — a session's route is bound for
   * its life, so switching model means a new session.
   */
  async createPersistentAgent(spec: Omit<AgentSpec, 'onUsage' | 'onIncident' | 'onSession' | 'onWrapUp' | 'route'> & { route?: ModelRoute }, attribution: Attribution): Promise<PersonaAgent> {
    // A meeting agent lives for many rounds on one session, so the keys it is bound to are one object that is
    // reset at the start of every turn: a watchdog that closed the tools in round three is not true of round four.
    let turn = this.traceContext(spec, attribution)
    const ref = attribution.meeting_id ? { kind: 'meeting', id: attribution.meeting_id } : attribution.run_id ? { kind: 'run', id: attribution.run_id } : undefined
    const make = (route: ModelRoute) => this.runner.create({
      ...spec, route, maxTokens: spec.maxTokens ?? this.maxTokensFor(route), ...(this.contextWindowFor(route) !== undefined ? { contextWindow: this.contextWindowFor(route)! } : {}), wrapUp: this.wrapUp,
      answerSoftFraction: this.config.agents.answerSoftFraction, ceilingLimit: this.ceilingLimitFor(route, spec.maxTokens ?? this.maxTokensFor(route)),
      // A meeting agent lives for many rounds on one session, so `turn` is reassigned per round: the pass reads
      // whichever keys object is current rather than the one this agent was created with.
      compaction: this.compactionFor(route, attribution, () => turn, ref),
      onSession: id => this.traces.bind(id, turn),
      onWrapUp: reason => { turn.wrap_up = reason },
      onCeilingRaise: (maxTokens, reason) => { turn.ceiling_raised = true; spec.onCeilingRaise?.(maxTokens, reason) },
      onIncident: i => { this.ctx.logger.warn('companai agent %s [%s] %s: %s', spec.label, i.sessionId.slice(0, 8), i.kind, i.detail); this.emitEphemeral(`agent/${i.kind}`, attribution.actor ?? 'agent', { label: spec.label, session_id: i.sessionId, detail: i.detail, route }, ref) },
    })
    // A route from a role file or a human-chosen model may belong to no tier at all; when its own Endpoint cannot
    // take the turn, the default tier answers rather than the meeting failing every round.
    const wanted = spec.route ? this.endpoints.chain(spec.route, { ...(spec.tier ? { tier: spec.tier } : {}) })[0]! : this.route()
    let route = this.endpoints.usable(wanted.provider) ? wanted : this.route()
    let agent = await make(route)
    const core = this
    const wrapped: PersonaAgent = {
      get sessionId() { return agent.sessionId }, get agent() { return agent.agent }, get route() { return agent.route },
      async send(prompt, hooks) {
        // A fresh object per turn, and the same one the session is bound to, so a flag set mid-turn reaches this
        // turn's answers and no later one.
        turn = core.traceContext(spec, attribution)
        core.traces.bind(agent.sessionId, turn)
        let result = await core.traces.within(turn, () => agent.send(prompt, hooks))
        if (isInfrastructureFailure(result) && core.endpoints.markFailure(route.provider, result.error) !== 'ignored') {
          const next = core.endpoints.chain(route, { ...(spec.tier ? { tier: spec.tier } : {}) }).find(c => c.provider !== route.provider || c.model !== route.model)
          const afford: { ok: true } | { ok: false; reason: string } = next ? core.affordable(next, attribution, prompt.length) : { ok: false, reason: 'no other candidate in this tier is usable' }
          if (next && afford.ok) {
            core.record('endpoint/failover', 'system', { from: route, to: next, label: spec.label, error: result.error ?? null, persistent: true, free_to_paid: core.endpoints.isFree(route.provider) && !core.endpoints.isFree(next.provider) }, ref)
            const old = agent
            route = next
            agent = await make(route)
            await old.dispose().catch(() => undefined)
            core.traces.release(old.sessionId)
            // A new session on a new Candidate: the turn starts again, and only the failover is true of it.
            turn = { ...core.traceContext(spec, attribution), failover: true }
            core.traces.bind(agent.sessionId, turn)
            result = await core.traces.within(turn, () => agent.send(prompt, hooks))
            if (isInfrastructureFailure(result)) core.endpoints.markFailure(route.provider, result.error)
            else if (!result.error) core.endpoints.markSuccess(route.provider)
          } else if (next && !afford.ok) {
            core.record('endpoint/failover-declined', 'system', { from: route, to: next, label: spec.label, reason: afford.reason, error: result.error ?? null, persistent: true }, ref)
          }
        } else if (!result.error) core.endpoints.markSuccess(route.provider)
        if (result.error) core.record('agent/turn-failed', attribution.actor ?? 'agent', { label: spec.label, error: result.error, retries: result.retries, route, turn_end: result.turnEnd }, ref, result.sessionId)
        return result
      },
      inject: text => agent.inject(text), cancel: reason => agent.cancel(reason),
      // A disposed agent's keys go with it, or the map grows for the life of the process.
      dispose: async () => { core.traces.release(agent.sessionId); await agent.dispose() },
    }
    return wrapped
  }

  // -- budget ---------------------------------------------------------------------------
  meter(report: UsageReport, attribution: Attribution): number {
    const u: Usage = { input_tokens: report.usage.inputTokens, output_tokens: report.usage.outputTokens, cache_read_tokens: report.usage.cacheReadTokens ?? 0, cache_write_tokens: report.usage.cacheWriteTokens ?? 0 }
    const cost = this.isFree(report.provider) ? 0 : costUsd(this.pricing, report.provider, report.model, u)
    const booked = { ...strip(attribution), ...(this.bookingProject(attribution) ? { project_id: this.bookingProject(attribution)! } : {}) }
    this.store.ledger.add({ kind: 'actual', provider: report.provider, model: report.model, ...u, cache_read_tokens: u.cache_read_tokens ?? 0, cache_write_tokens: u.cache_write_tokens ?? 0, cost_usd: cost, agent_session_id: report.sessionId, ...booked })
    this.emitEphemeral('budget/usage', attribution.actor ?? 'agent', { ...booked, provider: report.provider, model: report.model, ...u, cost_usd: cost, session_id: report.sessionId })
    return cost
  }
  /**
   * Record what a person said about the work: which of two artefacts was better, or that one was good on its own.
   * A Rating never changes a `Gate` and never moves a run — the gate already said whether the work may go on.
   * What it adds is an ordering a preference dataset can use, and, in `provenance`, whether a person said it.
   */
  rate(input: { preferred_id: string; rejected_id?: string; reason?: string; rated_by?: string }): Rating {
    const preferred = this.store.artefacts.require(input.preferred_id)
    if (input.rejected_id) {
      const rejected = this.store.artefacts.require(input.rejected_id)
      if (rejected.id === preferred.id) throw new ProcessError('an artefact cannot be preferred over itself', 'BAD_REQUEST')
    }
    const ratedBy = input.rated_by ?? 'human'
    const rating: Rating = {
      id: newId('rate'), preferred_id: preferred.id, reason: input.reason ?? '',
      rated_by: ratedBy, provenance: ratingProvenance(ratedBy), created_at: Date.now(),
      ...(input.rejected_id ? { rejected_id: input.rejected_id } : {}),
      ...(preferred.run_id ? { run_id: preferred.run_id } : {}),
      ...(preferred.stage_id ? { stage_id: preferred.stage_id } : {}),
      ...(preferred.project_id ? { project_id: preferred.project_id } : {}),
    }
    this.store.ratings.put(rating)
    this.record('artefact/rated', ratedBy, { preferred_id: rating.preferred_id, rejected_id: rating.rejected_id ?? null, provenance: rating.provenance, reason: rating.reason }, { kind: 'artefact', id: preferred.id })
    return rating
  }

  /**
   * Where a ledger entry is booked: the run's project, else the meeting's, else the persona's own project, else the
   * Leitprojekt flagged `default_booking` — the timesheet rule that unassignable hours go to the Leitprojekt.
   */
  bookingProject(attribution: Attribution): string | undefined {
    if (attribution.project_id) return attribution.project_id
    if (attribution.run_id) { const r = this.store.runs.get(attribution.run_id); if (r?.project_id) return r.project_id }
    if (attribution.meeting_id) { const m = this.store.meetings.get(attribution.meeting_id); if (m?.project_id) return m.project_id }
    if (attribution.actor?.includes(':')) { const inst = this.store.personas.get(attribution.actor); if (inst && inst.project_id !== 'company') return inst.project_id }
    return this.defaultBookingProject()?.id
  }
  defaultBookingProject(): Project | undefined { return this.store.projects.list().find(p => p.kind === 'leit' && p.default_booking) }
  projectSpend(projectId: string, since?: number): number { return this.store.ledger.sum({ project_id: projectId, ...(since !== undefined ? { since } : {}) }).cost_usd }
  /** Start of the current calendar month (local time), the window of a Leitprojekt's monthly cap. */
  static monthStart(now = Date.now()): number { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), 1).getTime() }
  /** Input+output list price per 1k tokens for a route (0 when unpriced). */
  isFree(endpoint: string): boolean { return this.endpoints.isFree(endpoint) }
  tokenPrice(route: ModelRoute): number { if (this.isFree(route.provider)) return 0; const p = this.pricing.models[`${route.provider}/${route.model}`] ?? this.pricing.models[route.model] ?? this.pricing.default; return p.input_per_1k + p.output_per_1k }
  /**
   * The `Answer ceiling` for a turn on this route: what the model itself can write in one answer, as its `Endpoint`
   * reports it. Nobody staffs this. A human sizing an answer is guessing at a number the Endpoint already knows, and
   * every guess in the safe direction cuts a turn off mid-sentence; what a person sizes instead is the work, with a
   * `Usage cap` (`docs/adr/0016-a-usage-cap-bounds-the-work-the-endpoint-bounds-the-answer.md`). The configured
   * number is the fallback for an Endpoint that reports nothing at all.
   */
  maxTokensFor(route: ModelRoute): number {
    // Deliberately not `ceilingCapFor`: that falls back to the context window, which is the right *clamp* (a request
    // above it is refused) and the wrong ceiling. An Endpoint that reports a context length and no output maximum —
    // Ollama, LM Studio, an OpenRouter row with no `max_completion_tokens` — would otherwise have every turn ask to
    // write the whole window, which some providers refuse outright and which reserves the window per turn against
    // the Endpoint's `Allowance`. Where the model's own output maximum is unknown, the configured fallback stands.
    return this.modelProfile(route)?.maxTokens ?? this.config.agents.maxTokens
  }
  /** The model behind a route, as its Endpoint describes it. */
  private modelProfile(route: ModelRoute): { maxTokens?: number; contextWindow?: number } | undefined {
    return this.backends.profile(route.provider)?.models.find(m => m.id === route.model)
  }
  /**
   * An `Answer ceiling` this route will accept. Everything that sets a ceiling goes through here — the company
   * default, a stage definition, a run override typed in the console, an autonomy raise — because a number above
   * what the model can write is a 400 from the Endpoint, not a wider answer.
   */
  clampCeiling(route: ModelRoute, wanted: number): number { return clampCeiling(wanted, this.modelProfile(route)) }
  /** What the model can write in one answer, where its Endpoint says so: the bound every ceiling is held to. */
  ceilingCapFor(route: ModelRoute): number | undefined {
    const model = this.modelProfile(route)
    return model?.maxTokens ?? model?.contextWindow
  }
  /**
   * How wide the model behind a route is, as its Endpoint reported it. Unknown is not guessed: without a number the
   * turn watchdog keeps the tools open and only the wall clock bounds the step, which is what happened before this
   * existed.
   */
  /**
   * The highest `Answer ceiling` a persona may raise itself to on this route: a multiple of what it was staffed with,
   * never past what the model can write in one answer (as its Endpoint reports it). A persona staffed at the model's
   * own maximum cannot raise anything, and is told to write in parts instead.
   */
  ceilingLimitFor(route: ModelRoute, staffed: number): number {
    // What the model itself can write is the real bound; without a reported number, the multiple is.
    return Math.max(staffed, this.clampCeiling(route, staffed * this.config.agents.answerCeilingRaiseMax))
  }

  /**
   * `Compaction` for one turn: the settings, this route's own chars-per-token, the summarizer, and where a pass is
   * written down. The keys object is the turn's `Trace` context, so an answer written after a pass carries that
   * fact and the ones written before it do not — the same rule the `Wrap-up` follows.
   */
  private compactionFor(route: ModelRoute, attribution: Attribution, keys: () => TraceContext, ref?: { kind: string; id: string }): AgentCompaction {
    const key = CharsPerToken.key(route.provider, route.model)
    // The two fractions are written independently in the settings; `pressure` holds them apart on every read.
    const settings = this.config.agents.compaction
    return {
      settings,
      charsPerToken: () => this.charsPerToken.get(key),
      overheadTokens: () => this.charsPerToken.overhead(key),
      observe: (chars, inputTokens) => this.charsPerToken.observe(key, chars, inputTokens),
      observePrompt: (chars, inputTokens) => this.charsPerToken.observePrompt(key, chars, inputTokens),
      // The utility tier, not the persona's: summarizing text somebody already wrote is the cheapest work there
      // is, and paying the persona's Tier for it makes a long turn subsidize its own bookkeeping. A failure here
      // is caught by the pass, which writes the plain `Stub` instead — compaction must not be able to fail.
      summarize: async (body, tool) => {
        const answer = await this.llm.text('utility',
          'You summarize a tool result that is about to be removed from an agent\'s context, so the agent can tell whether it needs to read part of it back. Two sentences at most. Name what the result contained and the concrete facts in it — numbers, names, file paths, outcomes. Do not editorialize and do not address the agent.',
          `The result came from the tool \`${tool}\`. Summarize it:\n\n${body.slice(0, COMPACTION_SUMMARY_INPUT_CHARS)}`,
          { attribution, maxTokens: 300, temperature: 0, reasoning: 'off', timeoutMs: 60_000 })
        return answer.text.trim() || undefined
      },
      // What the turn's keys say is set when the shortened history actually reaches a request (`onApplied`), not
      // when the pass ran: the request that triggered a pass is the last one built from the full history.
      onApplied: totals => {
        // Read now, not when the agent was created: a meeting agent gets a fresh keys object every round.
        const current = keys()
        current.compacted = true
        current.compaction_elided = (current.compaction_elided ?? 0) + totals.elided
        current.compaction_chars_freed = (current.compaction_chars_freed ?? 0) + totals.chars_freed
        current.compaction_summarized = (current.compaction_summarized ?? 0) + totals.summarized
      },
      onPass: (pass: CompactionPass) => {
        this.record('agent/compacted', attribution.actor ?? 'agent', {
          route, elided: pass.elided, chars_freed: pass.chars_freed, summarized: pass.summarized, reasoning_elided: pass.reasoning_elided,
          refs: pass.refs, exhausted: pass.exhausted, ...strip(attribution),
        }, ref)
      },
    }
  }

  /** When a turn's tools are closed and the result is asked for. */
  private get wrapUp(): { contextFraction: number; timeFraction: number } {
    return { contextFraction: this.config.agents.wrapUpContextFraction, timeFraction: this.config.agents.wrapUpTimeFraction }
  }
  contextWindowFor(route: ModelRoute): number | undefined {
    return this.backends.profile(route.provider)?.models.find(m => m.id === route.model)?.contextWindow
  }
  runSpend(runId: string): number { return this.store.ledger.sum({ run_id: runId }).cost_usd }
  runCap(runId: string): number { return this.store.runs.get(runId)?.budget_cap_usd ?? this.config.budget.defaultRunCapUsd }

  // -- Usage caps -----------------------------------------------------------------------
  /** `Usage` booked to a run: every turn that carries it — steps, workers, jury votes, gate assessments. */
  runUsage(runId: string): number { return this.store.ledger.sum({ run_id: runId }).usage_tokens }
  /** The run's `Usage cap`, or the company default. 0 means unlimited, as it does in an `Allowance`. */
  runUsageCap(runId: string): number {
    const run = this.store.runs.get(runId)
    return run?.usage_cap_tokens ?? this.config.budget.defaultRunUsageTokens
  }
  /**
   * What the run has left, or `Infinity` when it is unbounded. Read before the *next* turn is admitted rather than
   * reserved in advance: a run overshoots by at most one turn, itself bounded by the `Answer ceiling`, and the
   * pessimistic pre-flight `Spend` takes exists because money commits hard in a way owned hardware does not.
   */
  usageRemaining(runId: string): number {
    const cap = this.runUsageCap(runId)
    return cap <= 0 ? Infinity : cap - this.runUsage(runId)
  }
  /**
   * What a turn of this run is told when the run has nothing left; `undefined` while it has.
   *
   * Every turn that carries a run *counts* against its `Usage cap` — a juror and a worker as much as a step. Only
   * the engine's own step turns are told to wrap up, because only they have somewhere to stop: a jury turn whose
   * tools closed would vote on artefacts it could not open, and nothing would say why.
   */
  runOutOfTokens(runId: string): string | undefined {
    if (this.usageRemaining(runId) > 0) return undefined
    return `run ${runId} has spent its Usage cap of ${this.runUsageCap(runId).toLocaleString()} tokens`
  }
  /** Pessimistic pre-flight: throws BudgetExceededError when the worst-case stage cost cannot fit the remaining run budget. */
  preflight(runId: string, route: ModelRoute, workers: number, promptChars: number, stageId: string): { worst_case_usd: number; remaining_usd: number } {
    const worst = preflightEstimateUsd(this.pricing, route.provider, route.model, workers, promptChars)
    const remaining = this.runCap(runId) - this.runSpend(runId)
    const global = this.config.budget.globalCapUsd
    const run = this.store.runs.get(runId)
    const project = run?.project_id ? this.store.projects.get(run.project_id) : undefined
    if (project?.kind === 'leit' && project.monthly_cap_usd !== undefined) {
      const month = this.projectSpend(project.id, Companai.monthStart())
      if (month + worst > project.monthly_cap_usd) throw new BudgetExceededError(`Leitprojekt ${project.id} monthly cap $${project.monthly_cap_usd.toFixed(2)} would be exceeded (this month $${month.toFixed(4)}, worst case +$${worst.toFixed(4)}); raise the cap or wait for next month`, { worst_case_usd: worst, monthly_cap_usd: project.monthly_cap_usd, month_spent_usd: month, project_id: project.id, stage_id: stageId })
    }
    if (global !== undefined && this.store.ledger.total() + worst > global) throw new BudgetExceededError(`Global budget cap $${global.toFixed(2)} would be exceeded (worst case +$${worst.toFixed(4)})`, { worst_case_usd: worst, global_cap_usd: global, spent_usd: this.store.ledger.total(), stage_id: stageId })
    if (worst > remaining) throw new BudgetExceededError(`Budget pre-flight blocked stage ${stageId}: worst case $${worst.toFixed(4)} (${workers} worker(s)) > remaining $${remaining.toFixed(4)} of cap $${this.runCap(runId).toFixed(2)}`, { worst_case_usd: worst, remaining_usd: remaining, workers, stage_id: stageId })
    return { worst_case_usd: worst, remaining_usd: remaining }
  }

  // -- artefacts ------------------------------------------------------------------------
  /**
   * Publish an artefact — or revise one in place when `revise` names an artefact that exists. A Pre-read is revised
   * every prep round: the id stays the one the deck, the colleagues and the messages already cite, and the history is
   * in the `artefact/revised` events rather than in a dozen near-identical artefacts.
   */
  publishArtefact(input: {
    process_id: string; stage_id: string; kind: ArtefactKind; title: string; content: string; created_by: string; artefact_type?: string
    process_version?: string; step_id?: string; run_id?: string; meeting_id?: string; project_id?: string; agent_session_id?: string
    participants?: ParticipantSnapshot[]; lineage?: string[]; cost_usd?: number; tags?: string[]; revise?: string
  }): Artefact {
    const previous = input.revise ? this.store.artefacts.get(input.revise) : undefined
    const id = previous?.id ?? newId('art')
    const dir = join(this.paths.artefactsDir, safe(input.process_id), safe(input.stage_id))
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, `${id}.${ARTEFACT_EXT[input.kind]}`)
    writeFileSync(filePath, input.content, 'utf8')
    const art: Artefact = {
      id, process_id: input.process_id, stage_id: input.stage_id, kind: input.kind, title: input.title, content: input.content,
      content_hash: artefactContentHash(input.content), created_by: input.created_by, participants: input.participants ?? [], lineage: input.lineage ?? [],
      tags: input.tags ?? [], file_path: filePath, revision: previous ? previous.revision + 1 : 0,
      created_at: previous?.created_at ?? Date.now(), ...(previous ? { updated_at: Date.now() } : {}),
      ...(input.process_version ? { process_version: input.process_version } : {}), ...(input.step_id ? { step_id: input.step_id } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.meeting_id ? { meeting_id: input.meeting_id } : {}), ...(input.project_id ? { project_id: input.project_id } : {}),
      ...(input.agent_session_id ? { agent_session_id: input.agent_session_id } : {}), ...(input.cost_usd !== undefined ? { cost_usd: input.cost_usd } : {}),
      ...(input.artefact_type ? { artefact_type: input.artefact_type } : {}),
    }
    this.store.artefacts.put(art)
    // Mirror into the project folder (Results/artefacts) so the long-term storage carries every outcome.
    try { const mirrored = this.workspace.mirrorArtefact(art); if (mirrored) art.tags = art.tags } catch (error) { this.ctx.logger.debug('companai artefact mirror failed: %s', String(error)) }
    this.record(previous ? 'artefact/revised' : 'artefact/published', input.created_by, { artefact_id: id, kind: art.kind, title: art.title, hash: art.content_hash, process_id: art.process_id, stage_id: art.stage_id, run_id: art.run_id, meeting_id: art.meeting_id, chars: art.content.length, ...(previous ? { revision: art.revision, previous_hash: previous.content_hash, previous_chars: previous.content.length } : {}) }, { kind: 'artefact', id }, input.agent_session_id)
    return art
  }

  // -- jobs -------------------------------------------------------------------------------
  /** Start a background job; the promise resolves with the job record when it settles. Errors are captured, never thrown. */
  startJob(kind: string, title: string, requestedBy: string, ref: Record<string, unknown>, work: (job: Job) => Promise<Record<string, unknown> | void>): { job: Job; done: Promise<Job> } {
    // Every background thing the company does passes through here, which is what makes a drain possible at all:
    // one place to stop taking work, and one place that knows what is still in flight.
    if (this.drainingAt !== undefined) throw new ProcessError(`the company is draining (since ${new Date(this.drainingAt).toISOString()}) and is not taking new work; undrain to start again`, 'DRAINING')
    const now = Date.now()
    let job = this.store.jobs.put({ id: newId('job'), kind, title, status: 'queued', requested_by: requestedBy, ref, created_at: now, updated_at: now })
    this.record('job/queued', requestedBy, { job_id: job.id, kind, title, ref }, { kind: 'job', id: job.id })
    const done = (async () => {
      job = this.store.jobs.put({ ...job, status: 'running', updated_at: Date.now() })
      this.emitEphemeral('job/running', 'system', { job_id: job.id, kind, title }, { kind: 'job', id: job.id })
      try {
        const result = await work(job)
        if (this.settles(job)) {
          job = this.store.jobs.put({ ...job, status: 'done', ...(result ? { result } : {}), updated_at: Date.now() })
          this.record('job/done', 'system', { job_id: job.id, kind, title, result: result ?? null }, { kind: 'job', id: job.id })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.ctx.logger.warn('companai job %s (%s) failed: %o', job.id, kind, error)
        if (this.settles(job)) {
          job = this.store.jobs.put({ ...job, status: 'failed', error: message, updated_at: Date.now() })
          this.record('job/failed', 'system', { job_id: job.id, kind, title, error: message }, { kind: 'job', id: job.id })
        }
      }
      return job
    })()
    // Tracked so a drain can wait for it. Removed on settle whichever way it went: a failed job is finished work.
    this.inflight.add(done)
    void done.finally(() => this.inflight.delete(done))
    return { job, done }
  }

  /**
   * Take the process down in order: the agents, then the jobs they were running, then the store.
   *
   * Disposing an agent makes its turn reject, and the job that owned the turn goes to write `failed`. Closing the
   * store in the same step as the dispose meant that write met a closed database — `database is not open` from
   * `JsonRepo.write`, out of a promise nobody awaited, reported as `dsh: fatal load failure` at every stop with
   * work in flight (issue #22). So the store now waits for the in-flight jobs to settle, for a bounded time: the
   * launcher force-exits five seconds after SIGTERM, so the bound is short, and a job that has not settled by then
   * is left for recovery, which owns that row on the next boot anyway (`settles`).
   */
  async teardown(opts: { settleMs?: number } = {}): Promise<void> {
    const settleMs = opts.settleMs ?? TEARDOWN_SETTLE_MS
    await this.runner.disposeAll()
    const waiting = [...this.inflight]
    if (waiting.length) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), settleMs) })
      const outcome = await Promise.race([Promise.allSettled(waiting).then(() => 'settled' as const), deadline])
      if (timer) clearTimeout(timer)
      if (outcome === 'timeout') this.ctx.logger.info('companai: %d job(s) had not settled %d ms after the agents were disposed; the next boot decides what became of them', this.inflight.size, settleMs)
    }
    this.store.close()
  }

  /**
   * Whether a settling job may still write down what became of it.
   *
   * The process is torn down from one disposer: the agents are disposed, which makes every turn in flight reject,
   * and the store is closed in the same step. Those rejections arrive afterwards, so the job's own bookkeeping ran
   * against a closed database — `database is not open`, thrown from inside a promise nobody awaits, which Node
   * reports as an unhandled rejection and the harness as `dsh: fatal load failure`. A restart ended that way on the
   * box every time it had work in flight.
   *
   * A job that cannot record its outcome has not lost anything that matters: the record would describe a process
   * that no longer exists, and `recovery.ts` decides on the next boot what became of the work — which is what it
   * already does for every job the restart interrupted.
   */
  private settles(job: Job): boolean {
    if (!this.store.closed) return true
    this.ctx.logger.debug('companai: job %s settled after the store closed; the next boot decides what became of it', job.id)
    return false
  }

  // -- draining: letting what is running finish before the process goes away -----------------------------------------

  private readonly inflight = new Set<Promise<Job>>()
  private drainingAt: number | undefined

  /** Whether the company has stopped taking new work. */
  get draining(): boolean { return this.drainingAt !== undefined }
  /**
   * Whether this boot has lived long enough to start work (ADR 0041). A company that never began a boot — a test,
   * a tool that builds the graph without recovery — is ready from the start.
   */
  get bootReady(): boolean { const b = this.boot(); return b === undefined || b.ready_at !== undefined }

  /**
   * Whether the last stop was asked for rather than suffered. Kept in `kv` because it has to outlive the process:
   * it is written before the stop and read by the next boot, which is the only way recovery can tell a deploy from
   * a crash. Cleared by `undrain`, and by recovery once it has acted on it — a mark left lying around would excuse
   * the next real crash too.
   */
  plannedStop(): boolean { return this.store.kvGet<boolean>(PLANNED_STOP) === true }
  clearPlannedStop(): void { this.store.kvSet(PLANNED_STOP, false) }

  /**
   * The boot this process is, or was, making. Kept in `kv` for the same reason as the planned-stop mark: it is read
   * by the *next* boot, which wants to know whether this one ever came up. A boot that died during activation —
   * a harness the code could not import, a plugin whose bundles were not built — leaves a record without
   * `ready_at`, and recovery then knows the stop it is cleaning up after was a Boot failure rather than a crash of
   * the work: the work never ran. systemd restarted such a boot 47 times in ten minutes on the box, and every one
   * of them was counted against the runs it re-entered.
   */
  boot(): BootRecord | undefined { return this.store.kvGet<BootRecord>(BOOT) }
  /** Begin this boot's record and hand back the previous one, so recovery can ask whether it became ready. */
  beginBoot(): BootRecord | undefined {
    const previous = this.boot()
    this.store.kvSet(BOOT, { started_at: Date.now() } satisfies BootRecord)
    return previous
  }
  /** This boot has been up long enough: the next stop, if unplanned, is a crash and counts as one. */
  markBootReady(): void {
    const current = this.boot()
    if (!current || current.ready_at !== undefined) return
    this.store.kvSet(BOOT, { ...current, ready_at: Date.now() } satisfies BootRecord)
    this.record('system/ready', 'system', { started_at: current.started_at, after_ms: Date.now() - current.started_at }, undefined)
  }

  /**
   * Stop taking new work and wait for what is already running.
   *
   * A restart costs whatever was mid-flight: `recoverAfterRestart` fails every queued and running job with
   * "interrupted by restart", and a run interrupted three times in a row is given up on entirely
   * (`MAX_RUN_RECOVERIES`). Twenty-five runs were lost that way in one afternoon of deploys. Draining first turns a
   * restart from an interruption into a pause.
   *
   * The wait is bounded and the report says plainly what did not finish, because a deploy that hangs forever behind
   * one stuck stage is worse than a deploy that says which stage it is about to interrupt. Note the timeout is
   * ours, not the process's: the launcher force-exits five seconds after SIGTERM, so a drain is something to do
   * BEFORE asking systemd to stop, never something to do in response to it.
   */
  async drain(opts: { timeoutMs?: number; park?: (runId: string) => void } = {}): Promise<DrainReport> {
    const timeoutMs = opts.timeoutMs ?? 120_000
    if (this.drainingAt === undefined) {
      this.drainingAt = Date.now()
      // Cleared here and only set once the wait has actually succeeded. Asking for a drain is not the same as
      // getting one: if the wait runs out and a stage is cut off anyway, the next boot must treat that as the
      // interruption it was, or a permanently stuck stage would be re-entered forever with the crash-loop cap
      // switched off — which is the safety net this whole change exists to protect.
      this.store.kvSet(PLANNED_STOP, false)
      this.record('system/draining', 'system', { in_flight: this.inflight.size, timeout_ms: timeoutMs }, undefined)
    }
    const waiting = [...this.inflight]
    const running = () => this.store.jobs.list({ status: 'running' })
    let timedOut = false
    if (waiting.length) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs) })
      const settled = Promise.allSettled(waiting).then(() => 'done' as const)
      timedOut = (await Promise.race([settled, deadline])) === 'timeout'
      if (timer) clearTimeout(timer)
    }
    // Counted from the snapshot, never from a global query: a `running` row that outlived an earlier boot is not
    // work this drain waited for, and subtracting it made `finished` go negative.
    const settledCount = (await Promise.allSettled(waiting.map(p => Promise.race([p, Promise.resolve(UNSETTLED)])))).filter(r => r.status === 'fulfilled' && r.value !== UNSETTLED).length
    const stillRunning = running()
    // Whatever is still going when the wait runs out is parked rather than left to be cut off mid-stage: parking is
    // what the next boot recognises and undoes. Without it the deploy's own stragglers are the one class of work a
    // drain does not protect, which is precisely the work that was slow enough to need protecting.
    const parked: string[] = []
    if (opts.park) {
      for (const id of new Set(stillRunning.map(j => j.ref.run_id).filter((id): id is string => typeof id === 'string'))) {
        try { opts.park(id); parked.push(id) } catch (error) { this.ctx.logger.warn('companai: could not park %s for the deploy: %o', id, error) }
      }
    }
    if (!timedOut) this.store.kvSet(PLANNED_STOP, true)
    const report: DrainReport = {
      waited_for: waiting.length,
      finished: settledCount,
      still_running: waiting.length - settledCount,
      timed_out: timedOut,
      running: stillRunning.map(j => ({ id: j.id, kind: j.kind, title: j.title, ref: j.ref as Record<string, unknown> })),
      parked,
    }
    this.record('system/drained', 'system', { ...report }, undefined)
    return report
  }

  private readonly undrainHooks: (() => void)[] = []

  /**
   * What to re-drive when the company takes work again.
   *
   * A drain does not queue what it refuses, it turns it away: an autonomous run whose `autoExecute` returned
   * quietly is left in `running` with a stage and no job, and nothing comes back for it until the process restarts.
   * That is fine when the restart is the point and wrong when the deploy was called off, which is the only reason
   * `undrain` exists. So whoever knows how to restart that work says so here.
   */
  onUndrain(hook: () => void): void { this.undrainHooks.push(hook) }

  /** Take work again. A deploy that was called off must not leave the company parked for good. */
  undrain(): void {
    if (this.drainingAt === undefined) return
    this.drainingAt = undefined
    this.clearPlannedStop()
    this.record('system/undrained', 'system', {}, undefined)
    for (const hook of this.undrainHooks) {
      try { hook() } catch (error) { this.ctx.logger.warn('companai: could not re-drive work after undrain: %o', error) }
    }
  }

  // -- job traces: what a background worker is doing right now (streamed text, tool calls, sessions) -----------------
  private readonly jobTraces = new Map<string, JobTrace>()
  private trace(jobId: string): JobTrace {
    let t = this.jobTraces.get(jobId)
    if (!t) {
      t = { streams: {}, events: [], sessions: {}, started_at: Date.now() }
      this.jobTraces.set(jobId, t)
      if (this.jobTraces.size > 300) { const oldest = [...this.jobTraces.entries()].sort((a, b) => a[1].started_at - b[1].started_at)[0]; if (oldest) this.jobTraces.delete(oldest[0]) }
    }
    return t
  }
  /** The Priority of a run's work: what its process implies, unless the run carries an override. */
  priorityOf(run: Pick<ProcessRun, 'process_id' | 'process_version' | 'run_context'> | undefined): Priority {
    if (!run) return 'foreground'
    return runPriority(this.store.processes.get(run.process_id, run.process_version) ?? this.store.processes.get(run.process_id), run)
  }

  /**
   * Turn hooks that record a worker's progress under its job id and stream it to the console (`job/trace` ephemeral
   * events). `label` separates several agents working under one job (the Pre-reads of a meeting).
   */
  traceHooks(jobId: string, ref: { kind: string; id: string } | undefined, label = 'worker'): TurnHooks {
    const t = this.trace(jobId)
    const emit = (payload: Record<string, unknown>) => this.emitEphemeral('job/trace', 'system', { job_id: jobId, label, ...payload }, ref)
    return {
      onText: delta => { t.streams[label] = (t.streams[label] ?? '') + delta; if (t.streams[label]!.length > 60_000) t.streams[label] = t.streams[label]!.slice(-50_000); emit({ delta }) },
      onToolCall: (name, args) => { const ev = { ts: Date.now(), label, kind: 'tool' as const, name, detail: args.slice(0, 600) }; t.events.push(ev); if (t.events.length > 400) t.events.shift(); emit({ event: ev }) },
      onEvent: event => {
        const e = event as unknown as { type: string; data?: Record<string, unknown> }
        if (e.type === 'tool/result') {
          const d = e.data ?? {}
          // Harness shape: data.message.content[] = tool-result blocks whose content[] holds text parts.
          const msg = d.message as { content?: unknown } | undefined
          const blocks = Array.isArray(msg?.content) ? msg.content as { content?: unknown; text?: string }[] : []
          const texts = blocks.flatMap(b => Array.isArray(b.content) ? (b.content as { text?: string }[]).map(c => c.text ?? '') : [b.text ?? ''])
          const raw = texts.length ? texts.join('\n') : (d.output ?? d.result ?? d.content ?? '')
          const out = typeof raw === 'string' ? raw : JSON.stringify(raw)
          // The result event does not always name its tool: fall back to the last call under this label.
          const lastCall = [...t.events].reverse().find(x => x.label === label && x.kind === 'tool')
          const ev = { ts: Date.now(), label, kind: 'result' as const, name: String(d.name ?? d.toolName ?? lastCall?.name ?? ''), detail: (out && out !== '""' ? out : '(no output)').slice(0, 600) }
          t.events.push(ev); if (t.events.length > 400) t.events.shift(); emit({ event: ev })
        }
      },
    }
  }
  /** Remember which harness session a worker ran in, so the console can link to it. */
  noteJobSession(jobId: string, label: string, sessionId: string | undefined): void {
    if (!sessionId) return
    this.trace(jobId).sessions[label] = sessionId
    const job = this.store.jobs.get(jobId)
    if (job && !job.agent_session_id) this.store.jobs.put({ ...job, agent_session_id: sessionId, updated_at: Date.now() })
  }
  jobTrace(jobId: string): { job: Job | undefined; trace: JobTrace | null } { return { job: this.store.jobs.get(jobId), trace: this.jobTraces.get(jobId) ?? null } }

  snapshot(): Record<string, unknown> {
    return {
      db: this.paths.dbPath, processes: this.store.processes.list().map(p => `${p.id}@${p.version}`), runs: this.store.runs.count(),
      pending_proposals: this.store.proposals.count({ status: 'pending' }), artefacts: this.store.artefacts.count(), knowledge: this.store.knowledge.count(),
      meetings: this.store.meetings.count(), audit_events: this.store.audit.count(), audit_head: this.store.audit.head(), spent_usd: this.store.ledger.total(),
      live_agents: this.runner.liveCount(), models: this.models, providers: this.providerHealth(), embeddings: this.embeddings.describe(),
    }
  }
}

function strip(a: Attribution): Attribution { return Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)) as Attribution }
function safe(s: string): string { return s.replace(/[^a-zA-Z0-9._-]/g, '_') }
