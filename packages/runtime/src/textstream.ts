/**
 * Live answer text, taken where the answer is streamed.
 *
 * A console that shows a persona writing needs the words as they arrive, not the message they end up in. The
 * session log used to carry them: `assistant/chunk` was one event per delta, and every live surface — a meeting
 * turn, a step, the ops tail — read its text from there. The harness now embeds the stream inside the
 * `assistant/message` it belongs to, which is the better record and arrives only once the answer is finished.
 *
 * So the deltas are taken from the `llm/stream` waterfall instead, which is the same place a `Trace` is taken
 * (ADR 0013) and the one place every streaming call passes through. A request carries the harness session it
 * belongs to, and that is the key a live surface is bound by: whoever is watching that session is handed each
 * text delta as the model produces it.
 *
 * Reasoning is deliberately not forwarded. A live surface shows what the persona is saying, and a model that
 * thinks in a field of its own has not said any of it yet.
 *
 * @module @companai/runtime/textstream
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Whoever is watching one session's answer as it is written. */
export type TextSink = (delta: string) => void

export class TextStreams {
  private readonly sinks = new Map<string, TextSink>()

  constructor(private readonly ctx: Context) {}

  /** Watch one harness session's answers. One sink per session: the last to bind wins, as the live agent does. */
  bind(sessionId: string, sink: TextSink): void { this.sinks.set(sessionId, sink) }
  /** Stop watching. A session nobody watches costs one map lookup per chunk. */
  release(sessionId: string): void { this.sinks.delete(sessionId) }
  get watching(): number { return this.sinks.size }

  /**
   * Install the waterfall. The chunks are passed through untouched and yielded as they arrive, so watching a
   * session adds nothing to the turn but the sink's own work — and a sink that throws is not allowed to break the
   * answer it was only watching.
   */
  install(): () => void {
    return this.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => this.tap(options, next), { global: true })
  }

  private async *tap(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const sessionId = options.sessionId ? String(options.sessionId) : undefined
    for await (const chunk of next()) {
      if (sessionId !== undefined && chunk.type === 'text-delta') {
        const sink = this.sinks.get(sessionId)
        if (sink) { try { sink(chunk.text) } catch (error) { this.ctx.logger.warn('companai: a live text watcher threw: %o', error) } }
      }
      yield chunk
    }
  }
}
