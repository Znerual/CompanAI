/**
 * Per-request admission — the Allowance seam.
 *
 * An `Endpoint`'s rate is a property of the requests it serves, so it is claimed per request. It used to be claimed
 * once per turn, and the two are not the same unit: a turn reserved one prompt plus one `Answer ceiling` and then
 * made as many requests as its tool loop needed. One observed turn reserved ~35,000 tokens and used 5,091,775, and
 * because the reconciliation hands back `estimate - actual`, that single turn drove the rate bucket about five
 * million tokens into debt — at 800 tokens a minute, four days of every other turn waiting behind it.
 *
 * The harness dispatches `llm/stream` as a waterfall around each request, and a listener may be an async generator:
 * it awaits admission, then delegates with `yield* next()`, so the adapter is not called until the Allowance says
 * so. The provider's own usage arrives on that same stream as a `usage` chunk before the terminal one, which is
 * what settles the reservation — the estimate and the actual now describe the same request.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Reservation } from './allowance.ts'

/** What this module needs of the Allowances: claim room for one request, hand back what it really cost. */
export interface RequestAdmission {
  reserve(route: string, estimateTokens: number): Promise<Reservation>
}

/** Four characters to the token is the same rough measure the turn-level estimate used. */
const CHARS_PER_TOKEN = 4

/**
 * What one request may cost: everything it sends, plus everything the model is allowed to write back. Pessimistic
 * on purpose — under-using a rationed Endpoint is the safe direction of error — but pessimistic about *one request*
 * rather than about a whole turn.
 */
export function estimateRequest(options: Pick<GenerateOptions, 'messages' | 'system' | 'maxTokens'>, ceiling: number): number {
  const text = JSON.stringify(options.messages ?? []).length + (options.system?.length ?? 0)
  return Math.ceil(text / CHARS_PER_TOKEN) + (options.maxTokens ?? ceiling)
}

/** The tokens a provider reported for one response, as the ledger counts them. */
export function usageTotal(usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }): number {
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

/**
 * Put every model request through the Endpoint's Allowance.
 *
 * A request that is refused room waits inside the stream, which is where the turn already expects to spend time.
 * The reservation is settled in a `finally`, so an aborted or failed request gives its room back rather than
 * leaving the Endpoint paying for a response nobody received.
 */
export function paceRequests(ctx: Context, admission: RequestAdmission, defaultCeiling: () => number): void {
  ctx.on('llm/stream', async function* (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const reservation = await admission.reserve(options.provider, estimateRequest(options, defaultCeiling()))
    let actual = 0
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage') actual = usageTotal(chunk.usage)
        yield chunk
      }
    } finally {
      reservation.settle(actual)
    }
  })
}
