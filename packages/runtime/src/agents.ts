/**
 * AgentRunner — runs CompanAI specialists as real harness agents.
 *
 * Every specialist invocation is a harness Agent with its own session (durable JSONL log): the persona
 * shadows the deployment persona, global tools are restricted to the role's allowlist, CompanAI tools
 * are registered on the agent scope, structured results arrive through a scoped `companai_submit` tool,
 * and provider-reported usage is metered per message. The session id is the replay pointer stored on
 * every artefact, vote and meeting turn.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { DEFAULT_BACKGROUND_FLOOR_MS, Semaphore } from './mutex.ts'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { PERSONA_SECTION } from '@deepseek-ai/dsh-system-prompt'
import { ToolArgsError, validateJsonSchemaValue, type ObjectJsonSchema, type ToolDefinition, type ToolRunContext, type ToolGuard } from '@deepseek-ai/dsh-tools'
import type { ModelRoute } from './config.ts'
import type { Priority } from '@companai/domain'

export const SUBMIT_TOOL = 'companai_submit'
const SUBMIT_INSTRUCTION = `When your work is complete you MUST report the result by calling the \`${SUBMIT_TOOL}\` tool with arguments matching its parameter schema exactly. A plain text answer does not count as a result.`

export interface UsageReport { provider: string; model: string; usage: TokenUsage; sessionId: string }

/**
 * Harness-owned prompt openers a company persona has no use for: who runs it, where the harness source is, and the
 * Web GUI it is not looking at. Shadowed per agent — the console's own sessions keep them.
 */
const SHADOWED_HARNESS_SECTIONS = ['harness:identity', 'harness:source', 'app:web-surface'] as const

export interface AgentSpec {
  label: string
  /** Observe retries / turn errors (metered separately from usage). */
  onIncident?: (incident: { kind: 'retry' | 'error'; detail: string; sessionId: string }) => void
  /** Complete system persona; shadows the deployment persona for this agent only. */
  persona: string
  route: ModelRoute
  /** The Tier this turn was staffed on, when the caller knows it: it names the Candidate list a failover walks. */
  tier?: string
  /** Global harness tools the agent may use (unknown names are dropped, never a boot error). */
  allowTools?: string[]
  /** Extra tools registered on the agent's own scope (survive the restriction). */
  scopedTools?: ToolDefinition[]
  /** Tool guard on the agent scope (e.g. the workspace write gate). */
  guard?: ToolGuard
  /** Structured result contract; the agent finishes by calling `companai_submit`. */
  outputSchema?: ObjectJsonSchema
  cwd?: string
  maxTokens?: number
  parentSession?: string
  /** Meter usage (called once per assistant message). */
  onUsage?: (report: UsageReport) => void
  /** Which work this turn is: `background` yields the Endpoint queue to project work, up to the floor. Default `foreground`. */
  priority?: Priority
}

export interface TurnHooks {
  onText?: (delta: string) => void
  onToolCall?: (name: string, args: string) => void
  onEvent?: (event: SessionEvent) => void
  timeoutMs?: number
  signal?: AbortSignal
  /** Close every tool for this turn: the model gets this text as the denial and must answer in prose. */
  toolsClosed?: string
}

export interface TurnResult {
  sessionId: string
  text: string
  structured?: unknown
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }
  toolCalls: { name: string; arguments: string }[]
  retries: number
  turnEnd: string
  error?: string
  route: ModelRoute
  startSeq: number
  endSeq: number
  /** Endpoint queue: how long this turn waited for a slot on its Endpoint. */
  queuedMs?: number
}

/** A live specialist agent you can talk to repeatedly (meetings), disposed explicitly. */
export interface PersonaAgent {
  readonly sessionId: string
  readonly agent: Agent
  readonly route: ModelRoute
  send(prompt: string, hooks?: TurnHooks): Promise<TurnResult>
  /** Inject context without waking the model (visible on its next turn). */
  inject(text: string): void
  cancel(reason: string): void
  dispose(): Promise<void>
}

interface StructuredCapture { captured(): { value: unknown } | undefined; reset(): void }

export class AgentRunner {
  private live = new Map<string, PersonaAgent>()

  /** `<provider>` → main pool, `<provider>#worker` → worker pool. Held for the duration of one turn (prompt → idle). */
  private readonly pools = new Map<string, Semaphore>()
  constructor(private readonly ctx: Context, private defaults: { maxTokens: number; stepTimeoutMs: number; cwd: string; maxConcurrentPerProvider?: number; workerConcurrentPerProvider?: number; backgroundFloorMs?: number }) {}

  /**
   * Adopt changed defaults (a console edit of `agents.*`). A turn already in flight keeps the timeout it started
   * with, and a pool that already exists keeps its width: a semaphore cannot be resized under the turns holding it,
   * so a changed concurrency reaches the pools created after it (a provider not yet used, or the next boot).
   */
  configure(next: Partial<Omit<typeof this.defaults, 'cwd'>>): void { this.defaults = { ...this.defaults, ...next } }

  private pool(route: ModelRoute, label: string): Semaphore {
    const worker = label.startsWith('worker/')
    const key = worker ? `${route.provider}#worker` : route.provider
    let s = this.pools.get(key)
    if (!s) { s = new Semaphore(Math.max(1, worker ? this.defaults.workerConcurrentPerProvider ?? 2 : this.defaults.maxConcurrentPerProvider ?? 4), this.defaults.backgroundFloorMs ?? DEFAULT_BACKGROUND_FLOOR_MS); this.pools.set(key, s) }
    return s
  }
  /** Queue depth per Endpoint pool, for the status endpoint. */
  poolStats(): Record<string, { limit: number; in_use: number; waiting: number; waiting_background: number }> {
    return Object.fromEntries([...this.pools].map(([k, s]) => [k, { limit: s.limit, in_use: s.inUse, waiting: s.waiting, waiting_background: s.waitingBackground }]))
  }

  liveCount(): number { return this.live.size }

  async create(spec: AgentSpec): Promise<PersonaAgent> {
    const ctx = this.ctx
    const sessionId = SessionId(randomUUID())
    const hooks: { current: TurnHooks } = { current: {} }
    let capture: StructuredCapture | undefined
    const allow = (spec.allowTools ?? []).filter(name => ctx.tools.get(name) !== undefined)
    const dropped = (spec.allowTools ?? []).filter(name => !allow.includes(name))
    if (dropped.length) ctx.logger.debug('companai agent %s: unknown tools dropped from allowlist: %s', spec.label, dropped.join(', '))
    // The route we ask for, logged before the harness resolves it: a persona staffed on the small tier was observed
    // running on the primary model, and without this line there is no way to tell who changed it.
    ctx.logger.info('companai agent %s → %s/%s (session %s)', spec.label, spec.route.provider, spec.route.model, sessionId.slice(0, 8))

    const handle: AgentHandle = await ctx.agents.create({
      sessionId,
      meta: { cwd: spec.cwd ?? this.defaults.cwd, ...(spec.parentSession ? { parentSession: SessionId(spec.parentSession) } : {}) },
      agentOptions: { provider: spec.route.provider, model: spec.route.model, maxTokens: spec.maxTokens ?? this.defaults.maxTokens },
      setup: (agentCtx: Context) => {
        agentCtx.systemPrompt.section({ name: PERSONA_SECTION, order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA'), text: spec.persona })
        // A persona is a member of a company, not a user of this harness. The harness's own openers told it that it
        // is an AI agent powered by DeepSeek Harness, where the harness checkout lives, and how the Web GUI's HMR
        // works — a page it cannot see, about a product it is not working on, ahead of its own role. A scoped section
        // shadows the global one of the same name, and an empty section renders as nothing.
        for (const name of SHADOWED_HARNESS_SECTIONS) agentCtx.systemPrompt.section({ name, order: agentCtx.systemPrompt.getSectionOrder('HARNESS_IDENTITY'), text: '' })
        agentCtx.tools.restrict({ allow })
        if (spec.guard) agentCtx.tools.guard(spec.guard)
        // `toolsClosed` shuts the research tools for a turn, never the reporting channel: a structured agent that
        // cannot call `companai_submit` can only narrate, which is exactly what a timed-out pre-read did — it
        // researched, was asked to wrap up, and had no way to hand the brief back.
        agentCtx.tools.guard(execution => execution.name === SUBMIT_TOOL ? undefined : hooks.current.toolsClosed)
        for (const tool of spec.scopedTools ?? []) agentCtx.tools.register(tool)
        if (spec.outputSchema) capture = attachStructured(agentCtx, spec.outputSchema)
        agentCtx.on('session/event', (_session, event) => {
          const h = hooks.current
          h.onEvent?.(event)
          if (event.type === 'assistant/chunk' && event.data.chunk.type === 'text-delta') h.onText?.(event.data.chunk.text)
          else if (event.type === 'tool/call') h.onToolCall?.(event.data.name, event.data.arguments)
          else if (event.type === 'assistant/message' && event.data.usage) {
            spec.onUsage?.({ provider: event.data.message.source.provider, model: event.data.message.source.model, usage: event.data.usage, sessionId })
          } else if ((event.type as string) === 'llm/retry') {
            const d = event.data as unknown as { retry?: number; maxRetries?: number; failure?: { code?: string; message?: string } }
            spec.onIncident?.({ kind: 'retry', detail: `retry ${d.retry ?? '?'}/${d.maxRetries ?? '?'}: ${d.failure?.code ?? ''} ${d.failure?.message ?? ''}`.trim(), sessionId })
          } else if (event.type === 'turn/end' && event.data.reason.kind === 'error') {
            spec.onIncident?.({ kind: 'error', detail: `${event.data.reason.error.code}: ${event.data.reason.error.message}`, sessionId })
          }
        })
      },
    })
    const agent = handle.agent
    // Nobody sits behind a persona to click "allow": an operation the sandbox would need approval for is rejected at
    // once (the model gets the denial and works within the project folder) instead of waiting for an answer until the
    // step's timeout. Same setting the harness applies to its own delegated subagents.
    ;(agent.session as unknown as { append(type: string, data: unknown): void }).append('approval/policy', { policy: 'never', source: 'delegation' })
    const runner = this
    const persona: PersonaAgent = {
      sessionId, agent, route: spec.route,
      async send(prompt, turnHooks = {}) {
        hooks.current = turnHooks
        capture?.reset()
        const startSeq = agent.session.seq as number
        const ac = new AbortController()
        const timeoutMs = turnHooks.timeoutMs ?? runner.defaults.stepTimeoutMs
        const onAbort = () => agent.cancel({ kind: 'hook', reason: 'companai aborted' })
        turnHooks.signal?.addEventListener('abort', onAbort, { once: true })
        let hung = false
        // One slot per Endpoint for the whole turn: many personas at once must not turn into a request storm on a local model.
        const queuedAt = Date.now()
        const release = await runner.pool(spec.route, spec.label).acquire(spec.priority ?? 'foreground')
        const queuedMs = Date.now() - queuedAt
        // The clock starts when the Endpoint admits the turn, not when it joins the queue: a background turn held
        // back by the floor would otherwise spend its whole timeout waiting and be cancelled the moment it got in.
        const timer = setTimeout(() => { ac.abort('timeout'); agent.cancel({ kind: 'hook', reason: `companai timeout after ${timeoutMs}ms` }) }, timeoutMs)
        try {
          agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
          // Hard bound: cancel at the timeout, then give the loop a grace period to drain; never wait forever on a stuck provider.
          hung = !(await Promise.race([agent.whenIdle().then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), timeoutMs + 30_000))]))
          if (hung) agent.cancel({ kind: 'hook', reason: 'companai hard timeout' })
        } finally {
          release()
          clearTimeout(timer)
          turnHooks.signal?.removeEventListener('abort', onAbort)
          hooks.current = {}
        }
        const endSeq = agent.session.seq as number
        const events = agent.session.snapshotEvents(startSeq as never)
        const result = summarize(events, sessionId, spec.route, startSeq, endSeq)
        result.queuedMs = queuedMs
        if (hung) result.error = `agent hung: no idle after ${timeoutMs + 30_000}ms (cancelled)`
        else if (ac.signal.aborted && !result.error) result.error = `timeout after ${timeoutMs}ms`
        const captured = capture?.captured()
        if (captured) result.structured = captured.value
        return result
      },
      inject(text) { agent.inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'companai', form: 'notice', summary: text.slice(0, 100) } })) },
      cancel(reason) { agent.cancel({ kind: 'hook', reason }) },
      async dispose() { runner.live.delete(sessionId); await handle.dispose() },
    }
    this.live.set(sessionId, persona)
    return persona
  }

  /** Create, prompt once, dispose. */
  async runOnce(spec: AgentSpec, prompt: string, hooks: TurnHooks = {}): Promise<TurnResult> {
    const agent = await this.create(spec)
    try { return await agent.send(prompt, hooks) } finally { await agent.dispose().catch(e => this.ctx.logger.warn('agent dispose failed: %o', e)) }
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.live.values()].map(a => a.dispose()))
  }
}

function summarize(events: readonly SessionEvent[], sessionId: string, route: ModelRoute, startSeq: number, endSeq: number): TurnResult {
  const texts: string[] = []
  const toolCalls: { name: string; arguments: string }[] = []
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
  let turnEnd = 'unknown'
  let error: string | undefined
  let retries = 0
  for (const e of events) {
    if ((e.type as string) === 'llm/retry') retries++
    if (e.type === 'assistant/message') {
      const t = e.data.message.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
      if (t.trim()) texts.push(t)
      if (e.data.usage) {
        usage.input_tokens += e.data.usage.inputTokens
        usage.output_tokens += e.data.usage.outputTokens
        usage.cache_read_tokens += e.data.usage.cacheReadTokens ?? 0
        usage.cache_write_tokens += e.data.usage.cacheWriteTokens ?? 0
      }
    } else if (e.type === 'tool/call') toolCalls.push({ name: e.data.name, arguments: e.data.arguments })
    else if (e.type === 'turn/end') {
      turnEnd = e.data.reason.kind
      if (e.data.reason.kind === 'error') error = `${e.data.reason.error.code}: ${e.data.reason.error.message}`
      else if (e.data.reason.kind === 'aborted') error = `aborted (${JSON.stringify(e.data.reason.reason)})`
      else if (e.data.reason.kind === 'max-tokens') error = 'max-tokens reached'
    }
  }
  return { sessionId, text: texts.join('\n\n').trim(), usage, toolCalls, retries, turnEnd, ...(error ? { error } : {}), route, startSeq, endSeq }
}

/** Scoped structured-output capture (simplified port of the harness in-process driver pattern). */
function attachStructured(agentCtx: Context, schema: ObjectJsonSchema): StructuredCapture {
  let captured: { value: unknown } | undefined
  const staged = new WeakMap<object, { value: unknown }>()
  agentCtx.tools.register({
    name: SUBMIT_TOOL,
    description: 'Report your final structured result. Call exactly once when your work is complete; arguments must match the parameter schema exactly.',
    parameters: schema as unknown as Record<string, unknown>,
    output: {
      schema: { type: 'object', properties: { recorded: { type: 'boolean', const: true } }, required: ['recorded'], additionalProperties: false },
      render: () => [{ type: 'text', text: 'Result recorded.' }],
    },
    execute(args: unknown, exec: ToolRunContext): Promise<{ recorded: true }> {
      const violations = validateJsonSchemaValue(schema, args)
      if (violations.length > 0) throw new ToolArgsError(violations)
      staged.set(exec, { value: args })
      exec.concludeTurn()
      return Promise.resolve({ recorded: true })
    },
  })
  agentCtx.systemPrompt.section({ name: `tool:${SUBMIT_TOOL}`, order: agentCtx.systemPrompt.getSectionOrder('STRUCTURED_OUTPUT'), text: SUBMIT_INSTRUCTION })
  agentCtx.tools.guard(exec => captured === undefined ? undefined : `result already recorded: the task is complete, so \`${exec.name}\` is not executed`)
  agentCtx.on('tools/result', (exec, result) => {
    if (exec.name !== SUBMIT_TOOL) return
    const entry = staged.get(exec)
    if (!entry) return
    staged.delete(exec)
    if (result.isError) return
    if (captured === undefined) captured = { value: entry.value }
  })
  return { captured: () => captured, reset: () => { captured = undefined } }
}

export function isInfrastructureFailure(result: TurnResult): boolean {
  if (!result.error) return false
  return result.turnEnd === 'error' && result.usage.input_tokens === 0 && result.text.length === 0
}
