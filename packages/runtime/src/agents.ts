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
import type { TextStreams } from './textstream.ts'
import { DEFAULT_BACKGROUND_FLOOR_MS, Semaphore } from './mutex.ts'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolArgsError, validateJsonSchemaValue, type ObjectJsonSchema, type ToolDefinition, type ToolRunContext, type ToolGuard } from '@deepseek-ai/dsh-tools'
import type { ModelRoute } from './config.ts'
import type { Priority } from '@companai/domain'
import { TurnCompaction, type AgentCompaction, type SessionLike } from './compaction.ts'
export type { AgentCompaction } from './compaction.ts'

export const SUBMIT_TOOL = 'companai_submit'
/**
 * A tool result can fail because the persona called it wrongly, or because the company refused the call — the
 * wrap-up closing the research tools, the write gate holding a write, a second `companai_submit` after the result
 * was already recorded. Only the first kind says anything about how well the persona uses tools, so a refusal the
 * company itself issued is counted apart from it. The guard returns its reason as the result text, so the reason
 * is what identifies it.
 */
export const RESULT_ALREADY_RECORDED = 'result already recorded'

const SUBMIT_INSTRUCTION = `When your work is complete you MUST report the result by calling the \`${SUBMIT_TOOL}\` tool with arguments matching its parameter schema exactly. A plain text answer does not count as a result.`

/**
 * What the company says into a turn that is already running: a steer, a deadline, a message from another persona.
 *
 * Declared as this producer's own kind because the harness has no catch-all `plugin` source — every producer names
 * itself, so a transcript can say who spoke rather than that a plugin did.
 */
export interface CompanaiMessageSource {
  readonly kind: 'companai'
  /** A runtime account shown without expanding the row (`notice` context form). */
  readonly form: 'notice'
  /** One-line account of what the company said. */
  readonly summary: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    companai: CompanaiMessageSource
  }
}

export interface UsageReport { provider: string; model: string; usage: TokenUsage; sessionId: string }

/**
 * Harness-owned prompt openers a company persona has no use for: who runs it, where the harness source is, and the
 * Web GUI it is not looking at. Shadowed per agent — the console's own sessions keep them.
 */
const SHADOWED_HARNESS_SECTIONS = ['harness:identity', 'harness:source', 'app:web-surface'] as const

export interface AgentSpec {
  label: string
  /**
   * Called once with the harness session id, before the agent runs. Trace capture binds the turn's keys to it:
   * the agent loop's own model calls happen far from the caller, and the session is what identifies them.
   */
  onSession?: (sessionId: string) => void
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
  /**
   * Absolute paths beneath `cwd` the kernel sandbox must keep read-only for this turn — a project's `Protected
   * folder`s. Resolved when the session starts, so a grant that arrives mid-turn cannot widen it.
   */
  readOnlyRoots?: string[]
  /** Structured result contract; the agent finishes by calling `companai_submit`. */
  outputSchema?: ObjectJsonSchema
  cwd?: string
  maxTokens?: number
  parentSession?: string
  /** Meter usage (called once per assistant message). */
  onUsage?: (report: UsageReport) => void
  /** Which work this turn is: `background` yields the Endpoint queue to project work, up to the floor. Default `foreground`. */
  priority?: Priority
  /**
   * How many tokens the model behind this route accepts in one request. A tool-using turn resends the whole session
   * every time, so a long step grows its own request until the Endpoint refuses it — the watchdog below uses this to
   * close the tools first and ask for the result while there is still room for it.
   */
  contextWindow?: number
  /** Fractions of the context window and of the turn's wall clock at which the tools are closed. */
  wrapUp?: { contextFraction: number; timeFraction: number }
  /**
   * Share of the `Answer ceiling` at which the persona is warned that its next answer may be cut off. A message that
   * reaches the ceiling is truncated mid-sentence and publishes nothing, so the warning is what turns a lost step into
   * a shorter answer or a raised ceiling.
   */
  answerSoftFraction?: number
  /** The highest ceiling this persona may raise itself to. Absent (or at/below `maxTokens`) means it may not raise it. */
  ceilingLimit?: number
  /** Told when the persona raised its own ceiling, so the caller can make it outlast this agent (the stage keeps it). */
  onCeilingRaise?: (maxTokens: number, reason: string) => void
  /**
   * Whether the work this turn belongs to has run out of tokens — its `Usage cap`, or the `Stage split` in force.
   * Asked after every answer, so the turn that crosses the cap is wrapped up and publishes what it has instead of
   * being cancelled between steps. Returns the sentence the persona is told, or `undefined` while there is room.
   */
  outOfTokens?: () => string | undefined
  /**
   * The research tools were closed early — the context is nearly full, the wall clock nearly spent, or the work ran
   * out of tokens. Everything the persona writes after this it writes with fewer options than the prompt implies,
   * which is a fact a later training set has to be able to see.
   */
  onWrapUp?: (reason: 'context' | 'time' | 'usage' | 'tools') => void
  /**
   * `Compaction`: shorten this turn's history when the request grows past a share of the window, so the step goes
   * on rather than being wrapped up (see `compaction.ts`). Absent means the turn is never compacted, which is what
   * a turn on an Endpoint that reports no context window gets.
   */
  compaction?: AgentCompaction
}

/** The tool a persona calls when its answer does not fit the `Answer ceiling`. */
export const CEILING_TOOL = 'companai_request_answer_ceiling'

/**
 * What a raise request is granted. Never below what the persona already has, never above the limit the caller set,
 * and a request beyond that limit is capped rather than refused — the persona then knows the real number it has.
 */
export function grantCeiling(requested: number, current: number, limit: number): { granted: number; capped: boolean } {
  const top = Math.max(current, limit)
  const wanted = Math.max(current, Math.floor(requested))
  return { granted: Math.min(wanted, top), capped: wanted > top }
}

/**
 * Tools the watchdog never closes. Closing the research tools is the point; closing the two ways a persona hands its
 * work back would only trade a cancelled step for one that "produced no artefact".
 */
const REPORTING_TOOLS = new Set([SUBMIT_TOOL, 'companai_publish_artefact'])

/** What the watchdog tells a persona when it closes the tools mid-turn. */
export const WRAPUP_CONTEXT = 'Your context is nearly full: the research tools are closed for this turn. Publish what you have with companai_publish_artefact and finish with companai_submit — one more lookup and the request would be refused outright, losing the whole step.'
export const WRAPUP_USAGE = 'This work has spent the tokens it was given: the research tools are closed for this turn. Publish what you have with companai_publish_artefact and finish with companai_submit — what comes after this turn waits for a person to give the work more, and a step that publishes nothing leaves them nothing to judge that by.'
export const WRAPUP_TOOLS = 'This turn has made as many tool calls as one turn may: the research tools are closed. Publish what you have with companai_publish_artefact and finish with companai_submit; say in the summary what was not done.'
export const WRAPUP_TIME = 'The time for this turn is nearly spent: the research tools are closed. Publish what you have with companai_publish_artefact and finish with companai_submit; what you could not verify belongs in the result as an open question, not in another lookup.'
const DEFAULT_WRAPUP = { contextFraction: 0.75, timeFraction: 0.8 }
/** Share of the Answer ceiling at which a persona is warned, by default. */
const DEFAULT_ANSWER_SOFT_FRACTION = 0.9

/**
 * The request size at which a turn's tools are closed: a share of what is left of the context window once the answer
 * has its room. Zero means "no ceiling" — an Endpoint that reports no context window is not guessed at.
 */
export function wrapUpCeiling(contextWindow: number | undefined, maxTokens: number, fraction: number): number {
  if (!contextWindow || contextWindow <= maxTokens) return 0
  return Math.max(1, Math.floor((contextWindow - maxTokens) * fraction))
}

/** The smallest `Answer ceiling` worth asking for: below this a turn cannot finish a sentence, let alone an artefact. */
export const MIN_ANSWER_CEILING = 256

/**
 * An `Answer ceiling` the Endpoint will actually accept: never more than the model can write in one answer, and
 * never more than the whole context window when the Endpoint reports no output maximum of its own.
 *
 * A ceiling above either number is not a generous ceiling, it is a rejected request: the server answers 400 and the
 * turn publishes nothing, and a ceiling at or above the context window also switches off the wrap-up watchdog
 * ({@link wrapUpCeiling} has no room left to compute), so the conversation grows until the context is exceeded.
 * That is the failure this clamp exists to prevent — raising a stage past the model's maximum used to make every
 * turn of that stage fail, which reads exactly like a ceiling that is too low.
 */
export function clampCeiling(wanted: number, model?: { maxTokens?: number; contextWindow?: number }): number {
  const hard = model?.maxTokens ?? model?.contextWindow
  const capped = hard !== undefined ? Math.min(wanted, hard) : wanted
  return Math.max(MIN_ANSWER_CEILING, Math.round(capped))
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
  /** Tool calls that came back a failure the persona caused — the count, and which tools they were. */
  toolErrors: number
  toolsFailed: Record<string, number>
  /** Calls the company itself refused (wrap-up, the write gate, a second submit). Not the persona's doing. */
  toolRefusals: number
  /**
   * Whether the persona reported its result the way it was told to: `companai_submit` called with arguments that
   * matched the step's output schema. Absent when the step had no structured contract, or the persona never called it
   * — which is itself the answer to a different question (`structured`).
   */
  submitSchemaValid?: boolean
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
  constructor(private readonly ctx: Context, private defaults: { maxTokens: number; stepTimeoutMs: number; cwd: string; temperature?: number | undefined; topP?: number | undefined; topK?: number | undefined; seed?: number | undefined; maxConcurrentPerProvider?: number; workerConcurrentPerProvider?: number; backgroundFloorMs?: number; maxToolCallsPerTurn?: number }, readonly streams?: TextStreams) {}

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

  /** Release the session's live-text sink when its agent never came into existence to be disposed. */
  private async created(sessionId: string, creating: Promise<AgentHandle>): Promise<AgentHandle> {
    try { return await creating } catch (error) { this.streams?.release(sessionId); throw error }
  }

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
    spec.onSession?.(sessionId)
    // What the persona is writing, as it writes it. The session log no longer carries a per-delta event — an
    // assistant message embeds the stream it was folded from and lands once the answer is finished — so the live
    // surfaces read the deltas off the `llm/stream` waterfall instead ({@link TextStreams}).
    this.streams?.bind(sessionId, text => hooks.current.onText?.(text))
    ctx.logger.info('companai agent %s → %s/%s (session %s)', spec.label, spec.route.provider, spec.route.model, sessionId.slice(0, 8))

    // Whether the tools are still open this turn, and the request size at which they are taken away. Reset on every
    // `send`, so a meeting participant's next turn starts with its tools back.
    const wrap = { ...DEFAULT_WRAPUP, ...(spec.wrapUp ?? {}) }
    /**
     * The Answer ceiling this agent writes under. It starts at what the caller staffed it with and the persona may
     * raise it up to `ceilingLimit` with {@link CEILING_TOOL}; the `agent/request` waterfall below puts the current
     * value on every request, so a raise reaches the very next answer rather than the next step.
     */
    const answer = { ceiling: spec.maxTokens ?? this.defaults.maxTokens, warned: false, raises: 0 }
    const softFraction = spec.answerSoftFraction ?? DEFAULT_ANSWER_SOFT_FRACTION
    let live: Agent | undefined
    const calls = { n: 0 }
    const watchdog: { closed?: string; ceiling: number } = {
      // Room for the answer itself is kept free: a window full of prompt has nowhere to put the reply.
      ceiling: wrapUpCeiling(spec.contextWindow, spec.maxTokens ?? this.defaults.maxTokens, wrap.contextFraction),
    }

    /**
     * `Compaction` for this agent. It reads the live session through `live`, which is set the moment the harness
     * hands the agent back — the pass only ever runs inside a turn, long after that.
     */
    let scope: Context | undefined
    const compaction = new TurnCompaction({
      spec: () => spec.compaction,
      session: () => live?.session as unknown as SessionLike | undefined,
      answerCeiling: () => answer.ceiling,
      contextWindow: () => spec.contextWindow,
      scope: () => scope,
      // Nothing left to take means the next request will not fit either: the turn publishes now rather than
      // spending one more full-price request to find that out.
      onExhausted: () => {
        if (watchdog.closed) return
        watchdog.closed = WRAPUP_CONTEXT
        spec.onWrapUp?.('context')
        spec.onIncident?.({ kind: 'error', detail: 'compaction freed too little — tools closed, asked for the result', sessionId })
      },
      onError: error => {
        ctx.logger.warn('companai agent %s: compaction pass failed, the turn continues uncompacted: %o', spec.label, error)
        spec.onIncident?.({ kind: 'error', detail: `compaction failed: ${String(error).slice(0, 200)}`, sessionId })
      },
    })

    // A creation that throws — a route with no adapter, a tool that will not register — must not leave the live-text
    // sink behind: nothing would ever dispose this agent, and the sink would hold the hooks closure for the life of
    // the process and cost a map lookup on every delta of every other session.
    const handle: AgentHandle = await this.created(sessionId, ctx.agents.create({
      sessionId,
      meta: { cwd: spec.cwd ?? this.defaults.cwd, ...(spec.parentSession ? { parentSession: SessionId(spec.parentSession) } : {}) },
      // The sampler the company chose travels with the session. `AgentOptions` carries it now, so the loop seeds
      // its request header from it and every request of the session goes out pinned — where it used to be put on
      // one waterfall late, because the header had nowhere to carry it and the frozen request refused it.
      agentOptions: {
        provider: spec.route.provider, model: spec.route.model, maxTokens: spec.maxTokens ?? this.defaults.maxTokens,
        ...(this.defaults.temperature !== undefined ? { temperature: this.defaults.temperature } : {}),
        ...(this.defaults.topP !== undefined ? { topP: this.defaults.topP } : {}),
        ...(this.defaults.topK !== undefined ? { topK: this.defaults.topK } : {}),
        ...(this.defaults.seed !== undefined ? { seed: this.defaults.seed } : {}),
      },
      setup: (agentCtx: Context) => {
        scope = agentCtx
        // The deployment persona is two sections now, a prefix and a suffix around the harness's own content. A
        // persona of this company is not an addition to that content, so it takes the prefix — first, ahead of
        // everything — and a scoped section shadows the global one of the same name.
        agentCtx.systemPrompt.section({ name: PERSONA_PREFIX_SECTION, order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'), text: spec.persona })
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
        agentCtx.tools.guard(execution => {
          if (execution.name === SUBMIT_TOOL) return undefined
          // How many calls this turn has made. A step on the box made 162 in one turn and spent 35 million tokens
          // doing it; past the cap the tools close and the turn is asked for what it has, like the other watchdogs.
          const cap = runner.defaults.maxToolCallsPerTurn ?? 0
          if (!REPORTING_TOOLS.has(execution.name)) {
            calls.n++
            if (cap > 0 && calls.n > cap && !watchdog.closed) {
              watchdog.closed = WRAPUP_TOOLS
              spec.onWrapUp?.('tools')
              spec.onIncident?.({ kind: 'error', detail: `tool-call watchdog: ${calls.n - 1} calls this turn — tools closed, asked for the result`, sessionId })
            }
          }
          if (watchdog.closed && !hooks.current.toolsClosed) return REPORTING_TOOLS.has(execution.name) ? undefined : watchdog.closed
          return hooks.current.toolsClosed
        })
        for (const tool of spec.scopedTools ?? []) agentCtx.tools.register(tool)
        // Every request carries the ceiling as it stands now, not as the first request logged it: the persona may
        // raise it mid-turn, and the loop would otherwise send what the first request logged. The sampler is not
        // set here any more — it is on `agentOptions` and therefore already in the header this returns.
        agentCtx.on('agent/request', async (_payload, next) => {
          const config = await next()
          // `Compaction` happens here because this is the last await before the loop sends, and because the pass
          // writes to the session rather than to the request: the loop derived this request's messages already, so
          // what a pass frees reaches the request after it (see `compaction.ts`).
          await compaction.run()
          return { ...config, maxTokens: answer.ceiling }
        })
        if (spec.compaction) compaction.registerPin(agentCtx)

        if (spec.ceilingLimit !== undefined && spec.ceilingLimit > answer.ceiling) agentCtx.tools.register(defineTool({
          name: CEILING_TOOL,
          description: `Raise your Answer ceiling — how many tokens ONE answer of yours may be. An answer that reaches the ceiling is cut off mid-sentence and publishes nothing, so ask for more BEFORE you write the long one, and say what you are about to write. The raise applies to your very next answer. You may not go past ${spec.ceilingLimit} tokens; writing in several shorter artefacts is always allowed instead.`,
          parameters: {
            max_tokens: { type: 'number', required: true, description: 'The ceiling you need for one answer.' },
            reason: { type: 'string', required: true, description: 'What you are about to write that does not fit the ceiling you have.' },
          },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) {
            const { granted, capped } = grantCeiling(Number(args.max_tokens), answer.ceiling, spec.ceilingLimit!)
            if (granted <= answer.ceiling) return `your Answer ceiling stays ${answer.ceiling} tokens (the most you may have is ${spec.ceilingLimit}). Publish the work in several shorter artefacts instead.`
            const from = answer.ceiling
            answer.ceiling = granted
            answer.warned = false
            answer.raises++
            spec.onCeilingRaise?.(granted, String(args.reason ?? ''))
            spec.onIncident?.({ kind: 'error', detail: `answer ceiling raised ${from} → ${granted}: ${String(args.reason ?? '').slice(0, 200)}`, sessionId })
            return `Answer ceiling raised from ${from} to ${granted} tokens, from your next answer on${capped ? ` (you asked for more; ${spec.ceilingLimit} is the most you may have)` : ''}.`
          },
        }))
        if (spec.outputSchema) capture = attachStructured(agentCtx, spec.outputSchema)
        agentCtx.on('session/event', (_session, event) => {
          const h = hooks.current
          h.onEvent?.(event)
          if (event.type === 'tool/call') h.onToolCall?.(event.data.name, event.data.arguments)
          else if (event.type === 'assistant/message' && event.data.usage) {
            spec.onUsage?.({ provider: event.data.message.source.provider, model: event.data.message.source.model, usage: event.data.usage, sessionId })
            // What the last request actually cost in context: the input plus whatever was read from cache is the whole prompt.
            const u = event.data.usage as unknown as { inputTokens?: number; input_tokens?: number; cacheReadTokens?: number; cache_read_tokens?: number; outputTokens?: number; output_tokens?: number }
            const prompt = (u.inputTokens ?? u.input_tokens ?? 0) + (u.cacheReadTokens ?? u.cache_read_tokens ?? 0)
            // What that request was really worth: the characters the pass measured, and the tokens the provider
            // counted for them. One division per answer is the whole calibration.
            compaction.observeUsage(prompt)
            const out = (u.outputTokens ?? u.output_tokens ?? 0)
            // The soft Answer ceiling: this answer came close, so the next one is warned before it is cut off.
            if (!answer.warned && out >= Math.floor(answer.ceiling * softFraction)) {
              answer.warned = true
              const canRaise = spec.ceilingLimit !== undefined && spec.ceilingLimit > answer.ceiling
              live?.inject(createUserMessage({
                content: [{ type: 'text', text: `Your last answer used ${out} of the ${answer.ceiling} tokens one answer may be (the Answer ceiling). An answer that reaches it is cut off mid-sentence and publishes nothing. Either finish now — publish what you have in several shorter artefacts — or, if the next answer genuinely needs to be longer, call ${CEILING_TOOL} first with the number you need and why${canRaise ? '' : ' (not available to you here: write it shorter or in parts)'}.` }],
                source: { kind: 'companai', form: 'notice', summary: 'answer ceiling nearly reached' },
              }))
              spec.onIncident?.({ kind: 'error', detail: `answer ceiling soft limit: ${out}/${answer.ceiling} tokens — persona warned`, sessionId })
            }
            // The work's own tokens, checked where the answer that spent them was just booked: the turn wraps up and
            // publishes, and what stops is the *next* turn (see `Usage cap` in `CONTEXT.md`).
            if (!watchdog.closed) {
              const out = spec.outOfTokens?.()
              if (out) {
                watchdog.closed = WRAPUP_USAGE
                spec.onWrapUp?.('usage')
                spec.onIncident?.({ kind: 'error', detail: `usage watchdog: ${out} — tools closed, asked for the result`, sessionId })
                ctx.logger.info('companai agent %s: usage watchdog — %s', spec.label, out)
              }
            }
            if (watchdog.ceiling && prompt >= watchdog.ceiling && !watchdog.closed) {
              watchdog.closed = WRAPUP_CONTEXT
              spec.onWrapUp?.('context')
              spec.onIncident?.({ kind: 'error', detail: `context watchdog: ${prompt} of ${spec.contextWindow} tokens — tools closed, asked for the result`, sessionId })
              ctx.logger.info('companai agent %s: context watchdog at %d/%d tokens — tools closed', spec.label, prompt, spec.contextWindow ?? 0)
            }
          } else if ((event.type as string) === 'llm/retry') {
            const d = event.data as unknown as { retry?: number; maxRetries?: number; failure?: { code?: string; message?: string } }
            spec.onIncident?.({ kind: 'retry', detail: `retry ${d.retry ?? '?'}/${d.maxRetries ?? '?'}: ${d.failure?.code ?? ''} ${d.failure?.message ?? ''}`.trim(), sessionId })
          } else if (event.type === 'turn/end' && event.data.reason.kind === 'error') {
            spec.onIncident?.({ kind: 'error', detail: `${event.data.reason.error.code}: ${event.data.reason.error.message}`, sessionId })
          }
        })
      },
    }))
    const agent = handle.agent
    live = agent
    // Nobody sits behind a persona to click "allow": an operation the sandbox would need approval for is rejected at
    // once (the model gets the denial and works within the project folder) instead of waiting for an answer until the
    // step's timeout. Same setting the harness applies to its own delegated subagents.
    ;(agent.session as unknown as { append(type: string, data: unknown): void }).append('approval/policy', { policy: 'never', source: 'delegation' })
    // The kernel's own carve-outs for this turn. The guard in front of it explains and scopes; this is what stops.
    if (spec.readOnlyRoots?.length) (agent.session as unknown as { append(type: string, data: unknown): void }).append('sandbox/read-only-roots', { roots: spec.readOnlyRoots, source: 'delegation' })
    const runner = this
    const persona: PersonaAgent = {
      sessionId, agent, route: spec.route,
      async send(prompt, turnHooks = {}) {
        hooks.current = turnHooks
        capture?.reset()
        compaction.resetTurn()
        calls.n = 0
        delete watchdog.closed
        const startSeq = agent.session.seq as number
        const ac = new AbortController()
        const timeoutMs = turnHooks.timeoutMs ?? runner.defaults.stepTimeoutMs
        /** Whether this turn has a wall clock at all. 0 (or less) means it runs until it is done. */
        const timed = timeoutMs > 0
        const onAbort = () => agent.cancel({ kind: 'hook', reason: 'companai aborted' })
        turnHooks.signal?.addEventListener('abort', onAbort, { once: true })
        let hung = false
        // One slot per Endpoint for the whole turn: many personas at once must not turn into a request storm on a local model.
        const queuedAt = Date.now()
        const release = await runner.pool(spec.route, spec.label).acquire(spec.priority ?? 'foreground')
        // The Endpoint's Allowance is not claimed here. A turn is not a unit a provider bills in — it is as many
        // requests as its tool loop needs — so the rate is claimed per request, around each one, in `admission.ts`.
        const queuedMs = Date.now() - queuedAt
        // The clock starts when the Endpoint admits the turn, not when it joins the queue: a background turn held
        // back by the floor would otherwise spend its whole timeout waiting and be cancelled the moment it got in.
        // A turn may have no clock at all (`timeoutMs` 0), which is what a step on hardware the company owns gets:
        // there is nothing to save by cutting a persona off mid-thought, and a cut-off turn publishes nothing.
        // What still bounds such a turn is the context watchdog below and the Endpoint's own stream idle timeout —
        // a provider that stops sending is a dead stream, not a slow one.
        const timer = timed ? setTimeout(() => { ac.abort('timeout'); agent.cancel({ kind: 'hook', reason: `companai timeout after ${timeoutMs}ms` }) }, timeoutMs) : undefined
        // Long before that: close the tools and ask for the result. A step cancelled at its timeout publishes nothing,
        // however much it found — this is what turns those minutes into an artefact instead of a failed run.
        const wrapTimer = timed ? setTimeout(() => {
          if (watchdog.closed || turnHooks.toolsClosed) return
          watchdog.closed = WRAPUP_TIME
          spec.onWrapUp?.('time')
          spec.onIncident?.({ kind: 'error', detail: `time watchdog at ${Math.round(wrap.timeFraction * 100)}% of ${timeoutMs}ms — tools closed, asked for the result`, sessionId })
          ctx.logger.info('companai agent %s: time watchdog — tools closed with %dms left', spec.label, Math.round(timeoutMs * (1 - wrap.timeFraction)))
        }, Math.max(1_000, Math.floor(timeoutMs * wrap.timeFraction))) : undefined
        try {
          agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
          // Hard bound: cancel at the timeout, then give the loop a grace period to drain; never wait forever on a
          // stuck provider. An untimed turn waits for the loop itself, which ends when the provider's stream does.
          if (timed) {
            hung = !(await Promise.race([agent.whenIdle().then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), timeoutMs + 30_000))]))
            if (hung) agent.cancel({ kind: 'hook', reason: 'companai hard timeout' })
          } else await agent.whenIdle()
        } finally {
          release()
          if (timer) clearTimeout(timer)
          if (wrapTimer) clearTimeout(wrapTimer)
          turnHooks.signal?.removeEventListener('abort', onAbort)
          hooks.current = {}
        }
        const endSeq = agent.session.seq as number
        const events = agent.session.snapshotEvents(startSeq as never)
        // The refusals this turn could have issued: the two watchdogs, and whatever the caller closed the tools with.
        const result = summarize(events, sessionId, spec.route, startSeq, endSeq, [WRAPUP_CONTEXT, WRAPUP_TIME, turnHooks.toolsClosed].filter((r): r is string => Boolean(r)))
        result.queuedMs = queuedMs
        if (hung) result.error = `agent hung: no idle after ${timeoutMs + 30_000}ms (cancelled)`
        else if (ac.signal.aborted && !result.error) result.error = `timeout after ${timeoutMs}ms`
        const captured = capture?.captured()
        if (captured) result.structured = captured.value
        return result
      },
      inject(text) { agent.inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'companai', form: 'notice', summary: text.slice(0, 100) } })) },
      cancel(reason) { agent.cancel({ kind: 'hook', reason }) },
      async dispose() { runner.live.delete(sessionId); runner.streams?.release(sessionId); await handle.dispose() },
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

/** The turn summary, exposed so the facts it derives can be tested without booting a harness agent. */
export const summarizeForTest = (events: readonly SessionEvent[], sessionId: string, route: ModelRoute, startSeq: number, endSeq: number, refusals: string[] = []): TurnResult => summarize(events, sessionId, route, startSeq, endSeq, refusals)

function summarize(events: readonly SessionEvent[], sessionId: string, route: ModelRoute, startSeq: number, endSeq: number, refusals: string[] = []): TurnResult {
  const texts: string[] = []
  const toolCalls: { name: string; arguments: string }[] = []
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
  let turnEnd = 'unknown'
  let error: string | undefined
  let retries = 0
  // How the persona handled its tools, which is one of the things a later training set is judged on. A result
  // carries no tool name, so the call it answers is remembered by its id.
  const calledBy = new Map<string, string>()
  const toolsFailed: Record<string, number> = {}
  const refused = [...refusals, RESULT_ALREADY_RECORDED].filter(Boolean)
  let toolErrors = 0
  let toolRefusals = 0
  let submitCalled = false
  let submitSchemaValid: boolean | undefined
  for (const e of events) {
    if ((e.type as string) === 'llm/retry') retries++
    if (e.type === 'tool/result') {
      const name = calledBy.get(String(e.data.message.source.callId)) ?? 'unknown'
      const failed = e.data.error !== undefined || e.data.message.content.some(b => (b as { isError?: boolean }).isError === true)
      const text = e.data.message.content.map(b => (b as { text?: string }).text ?? '').join(' ')
      const ourRefusal = failed && refused.some(r => text.includes(r))
      if (failed) {
        if (ourRefusal) toolRefusals++
        else { toolErrors++; toolsFailed[name] = (toolsFailed[name] ?? 0) + 1 }
      }
      // `companai_submit` validates its arguments against the step's output schema, so a failed result on it is
      // the persona getting the reporting contract wrong. A submit the company itself refused says nothing about
      // the contract — the commonest is a second submit after the first already recorded the result.
      if (name === SUBMIT_TOOL && !ourRefusal) submitSchemaValid = !failed
    }
    if (e.type === 'assistant/message') {
      const t = e.data.message.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
      if (t.trim()) texts.push(t)
      if (e.data.usage) {
        usage.input_tokens += e.data.usage.inputTokens
        usage.output_tokens += e.data.usage.outputTokens
        usage.cache_read_tokens += e.data.usage.cacheReadTokens ?? 0
        usage.cache_write_tokens += e.data.usage.cacheWriteTokens ?? 0
      }
    } else if (e.type === 'tool/call') {
      toolCalls.push({ name: e.data.name, arguments: e.data.arguments })
      calledBy.set(String(e.data.callId), e.data.name)
      if (e.data.name === SUBMIT_TOOL) submitCalled = true
    }
    else if (e.type === 'turn/end') {
      turnEnd = e.data.reason.kind
      if (e.data.reason.kind === 'error') error = `${e.data.reason.error.code}: ${e.data.reason.error.message}`
      else if (e.data.reason.kind === 'aborted') error = `aborted (${JSON.stringify(e.data.reason.reason)})`
      else if (e.data.reason.kind === 'max-tokens') error = 'max-tokens reached'
    }
  }
  return {
    sessionId, text: texts.join('\n\n').trim(), usage, toolCalls, retries, turnEnd, ...(error ? { error } : {}),
    toolErrors, toolsFailed, toolRefusals,
    ...(submitCalled && submitSchemaValid !== undefined ? { submitSchemaValid } : {}),
    route, startSeq, endSeq,
  }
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
