/**
 * Companai — the `ctx.companai` service: store, config, pricing, model routing, budget metering,
 * artefact publishing, background jobs, and the audit/event fan-out every other module uses.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  ARTEFACT_EXT, DEFAULT_PRICING, artefactContentHash, costUsd, newId, parsePricingYaml, preflightEstimateUsd,
  type Artefact, type ArtefactKind, type ParticipantSnapshot, type Project, type PricingTable, type Usage, DEFAULT_GATE_TYPES, type GateType, type GateTypePolicy } from '@companai/domain'
import { CompanaiStore, type Job } from '@companai/store'
import { AgentRunner, isInfrastructureFailure, type AgentSpec, type PersonaAgent, type TurnHooks, type TurnResult, type UsageReport } from './agents.ts'
import { resolveModels, type Config, type ModelRoute, type ResolvedModels } from './config.ts'
import { createEmbeddings, type Embeddings } from './embeddings.ts'
import { EventHub, type CompanaiEvent } from './events.ts'
import { DirectLlm } from './llm.ts'
import { Specialists } from './specialists.ts'
import { Staffing } from './staffing.ts'
import { Collaboration } from './collaboration.ts'
import { MemoryEngine } from './memory.ts'
import { GuidelineEngine } from './guidelines.ts'
import { Workspace } from './workspace.ts'
import { Scheduler } from './scheduler.ts'
import { TemplateEngine } from './templates.ts'
import { Catalogue } from './catalogue.ts'
import { Documents } from './documents.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { companai: Companai }
}

export interface Attribution {
  run_id?: string; stage_id?: string; stage_run_id?: string; step_run_id?: string; meeting_id?: string; proposal_id?: string; actor?: string
  /** Booked project; derived from the run or meeting when absent, else the default-booking Leitprojekt. */
  project_id?: string
}

export interface ResolvedPaths { templatesDir: string; projectsDir: string; rootDir: string; dataDir: string; dbPath: string; artefactsDir: string; processesDir: string; guidelinesDir: string; specialistsDir: string; pricingPath: string; uiDist: string; workspaceDir: string }

export class BudgetExceededError extends Error {
  constructor(message: string, readonly details: Record<string, unknown>) { super(message); this.name = 'BudgetExceededError' }
}

export interface JobTrace {
  /** Streamed assistant text per agent label. */
  streams: Record<string, string>
  events: { ts: number; label: string; kind: 'tool' | 'result'; name: string; detail: string }[]
  sessions: Record<string, string>
  started_at: number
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
  readonly documents: Documents
  pricing: PricingTable
  readonly models: ResolvedModels
  private unhealthy = new Map<string, number>()

  /** The host logger, for the modules that hang off this service (re-embedding, recovery). */
  get logger(): Context['logger'] { return this.ctx.logger }

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'companai')
    this.models = resolveModels(config.models)
    const rootDir = resolve(process.env.COMPANAI_ROOT ?? process.cwd())
    const abs = (p: string) => (isAbsolute(p) ? p : resolve(rootDir, p))
    const dataDir = abs(config.dataDir)
    this.paths = {
      rootDir, dataDir, dbPath: join(dataDir, 'companai.sqlite'), artefactsDir: join(dataDir, 'artefacts'),
      processesDir: abs(config.processesDir), guidelinesDir: abs(config.guidelinesDir), specialistsDir: abs(config.specialistsDir),
      pricingPath: abs(config.pricingPath), uiDist: abs(config.uiDist), workspaceDir: config.workspaceDir ? abs(config.workspaceDir) : join(dataDir, 'workspace'),
      projectsDir: config.projectsDir ? abs(config.projectsDir) : join(dataDir, 'projects'),
      templatesDir: config.templatesDir ? abs(config.templatesDir) : join(abs(config.guidelinesDir), '..', 'templates'),
    }
    mkdirSync(this.paths.projectsDir, { recursive: true })
    mkdirSync(this.paths.artefactsDir, { recursive: true })
    mkdirSync(this.paths.workspaceDir, { recursive: true })
    this.store = new CompanaiStore({ path: this.paths.dbPath })
    this.pricing = existsSync(this.paths.pricingPath) ? parsePricingYaml(readFileSync(this.paths.pricingPath, 'utf8')) : DEFAULT_PRICING
    this.hub = new EventHub(ctx)
    this.llm = new DirectLlm(ctx)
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
    this.documents = new Documents(ctx)
    this.scheduler = new Scheduler(ctx, this)
    this.templates = new TemplateEngine(ctx, this)
    this.specialists.guidelineSource = this.guidelines
    this.runner = new AgentRunner(ctx, { maxTokens: config.agents.maxTokens, stepTimeoutMs: config.agents.stepTimeoutMs, cwd: this.paths.workspaceDir, maxConcurrentPerProvider: config.agents.maxConcurrentPerProvider, workerConcurrentPerProvider: config.agents.workerConcurrentPerProvider })
    for (const [provider, until] of Object.entries(this.store.kvGet<Record<string, number>>('provider_unhealthy') ?? {})) if (until > Date.now()) this.unhealthy.set(provider, until)
    ctx.effect(() => async () => { await this.runner.disposeAll(); this.store.close() }, 'companai: close store')
    ctx.logger.info('companai ready — db %s, embeddings %s, roles %s', this.paths.dbPath, this.embeddings.describe(), this.specialists.listRoles().map(r => r.role).join(','))
  }

  // -- audit + events -----------------------------------------------------------------
  /** Durable event: written to the audit chain, then fanned out to Cordis + UI subscribers. */
  record(type: string, actor: string, payload: Record<string, unknown>, ref?: { kind: string; id: string }, sessionId?: string): CompanaiEvent {
    const ev = this.store.audit.append({ type, actor, payload, ...(ref ? { ref_kind: ref.kind, ref_id: ref.id } : {}), ...(sessionId ? { session_id: sessionId } : {}) })
    return this.hub.publish({ type, actor, payload, ...(ref ? { ref_kind: ref.kind, ref_id: ref.id } : {}), ...(sessionId ? { session_id: sessionId } : {}), seq: ev.seq })
  }
  /** Ephemeral event (stream deltas, progress): UI only, no audit row. */
  emitEphemeral(type: string, actor: string, payload: Record<string, unknown>, ref?: { kind: string; id: string }): void {
    this.hub.publish({ type, actor, payload, ephemeral: true, ...(ref ? { ref_kind: ref.kind, ref_id: ref.id } : {}) })
  }

  // -- model routing ------------------------------------------------------------------
  route(kind: 'primary' | 'utility' = 'primary'): ModelRoute {
    const m = this.models
    const preferred = kind === 'utility' ? (m.utility ?? m.primary) : m.primary
    if (this.isHealthy(preferred.provider)) return preferred
    if (m.fallback && this.isHealthy(m.fallback.provider)) return m.fallback
    return preferred
  }
  isHealthy(provider: string): boolean { return (this.unhealthy.get(provider) ?? 0) < Date.now() }
  markUnhealthy(provider: string, reason: string, ms = 5 * 60_000): void {
    this.unhealthy.set(provider, Date.now() + ms)
    this.store.kvSet('provider_unhealthy', Object.fromEntries(this.unhealthy))
    this.ctx.logger.warn('companai: provider %s marked unhealthy for %ds (%s)', provider, Math.round(ms / 1000), reason)
    this.record('model/unhealthy', 'system', { provider, reason, until: Date.now() + ms })
  }
  providerHealth(): Record<string, { healthy: boolean; until?: number }> {
    const out: Record<string, { healthy: boolean; until?: number }> = {}
    for (const r of [this.models.primary, this.models.fallback, this.models.utility, ...this.models.tiers]) {
      if (r) { const until = this.unhealthy.get(r.provider); out[r.provider] = { healthy: this.isHealthy(r.provider), ...(until !== undefined ? { until } : {}) } }
    }
    return out
  }

  /**
   * Run a one-shot specialist agent with metering and automatic provider fallback: when the preferred
   * route fails before producing anything (credentials, connectivity), the provider is marked unhealthy
   * and the run is retried once on the fallback route.
   */
  async runAgent(spec: Omit<AgentSpec, 'onUsage' | 'onIncident'>, prompt: string, attribution: Attribution, hooks: TurnHooks = {}): Promise<TurnResult> {
    const ref = attribution.run_id ? { kind: 'run', id: attribution.run_id } : attribution.meeting_id ? { kind: 'meeting', id: attribution.meeting_id } : undefined
    const attempt = async (route: ModelRoute): Promise<TurnResult> => {
      const result = await this.runner.runOnce({
        ...spec, route, maxTokens: spec.maxTokens ?? this.maxTokensFor(route), onUsage: r => this.meter(r, attribution),
        onIncident: i => {
          this.ctx.logger.warn('companai agent %s [%s] %s: %s', spec.label, i.sessionId.slice(0, 8), i.kind, i.detail)
          this.emitEphemeral(`agent/${i.kind}`, attribution.actor ?? 'agent', { label: spec.label, session_id: i.sessionId, detail: i.detail, route }, ref)
        },
      }, prompt, hooks)
      if (result.error) this.record('agent/turn-failed', attribution.actor ?? 'agent', { label: spec.label, error: result.error, retries: result.retries, route, turn_end: result.turnEnd }, ref, result.sessionId)
      return result
    }
    let result = await attempt(spec.route)
    const fb = this.models.fallback
    if (isInfrastructureFailure(result) && fb && (fb.provider !== spec.route.provider || fb.model !== spec.route.model)) {
      this.markUnhealthy(spec.route.provider, result.error ?? 'unknown failure')
      this.record('agent/fallback', 'system', { from: spec.route, to: fb, error: result.error, label: spec.label }, attribution.run_id ? { kind: 'run', id: attribution.run_id } : undefined)
      result = await attempt(fb)
    }
    return result
  }

  /**
   * Create a persistent specialist agent (meetings) on a healthy route. `sendWithFallback` retries a turn that failed
   * before producing anything on the fallback route by recreating the agent there (persistent agents cannot switch model).
   */
  async createPersistentAgent(spec: Omit<AgentSpec, 'onUsage' | 'onIncident' | 'route'> & { route?: ModelRoute }, attribution: Attribution): Promise<PersonaAgent> {
    const ref = attribution.meeting_id ? { kind: 'meeting', id: attribution.meeting_id } : attribution.run_id ? { kind: 'run', id: attribution.run_id } : undefined
    const make = (route: ModelRoute) => this.runner.create({
      ...spec, route, maxTokens: spec.maxTokens ?? this.maxTokensFor(route), onUsage: r => this.meter(r, attribution),
      onIncident: i => { this.ctx.logger.warn('companai agent %s [%s] %s: %s', spec.label, i.sessionId.slice(0, 8), i.kind, i.detail); this.emitEphemeral(`agent/${i.kind}`, attribution.actor ?? 'agent', { label: spec.label, session_id: i.sessionId, detail: i.detail, route }, ref) },
    })
    let route = spec.route && this.isHealthy(spec.route.provider) ? spec.route : this.route()
    let agent = await make(route)
    const core = this
    const wrapped: PersonaAgent = {
      get sessionId() { return agent.sessionId }, get agent() { return agent.agent }, get route() { return agent.route },
      async send(prompt, hooks) {
        let result = await agent.send(prompt, hooks)
        const fb = core.models.fallback
        if (isInfrastructureFailure(result) && fb && (fb.provider !== route.provider || fb.model !== route.model) && core.isHealthy(fb.provider)) {
          core.markUnhealthy(route.provider, result.error ?? 'unknown failure')
          core.record('agent/fallback', 'system', { from: route, to: fb, error: result.error, label: spec.label, persistent: true }, ref)
          const old = agent
          route = fb
          agent = await make(route)
          await old.dispose().catch(() => undefined)
          result = await agent.send(prompt, hooks)
        }
        if (result.error) core.record('agent/turn-failed', attribution.actor ?? 'agent', { label: spec.label, error: result.error, retries: result.retries, route, turn_end: result.turnEnd }, ref, result.sessionId)
        return result
      },
      inject: text => agent.inject(text), cancel: reason => agent.cancel(reason), dispose: () => agent.dispose(),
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
  isFree(provider: string): boolean { return this.config.freeProviders.includes(provider) }
  tokenPrice(route: ModelRoute): number { if (this.isFree(route.provider)) return 0; const p = this.pricing.models[`${route.provider}/${route.model}`] ?? this.pricing.models[route.model] ?? this.pricing.default; return p.input_per_1k + p.output_per_1k }
  /** Output cap per turn: local models cost nothing, so they get the large cap; paid routes keep the budgeted one. */
  maxTokensFor(route: ModelRoute): number { return this.isFree(route.provider) ? this.config.agents.maxTokensFree : this.config.agents.maxTokens }
  runSpend(runId: string): number { return this.store.ledger.sum({ run_id: runId }).cost_usd }
  runCap(runId: string): number { return this.store.runs.get(runId)?.budget_cap_usd ?? this.config.budget.defaultRunCapUsd }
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
  publishArtefact(input: {
    process_id: string; stage_id: string; kind: ArtefactKind; title: string; content: string; created_by: string
    process_version?: string; step_id?: string; run_id?: string; meeting_id?: string; project_id?: string; agent_session_id?: string
    participants?: ParticipantSnapshot[]; lineage?: string[]; cost_usd?: number; tags?: string[]
  }): Artefact {
    const id = newId('art')
    const dir = join(this.paths.artefactsDir, safe(input.process_id), safe(input.stage_id))
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, `${id}.${ARTEFACT_EXT[input.kind]}`)
    writeFileSync(filePath, input.content, 'utf8')
    const art: Artefact = {
      id, process_id: input.process_id, stage_id: input.stage_id, kind: input.kind, title: input.title, content: input.content,
      content_hash: artefactContentHash(input.content), created_by: input.created_by, participants: input.participants ?? [], lineage: input.lineage ?? [],
      tags: input.tags ?? [], file_path: filePath, created_at: Date.now(),
      ...(input.process_version ? { process_version: input.process_version } : {}), ...(input.step_id ? { step_id: input.step_id } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.meeting_id ? { meeting_id: input.meeting_id } : {}), ...(input.project_id ? { project_id: input.project_id } : {}),
      ...(input.agent_session_id ? { agent_session_id: input.agent_session_id } : {}), ...(input.cost_usd !== undefined ? { cost_usd: input.cost_usd } : {}),
    }
    this.store.artefacts.put(art)
    // Mirror into the project folder (Results/artefacts) so the long-term storage carries every outcome.
    try { const mirrored = this.workspace.mirrorArtefact(art); if (mirrored) art.tags = art.tags } catch (error) { this.ctx.logger.debug('companai artefact mirror failed: %s', String(error)) }
    this.record('artefact/published', input.created_by, { artefact_id: id, kind: art.kind, title: art.title, hash: art.content_hash, process_id: art.process_id, stage_id: art.stage_id, run_id: art.run_id, meeting_id: art.meeting_id, chars: art.content.length }, { kind: 'artefact', id }, input.agent_session_id)
    return art
  }

  // -- jobs -------------------------------------------------------------------------------
  /** Start a background job; the promise resolves with the job record when it settles. Errors are captured, never thrown. */
  startJob(kind: string, title: string, requestedBy: string, ref: Record<string, unknown>, work: (job: Job) => Promise<Record<string, unknown> | void>): { job: Job; done: Promise<Job> } {
    const now = Date.now()
    let job = this.store.jobs.put({ id: newId('job'), kind, title, status: 'queued', requested_by: requestedBy, ref, created_at: now, updated_at: now })
    this.record('job/queued', requestedBy, { job_id: job.id, kind, title, ref }, { kind: 'job', id: job.id })
    const done = (async () => {
      job = this.store.jobs.put({ ...job, status: 'running', updated_at: Date.now() })
      this.emitEphemeral('job/running', 'system', { job_id: job.id, kind, title }, { kind: 'job', id: job.id })
      try {
        const result = await work(job)
        job = this.store.jobs.put({ ...job, status: 'done', ...(result ? { result } : {}), updated_at: Date.now() })
        this.record('job/done', 'system', { job_id: job.id, kind, title, result: result ?? null }, { kind: 'job', id: job.id })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        job = this.store.jobs.put({ ...job, status: 'failed', error: message, updated_at: Date.now() })
        this.ctx.logger.warn('companai job %s (%s) failed: %o', job.id, kind, error)
        this.record('job/failed', 'system', { job_id: job.id, kind, title, error: message }, { kind: 'job', id: job.id })
      }
      return job
    })()
    return { job, done }
  }

  // -- job traces: what a background worker is doing right now (streamed text, tool calls, sessions) -----------------
  private readonly traces = new Map<string, JobTrace>()
  private trace(jobId: string): JobTrace {
    let t = this.traces.get(jobId)
    if (!t) {
      t = { streams: {}, events: [], sessions: {}, started_at: Date.now() }
      this.traces.set(jobId, t)
      if (this.traces.size > 300) { const oldest = [...this.traces.entries()].sort((a, b) => a[1].started_at - b[1].started_at)[0]; if (oldest) this.traces.delete(oldest[0]) }
    }
    return t
  }
  /**
   * Turn hooks that record a worker's progress under its job id and stream it to the console (`job/trace` ephemeral
   * events). `label` separates several agents working under one job (the briefs of a meeting).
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
  jobTrace(jobId: string): { job: Job | undefined; trace: JobTrace | null } { return { job: this.store.jobs.get(jobId), trace: this.traces.get(jobId) ?? null } }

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
