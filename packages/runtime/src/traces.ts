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
 * Capture never fails a turn. Every write is wrapped, because a company that stops answering because it could
 * not write down how it answered has its priorities backwards.
 *
 * @module @companai/runtime/traces
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, isAgentLoopRequest, type ContentBlock, type GenerateOptions, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { strip, type TracePart, type TraceFinish, type TraceUsage } from '@companai/domain'
import type { CompanaiStore } from '@companai/store'
import type { Attribution } from './core.ts'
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
  wrap_up?: 'context' | 'time' | 'usage'
  ceiling_raised?: boolean
  failover?: boolean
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

  constructor(private readonly ctx: Context, private readonly store: CompanaiStore) {}

  /** Bind a harness session's keys, from the moment an agent is given one: its loop's calls carry only that id. */
  bind(sessionId: string, context: TraceContext): void { this.bySession.set(sessionId, context) }
  /** Let a finished session's keys go. A persistent agent holds its own until it is disposed. */
  release(sessionId: string): void { this.bySession.delete(sessionId) }
  /** Run `fn` with these keys in scope; a direct model call inside it, which has no session, is attributed to them. */
  within<T>(context: TraceContext, fn: () => T): T { return this.als.run(context, fn) }
  get captureFailures(): number { return this.failures }
  get unplacedCalls(): number { return this.unplaced }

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
    if (!this.store.traces) return () => {}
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
    const traces = this.store.traces
    if (!traces) return
    const found = this.contextFor(options)
    const context = found ?? {}
    if (!found) this.unplaced++
    const finish = assembler.finish
    const failure = finish.kind === 'error' || finish.kind === 'aborted' ? finish.failure : undefined
    const messagesHash = traces.intern('messages', JSON.stringify(options.messages))
    const systemHash = options.system ? traces.intern('system', options.system) : undefined
    const toolsHash = options.tools?.length ? traces.intern('tools', JSON.stringify(options.tools as ToolSchema[])) : undefined
    traces.append({
      request: {
        provider: options.provider, model: options.model, messages_hash: messagesHash,
        ...(systemHash ? { system_hash: systemHash } : {}),
        ...(toolsHash ? { tools_hash: toolsHash } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        ...(options.stop?.length ? { stop: [...options.stop] } : {}),
        ...(options.reasoningEffort ? { reasoning_effort: String(options.reasoningEffort) } : {}),
      },
      parts: toParts(assembler.blocks()),
      finish: FINISH[finish.kind] ?? 'unknown',
      ...(failure ? { failure: { code: failure.code, message: failure.message } } : {}),
      ...(toUsage(assembler.usage) ? { usage: toUsage(assembler.usage)! } : {}),
      duration_ms: Date.now() - started,
      ...(options.sessionId ? { agent_session_id: String(options.sessionId) } : {}),
      agent_loop: isAgentLoopRequest(options),
      origin: found ? 'company' : 'unknown',
      ...strip({
        run_id: context.run_id, stage_id: context.stage_id, stage_run_id: context.stage_run_id,
        step_run_id: context.step_run_id, meeting_id: context.meeting_id, proposal_id: context.proposal_id,
        project_id: context.project_id, actor: context.actor, role: context.role, tier: context.tier,
        priority: context.priority, guidelines_version: context.guidelines_version,
        wrap_up: context.wrap_up, ceiling_raised: context.ceiling_raised, failover: context.failover,
      }),
    })
  }
}
