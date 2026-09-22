/**
 * Trace capture — one `Trace` per model call, taken at the `llm/stream` waterfall.
 *
 * That waterfall is the one place every streaming model call passes through, whether the agent loop built the
 * request or a direct one-shot call did, so it is where a Trace is taken rather than read back out of the
 * harness's session logs (ADR 0013). What the waterfall cannot know is whose work a call is: at that depth a
 * request knows its provider, its model and its messages, and nothing else. That mapping is ours, and it is the
 * ledger's own key set — a `Trace` and the usage row for the same response must join one to one.
 *
 * Two ways a call finds its keys, in order: the harness session it belongs to (the agent loop stamps
 * `sessionId` on every request it builds), else the async context the caller ran it in (a direct call has no
 * session). A company call that carries no keys either way is kept unattributed, never dropped — the ledger's
 * rule, for the same reason: work the company cannot place is work it most needs to see.
 *
 * The waterfall is global, which means it also sees model calls that are nothing to do with the company: the
 * person's own harness chat runs in the same process. Those are written down too, and marked `origin: unknown`
 * rather than dropped. The signal that separates them — whether anything opened a context for the call — is the
 * same signal that would be missing if the company ever failed to open one, so dropping on it would lose real
 * work in exactly the case nobody would notice. Marking keeps both, and `Export` leaves the unplaced ones behind,
 * which is where the boundary belongs anyway (ADR 0014).
 *
 * The tokens are booked from here too, for the same reason the Trace is taken here: this is the one place that
 * sees every response, and a meter reading a different event reads a different set of calls. It used to read
 * `assistant/message`, which the agent loop emits for a message it accepted — so a response cut off at
 * `max-tokens`, or a wrap-up the watchdog asked for, was fully recorded as a Trace and never booked at all. On
 * the box every Trace whose `finish` was not `tool-calls` was missing its usage row, which is the join ADR 0013
 * says must hold. Booking where the call is made makes it hold by construction rather than by watching for it.
 *
 * Capture never fails a turn. Every write is wrapped, because a company that stops answering because it could
 * not write down how it answered has its priorities backwards.
 *
 * @module @companai/runtime/traces
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, isAgentLoopRequest, type ContentBlock, type GenerateOptions, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { strip, TRACE_SCHEMA_VERSION, type TracePart, type TraceFinish, type TraceRequest, type TraceUsage } from '@companai/domain'
import type { CompanaiStore } from '@companai/store'
import type { Attribution } from './core.ts'
import { codeVersion } from './codeversion.ts'
import type { Priority } from '@companai/domain'

/** Whose work a model call is. The ledger's keys, plus what a training set partitions on. */
export interface TraceContext extends Attribution {
  priority?: Priority
  role?: string
  tier?: string
  /** The `Guidelines version` the persona was created against; absent for calls no persona made. */
  guidelines_version?: string
  /**
   * What happened to the turn while it was running. These are set on the bound context as they happen, so every
   * answer written after the event carries it and the ones written before it do not.
   */
  wrap_up?: 'context' | 'time' | 'usage' | 'tools'
  ceiling_raised?: boolean
  failover?: boolean
  /**
   * What `Compaction` had done to this turn's history by the time the call was made. Counts rather than a flag,
   * because "one old search result was elided" and "half the turn is stubs" are not the same answer to the
   * question a training set asks of it.
   */
  compacted?: boolean
  compaction_elided?: number
  compaction_chars_freed?: number
  compaction_summarized?: number
  /**
   * How many calls this turn has already made. Kept on the context rather than in a map beside it, because the
   * context is already the one object per turn that every call of the turn finds — through its session or through
   * the async context — and a counter that lives anywhere else has to be cleaned up when a turn ends.
   */
  calls?: number
  /**
   * The conversation this session's previous call interned. A turn sends the whole conversation plus one message,
   * so the store keeps what was added and points at what it grew from; this is the pointer, and it lives on the
   * context for the same reason the counter does — it is the one object every call of a session already finds.
   */
  messages_hash?: string
}

/**
 * The sampling settings a request may carry. `GenerateOptions` today names only `temperature`; the rest are read
 * defensively so that the day the harness passes a `top_p` through, capture records it instead of dropping it
 * silently. Everything absent here was left to whatever the server was configured with.
 */
type SamplerOptions = { temperature?: number; topP?: number; topK?: number; seed?: number }

/** What the company chose, as opposed to what the provider defaulted to. `max_tokens` is a ceiling, not a sampler. */
function sampler(options: GenerateOptions): Pick<TraceRequest, 'temperature' | 'top_p' | 'top_k' | 'seed' | 'sampler_pinned'> {
  const o = options as GenerateOptions & SamplerOptions
  const fields = {
    ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
    ...(o.topP !== undefined ? { top_p: o.topP } : {}),
    ...(o.topK !== undefined ? { top_k: o.topK } : {}),
    ...(o.seed !== undefined ? { seed: o.seed } : {}),
  }
  return { ...fields, sampler_pinned: Object.keys(fields).length > 0 }
}

const FINISH: Record<string, TraceFinish> = { 'stop': 'stop', 'tool-calls': 'tool-calls', 'max-tokens': 'max-tokens', 'aborted': 'aborted', 'error': 'error' }

/** The answer in the parts the model emitted, in order. Thinking is kept beside the text, never folded into it. */
export function toParts(blocks: ContentBlock[]): TracePart[] {
  const parts: TracePart[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        parts.push({ type: block.type, text: block.text })
        break
      case 'tool-call':
        parts.push({ type: 'tool-call', text: '', name: block.name, arguments: block.arguments, tool_call_id: String(block.id) })
        break
      default:
        // An image, or a block a later harness adds: the type is kept so a reader knows something stood here.
        parts.push({ type: block.type, text: '' })
    }
  }
  return parts
}

function toUsage(usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined): TraceUsage | undefined {
  if (!usage) return undefined
  return {
    input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
    cache_read_tokens: usage.cacheReadTokens ?? 0, cache_write_tokens: usage.cacheWriteTokens ?? 0,
  }
}

export class Traces {
  private readonly als = new AsyncLocalStorage<TraceContext>()
  private readonly bySession = new Map<string, TraceContext>()
  /** Counted, not thrown: capture that keeps failing should be visible without ever having failed a turn. */
  private failures = 0
  /** Model calls that reached the waterfall with no keys: another part of the harness, or work we failed to place. */
  private unplaced = 0

  /**
   * Book a response's tokens. Set by the core, which owns pricing and the booking project; capture only knows
   * which call it was and whose work it is. A company whose core has not set it still keeps Traces.
   */
  meter?: (report: { provider: string; model: string; usage: TraceUsage; sessionId: string }, attribution: Attribution) => void

  constructor(private readonly ctx: Context, private readonly store: CompanaiStore) {}

  /** Bind a harness session's keys, from the moment an agent is given one: its loop's calls carry only that id. */
  bind(sessionId: string, context: TraceContext): void { this.bySession.set(sessionId, context) }
  /** Let a finished session's keys go. A persistent agent holds its own until it is disposed. */
  release(sessionId: string): void { this.bySession.delete(sessionId) }
  /** Run `fn` with these keys in scope; a direct model call inside it, which has no session, is attributed to them. */
  within<T>(context: TraceContext, fn: () => T): T { return this.als.run(context, fn) }
  /**
   * Whose work the code calling this is doing, if anyone opened a context for it. A caller that has to book its
   * own tokens reads it here rather than being passed the keys through every layer between — and booking to these
   * is what keeps a usage row and the Trace of the same call joinable one to one (ADR 0013).
   */
  current(): TraceContext | undefined { return this.als.getStore() }
  get captureFailures(): number { return this.failures }
  get unplacedCalls(): number { return this.unplaced }

  /**
   * Whether the company is actually keeping Traces, and what capture has lost. Counters alone are invisible: a
   * company can install nothing, or swallow every write, and read exactly like one that is collecting — which is
   * the difference between "we have three months of data" and finding out that we have none.
   */
  health(): { capturing: boolean; failures: number; unplaced: number; traces: number } {
    return {
      capturing: this.store.traces !== undefined,
      failures: this.failures, unplaced: this.unplaced,
      traces: this.store.traces?.count() ?? 0,
    }
  }

  /**
   * Whose call this is: its session's keys, else the async context it was made in. `undefined` means nobody could
   * place it, which is either another part of the harness or company work whose keys did not reach this depth.
   */
  private contextFor(options: GenerateOptions): TraceContext | undefined {
    const sessionId = options.sessionId ? String(options.sessionId) : undefined
    return (sessionId ? this.bySession.get(sessionId) : undefined) ?? this.als.getStore()
  }

  /** Install the waterfall. Returns the disposer; a company with no traces directory installs nothing. */
  install(): () => void {
    // Said out loud, once: a company that keeps no Traces cannot learn from its own work, and the only way to
    // find that out otherwise is to go looking for data that was never written. The waterfall is installed all
    // the same, because the meter rides on it and a company that keeps no Traces still books its tokens.
    if (!this.store.traces) this.ctx.logger.warn('companai: no traces directory is configured, so no model call is being recorded — this company cannot learn from its own work')
    return this.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => this.capture(options, next), { global: true })
  }

  /**
   * Pass the stream through untouched while assembling a copy of it. The chunks are yielded as they arrive, so
   * capture adds no latency to a turn; the Trace is written once the terminal chunk has gone past.
   */
  private async *capture(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const started = Date.now()
    const assembler = new BlockAssembler()
    try {
      for await (const chunk of next()) {
        try { assembler.push(chunk) } catch { /* a chunk we cannot assemble must still reach the consumer */ }
        yield chunk
      }
    } finally {
      try { this.write(options, assembler, started) } catch (error) {
        this.failures++
        this.ctx.logger.warn('companai could not write a trace for %s/%s: %o', options.provider, options.model, error)
      }
    }
  }

  private write(options: GenerateOptions, assembler: BlockAssembler, started: number): void {
    const found = this.contextFor(options)
    const context = found ?? {}
    if (!found) this.unplaced++
    const usage = toUsage(assembler.usage)
    // Only the company's own calls are booked: the person's own harness chat runs in this process and passes the
    // same waterfall, and the ledger is the company's spend, not the machine's. A response that reports nothing —
    // a request the endpoint refused before it ran — has nothing to book.
    if (found && usage && (usage.input_tokens > 0 || usage.output_tokens > 0)) {
      this.meter?.({ provider: options.provider, model: options.model, usage, sessionId: options.sessionId ? String(options.sessionId) : '' }, context)
    }
    const traces = this.store.traces
    if (!traces) return
    const finish = assembler.finish
    const failure = finish.kind === 'error' || finish.kind === 'aborted' ? finish.failure : undefined
    // What this turn added, against what the last one sent. Only within a session: a delta across two sessions
    // would tie one persona's conversation to another's for no saving, since they share no prefix anyway.
    const messagesHash = traces.internMessages(JSON.stringify(options.messages), context.messages_hash)
    if (found) context.messages_hash = messagesHash
    const systemHash = options.system ? traces.intern('system', options.system) : undefined
    const toolsHash = options.tools?.length ? traces.intern('tools', JSON.stringify(options.tools as ToolSchema[])) : undefined
    // The turn's own counter, read and advanced here so it counts calls that were made rather than calls that
    // were started: a call is written once, in the order it finished passing through the waterfall.
    const seq = found ? (context.calls ?? 0) : undefined
    if (found) context.calls = seq! + 1
    traces.append({
      schema_version: TRACE_SCHEMA_VERSION,
      request: {
        provider: options.provider, model: options.model, messages_hash: messagesHash,
        ...(systemHash ? { system_hash: systemHash } : {}),
        ...(toolsHash ? { tools_hash: toolsHash } : {}),
        ...sampler(options),
        ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        ...(options.stop?.length ? { stop: [...options.stop] } : {}),
        ...(options.reasoningEffort ? { reasoning_effort: String(options.reasoningEffort) } : {}),
      },
      parts: toParts(assembler.blocks()),
      finish: FINISH[finish.kind] ?? 'unknown',
      ...(failure ? { failure: { code: failure.code, message: failure.message } } : {}),
      ...(usage ? { usage } : {}),
      duration_ms: Date.now() - started,
      ...(options.sessionId ? { agent_session_id: String(options.sessionId) } : {}),
      agent_loop: isAgentLoopRequest(options),
      ...(seq !== undefined ? { seq } : {}),
      origin: found ? 'company' : 'unknown',
      ...strip({
        run_id: context.run_id, stage_id: context.stage_id, stage_run_id: context.stage_run_id,
        judges_stage_run_id: context.judges_stage_run_id, step_run_id: context.step_run_id, meeting_id: context.meeting_id, proposal_id: context.proposal_id,
        project_id: context.project_id, actor: context.actor, role: context.role, tier: context.tier,
        priority: context.priority, guidelines_version: context.guidelines_version,
        wrap_up: context.wrap_up, ceiling_raised: context.ceiling_raised, failover: context.failover,
        compacted: context.compacted, compaction_elided: context.compaction_elided,
        compaction_chars_freed: context.compaction_chars_freed, compaction_summarized: context.compaction_summarized,
        code_version: codeVersion(),
      }),
    })
  }
}
