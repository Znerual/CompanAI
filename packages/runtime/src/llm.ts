/** Direct model calls (no agent): facilitator decisions, summaries, JSON extraction. */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage, ReasoningEffortId, type Message, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ModelRoute } from './config.ts'
import type { Attribution } from './core.ts'

export interface DirectCallResult { text: string; usage?: TokenUsage; route: ModelRoute; finish: string }

/** The Tier a direct call runs on. A direct call names the Tier, never one route: the Candidates are the core's to order. */
export type DirectTier = 'primary' | 'utility'

/**
 * A direct call that produced no answer, and what kind of nothing it was.
 *
 * `endpoint` is worth another Candidate — the stream failed before the model said anything. `empty` is not: the model
 * answered, in reasoning tokens, and spent the budget doing it. Another Endpoint serving the same model would think
 * just as hard, so the fix is the budget or the thinking, never a second Candidate.
 */
export class DirectCallError extends Error {
  constructor(readonly kind: 'endpoint' | 'empty', message: string, readonly route: ModelRoute) {
    super(message)
    this.name = 'DirectCallError'
  }
}

/**
 * What a direct JSON call is floored at: enough for a reasoning model to think *and* answer.
 *
 * Not 2000, and not lower just because the Endpoint was asked not to think: that request is expressed per Endpoint
 * (`chat_template_kwargs`), so the next Endpoint in the chain will honour nothing of the kind. The budget is the one
 * lever that works everywhere, and it has to cover a full chain of thought about a real prompt before the first
 * character of the answer.
 */
export const DIRECT_JSON_MIN_TOKENS = 4000

export class DirectLlm {
  constructor(private readonly ctx: Context) {}
  /**
   * Set by the core: what a direct call's tokens are booked to, when the caller names it. A call with no attribution
   * is Unattributed rather than hidden, which is the glossary's rule; a call made for a project should not be either.
   */
  book?: (usage: TokenUsage, route: ModelRoute, attribution: Attribution) => void
  /**
   * Set by the core: run the call with the keys a `Trace` is written under. A direct call belongs to no harness
   * session, so the async context is the only thing that can say whose work it was — and a Trace whose usage row
   * carries keys it does not carry itself would break the one-to-one join ADR 0013 rests on.
   */
  attribute?: <T>(attribution: Attribution, fn: () => Promise<T>) => Promise<T>
  /**
   * Set by the core from `agents.temperature`: the sampling temperature the company chooses for its own direct
   * calls. Unset means the Endpoint's own default answers, which is a setting nobody here chose and nobody here
   * records a change to — a `Trace` says which of the two it was (`sampler_pinned`) rather than implying either.
   * The agent loop cannot be pinned the same way: the harness's `AgentOptions` carries no sampling settings.
   */
  temperature?: number
  /** Set by the core: the Candidates of a Tier, in the order a direct call walks them. */
  candidates?: (tier: DirectTier) => ModelRoute[]
  /** Set by the core: whether this Candidate fits what the caller has left to spend. */
  affordable?: (route: ModelRoute, attribution: Attribution, promptChars: number) => { ok: true } | { ok: false; reason: string }
  /**
   * Set by the core: what a failure text says about an Endpoint. `ignored` means it says nothing, and a Candidate
   * that failed that way is not worth leaving. This only reads the error — a direct call never counts a failure
   * against an Endpoint, because demoting the company's hosting on the strength of one 300-token call would move
   * every turn on the evidence of the least important request the company makes.
   */
  classifyFailure?: (error: string) => string
  /**
   * Whether this exact model offers `off` as an effort one can select.
   *
   * Most do not, and that is not the same as being unable to stop thinking: pi-ai offers `off` only for models it
   * does not treat as reasoning models, and asking a reasoning model for it *throws*
   * `UNSUPPORTED_REASONING_EFFORT`, failing the call outright. For those, thinking is turned off by naming no effort
   * at all — which, with the Endpoint's `chat_template_kwargs` mapping, is what puts `enable_thinking: false` on the
   * wire. So this asks before it names anything, and says nothing when the answer is no.
   */
  private async wantsNoReasoning(route: ModelRoute): Promise<boolean> {
    try {
      const info = await this.ctx.llm.resolveModelInfo(route.provider, route.model)
      return Boolean(info.reasoning?.efforts.some(e => String(e.id) === 'off'))
    } catch {
      // A model that cannot even be described is one to call plainly.
      return false
    }
  }

  /** Set by the core: record a Candidate declined on cost, or a switch to the next one. */
  onRouteEvent?: (type: 'declined' | 'failover' | 'failover-declined', payload: Record<string, unknown>) => void

  /**
   * Every call goes through here, so naming the attribution books the tokens and keys the Trace in one place. A
   * call with no attribution still opens a context, an empty one: that is what marks the call as the company's,
   * and the waterfall keeps no record of a call nobody opened a context for.
   */
  private run<T>(attribution: Attribution | undefined, fn: () => Promise<T>): Promise<T> {
    return this.attribute ? this.attribute(attribution ?? {}, fn) : fn()
  }

  /**
   * One direct call, walking the Tier's Candidates while the failures are the Endpoint's own.
   *
   * The walk stops at the Tier: a call the company asked for cheaply must not quietly become an expensive one by
   * borrowing a richer Tier's models. A Candidate is taken only while the caller's remaining cap covers it, the
   * same gate an agent turn passes — a direct call that ignores the cap is a hole in the cap, however small the call.
   */
  async text(tier: DirectTier, system: string, user: string, opts: DirectCallOptions = {}): Promise<DirectCallResult> {
    return this.run(opts.attribution, () => this.walk(tier, system, user, opts))
  }

  private async walk(tier: DirectTier, system: string, user: string, opts: DirectCallOptions): Promise<DirectCallResult> {
    const chain = this.candidates?.(tier) ?? []
    if (!chain.length) throw new Error(`no candidate endpoint for the ${tier} tier`)
    const attribution = opts.attribution ?? {}
    let declined = ''
    let last: DirectCallError | undefined
    for (const route of chain) {
      const afford = this.affordable?.(route, attribution, system.length + user.length) ?? { ok: true }
      if (!afford.ok) {
        declined = afford.reason
        this.onRouteEvent?.(last ? 'failover-declined' : 'declined', { route, tier, reason: afford.reason, ...(last ? { error: last.message } : {}) })
        continue
      }
      if (last) this.onRouteEvent?.('failover', { from: last.route, to: route, tier, error: last.message })
      try {
        return await this.textNow(route, system, user, opts)
      } catch (e) {
        // Only a failure that says something about the Endpoint is worth another Candidate. A model that thought its
        // budget away, or a prompt the provider rejected, would do the same thing on the next Candidate and bill twice.
        if (!(e instanceof DirectCallError) || e.kind !== 'endpoint') throw e
        if (this.classifyFailure?.(e.message) === 'ignored') throw e
        last = e
      }
    }
    if (last) throw last
    throw new Error(`no affordable endpoint for a ${tier} direct call: ${declined}`)
  }

  private async textNow(route: ModelRoute, system: string, user: string, opts: DirectCallOptions): Promise<DirectCallResult> {
    const messages: Message[] = [createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } })]
    // What the caller asked for, else what the company chose, else the Endpoint's own default.
    const temperature = opts.temperature ?? this.temperature
    const maxTokens = opts.maxTokens ?? 2048
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('direct llm call timed out')), opts.timeoutMs ?? 120_000)
    const onAbort = () => ac.abort(opts.signal?.reason)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const noReasoning = opts.reasoning === 'off' && await this.wantsNoReasoning(route)
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of this.ctx.llm.stream({
        provider: route.provider, model: route.model, messages, system, maxTokens,
        ...(noReasoning ? { reasoningEffort: ReasoningEffortId('off') } : {}),
        ...(temperature !== undefined ? { temperature } : {}), signal: ac.signal,
      })) {
        assembler.push(chunk)
      }
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new DirectCallError('endpoint', `llm ${route.provider}/${route.model} failed: ${finish.failure.code} ${finish.failure.message}`, route)
    const text = assembler.blocks().filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
    if (assembler.usage && opts.attribution) this.book?.(assembler.usage, route, opts.attribution)
    // An answer with nothing in it is a failure, whatever the model spent the budget on: downstream it looks exactly
    // like a model that said nothing, and the JSON parser then blames the prompt for what the budget did. Say what
    // actually happened, and name the budget, because the budget is usually the fix. Reasoning is called out when
    // the Endpoint reported it, but an answer that is empty for any other reason is no better to receive.
    if (!text) {
      const reasoned = assembler.blocks().some(b => b.type === 'reasoning')
      throw new DirectCallError('empty', `llm ${route.provider}/${route.model} returned ${reasoned ? 'only reasoning, no answer' : 'an empty answer'} within its ${maxTokens} token budget (finish: ${finish.kind})`, route)
    }
    return { text, ...(assembler.usage ? { usage: assembler.usage } : {}), route, finish: finish.kind }
  }

  /**
   * Ask for JSON; tolerant parse (strips fences / leading prose). Retries once with a stricter reminder.
   *
   * Thinking is asked off and the budget floored: extracting a JSON object is not a task that needs reasoning, and a
   * reasoning model given a short budget spends all of it thinking and answers nothing. The Endpoint decides whether
   * `off` can be expressed at all — where it cannot, the floor is what carries the call.
   */
  async json<T>(tier: DirectTier, system: string, user: string, validate: (v: unknown) => T, opts: { maxTokens?: number; signal?: AbortSignal; attribution?: Attribution } = {}): Promise<{ value: T; usage?: TokenUsage; raw: string }> {
    let prompt = user
    let lastErr: unknown
    const maxTokens = Math.max(opts.maxTokens ?? 0, DIRECT_JSON_MIN_TOKENS)
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.text(tier, `${system}\n\nRespond with a single JSON object and nothing else.`, prompt, { ...opts, maxTokens, temperature: 0, reasoning: 'off' })
      try {
        const value = validate(extractJson(r.text))
        return { value, ...(r.usage ? { usage: r.usage } : {}), raw: r.text }
      } catch (e) {
        lastErr = e
        prompt = `${user}\n\nYour previous answer was not valid JSON for the schema (${String(e).slice(0, 200)}). Answer again with ONLY the JSON object.`
      }
    }
    throw new Error(`llm json failed: ${String(lastErr)}`)
  }
}

/** What one direct call may ask for beyond its prompt. `reasoning: 'off'` is a request, not a guarantee: see `json`. */
export interface DirectCallOptions {
  maxTokens?: number
  temperature?: number
  reasoning?: 'off'
  signal?: AbortSignal
  timeoutMs?: number
  attribution?: Attribution
}

export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = (fenced?.[1] ?? text).trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('no JSON object found')
  return JSON.parse(candidate.slice(start, end + 1))
}
