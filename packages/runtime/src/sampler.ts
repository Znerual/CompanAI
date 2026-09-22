/**
 * The `Sampler` the company chooses, applied to every model call it makes.
 *
 * A call that names no sampling settings is answered under whatever the endpoint was configured with that day.
 * That is a setting nobody here chose and nobody here records a change to, so two `Trace`s with identical stored
 * fields can come from different distributions with nothing on the record to say so — which is what makes an
 * off-policy correction unsound and a `Re-roll` spread uninterpretable.
 *
 * The settings are applied at the `llm/stream` waterfall for the same reason a `Trace` is taken there (ADR 0013):
 * it is the one place every model call passes through. That covers the calls nobody staffed a session for — a
 * direct call, a summary, a JSON extraction. An agent turn is pinned earlier and better: `AgentOptions` carries
 * the sampler now, so the loop seeds its request header with it and every request of that session goes out under
 * it, rather than each one being caught here.
 *
 * What a caller asked for always wins. JSON extraction asks for `temperature: 0` because it needs the same answer
 * shape every time, and a company-wide default must not quietly raise it.
 *
 * All four fields reach the wire. `GenerateOptions` carries `top_p`, `top_k` and `seed`, and the
 * OpenAI-compatible adapter forwards them in the sampling bag that llama.cpp, LM Studio and vLLM accept; the
 * native DeepSeek API takes `top_p` and has neither of the others, so a request pinning those reaches it with
 * them unset (ADR 0040).
 *
 * @module @companai/runtime/sampler
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** What the company sets when a call names nothing. Every field is optional: unset means the endpoint decides. */
export interface SamplerSettings {
  temperature?: number
  top_p?: number
  top_k?: number
  seed?: number
}

/** Whether these settings say anything at all. Nothing set means nothing is pinned, which is a legitimate choice. */
export function pins(settings: SamplerSettings): boolean {
  return settings.temperature !== undefined || settings.top_p !== undefined || settings.top_k !== undefined || settings.seed !== undefined
}

/**
 * Put the company's settings on a request that named none of its own. Mutates rather than copies: the waterfall
 * hands the same options object down the chain and on to capture, so the `Trace` records what was actually sent.
 *
 * Answers whether it could. Some options objects reaching the waterfall are not extensible — the autonomy path
 * produced one, and the assignment threw `Cannot add property temperature, object is not extensible`, which came
 * back as a failed turn and stopped a project with a Goal from taking its first step. A pinned sampler is a
 * preference and losing the turn is not a price worth paying for it, so such a call goes out under whatever its
 * endpoint was configured with, and its `Trace` records `sampler_pinned: false` — which is the truth about that
 * call. The caller logs it; silence here would trade a loud failure for a quiet one.
 */
export function applySampler(options: GenerateOptions, settings: SamplerSettings): boolean {
  const o = options as GenerateOptions & { temperature?: number; topP?: number; topK?: number; seed?: number }
  // Frozen and sealed objects both refuse a new property, and a frozen one refuses a write to an existing one too,
  // so one question up front covers every case rather than four assignments each needing its own guard.
  if (!Object.isExtensible(o)) return false
  // One question per field: did the caller choose this? A caller's `temperature: 0` is a choice, not an absence.
  if (o.temperature === undefined && settings.temperature !== undefined) o.temperature = settings.temperature
  if (o.topP === undefined && settings.top_p !== undefined) o.topP = settings.top_p
  if (o.topK === undefined && settings.top_k !== undefined) o.topK = settings.top_k
  if (o.seed === undefined && settings.seed !== undefined) o.seed = settings.seed
  return true
}

export class Sampler {
  constructor(private readonly ctx: Context, private readonly settings: () => SamplerSettings) {}

  /**
   * Install the waterfall. A company that pins nothing installs nothing, so the endpoint's own defaults answer and
   * every `Trace` says `sampler_pinned: false` — the honest record of a company that has not chosen.
   */
  install(): () => void {
    if (!pins(this.settings())) {
      this.ctx.logger.info('companai: no sampler is pinned, so every model call is answered under whatever its endpoint was configured with (set companai.agents.temperature to change that)')
      return () => {}
    }
    return this.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
      if (!applySampler(options, this.settings())) {
        const o = options as GenerateOptions & { provider?: string; model?: string }
        this.ctx.logger.warn('companai: could not pin the sampler on %s/%s — its options object is not extensible, so the call goes out under the endpoint\'s own settings and its Trace says so', o.provider ?? '?', o.model ?? '?')
      }
      return next()
    }, { global: true })
  }
}
