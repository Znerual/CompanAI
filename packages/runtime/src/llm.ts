/** Direct model calls (no agent): facilitator decisions, summaries, JSON extraction. */
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage, type Message, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ModelRoute } from './config.ts'
import type { Attribution } from './core.ts'

export interface DirectCallResult { text: string; usage?: TokenUsage; route: ModelRoute; finish: string }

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

  /**
   * Every call goes through here, so naming the attribution books the tokens and keys the Trace in one place. A
   * call with no attribution still opens a context, an empty one: that is what marks the call as the company's,
   * and the waterfall keeps no record of a call nobody opened a context for.
   */
  private run<T>(attribution: Attribution | undefined, fn: () => Promise<T>): Promise<T> {
    return this.attribute ? this.attribute(attribution ?? {}, fn) : fn()
  }

  async text(route: ModelRoute, system: string, user: string, opts: { maxTokens?: number; temperature?: number; signal?: AbortSignal; timeoutMs?: number; attribution?: Attribution } = {}): Promise<DirectCallResult> {
    return this.run(opts.attribution, () => this.textNow(route, system, user, opts))
  }

  private async textNow(route: ModelRoute, system: string, user: string, opts: { maxTokens?: number; temperature?: number; signal?: AbortSignal; timeoutMs?: number; attribution?: Attribution }): Promise<DirectCallResult> {
    const messages: Message[] = [createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } })]
    // What the caller asked for, else what the company chose, else the Endpoint's own default.
    const temperature = opts.temperature ?? this.temperature
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('direct llm call timed out')), opts.timeoutMs ?? 120_000)
    const onAbort = () => ac.abort(opts.signal?.reason)
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of this.ctx.llm.stream({ provider: route.provider, model: route.model, messages, system, maxTokens: opts.maxTokens ?? 2048, ...(temperature !== undefined ? { temperature } : {}), signal: ac.signal })) {
        assembler.push(chunk)
      }
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(`llm ${route.provider}/${route.model} failed: ${finish.failure.code} ${finish.failure.message}`)
    const text = assembler.blocks().filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
    if (assembler.usage && opts.attribution) this.book?.(assembler.usage, route, opts.attribution)
    return { text, ...(assembler.usage ? { usage: assembler.usage } : {}), route, finish: finish.kind }
  }

  /** Ask for JSON; tolerant parse (strips fences / leading prose). Retries once with a stricter reminder. */
  async json<T>(route: ModelRoute, system: string, user: string, validate: (v: unknown) => T, opts: { maxTokens?: number; signal?: AbortSignal; attribution?: Attribution } = {}): Promise<{ value: T; usage?: TokenUsage; raw: string }> {
    let prompt = user
    let lastErr: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.text(route, `${system}\n\nRespond with a single JSON object and nothing else.`, prompt, { ...opts, temperature: 0 })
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

export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = (fenced?.[1] ?? text).trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('no JSON object found')
  return JSON.parse(candidate.slice(start, end + 1))
}
