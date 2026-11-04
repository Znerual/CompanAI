/**
 * Compaction — shortening a turn's history so the turn can carry on.
 *
 * A tool-using turn resends its whole history every request, so a long step grows its own request until the
 * Endpoint refuses it. Until now the only answer was the `Wrap-up`: at a share of the context window the research
 * tools were closed and the persona was asked to publish. That ends the work, which is the right last move and a
 * poor first one. Compaction is the move before it — the oldest tool results are replaced by a `Stub` naming what
 * stood there, and the turn continues with room it did not have.
 *
 * Where the pass happens is the whole design. The harness owns the message list: a request is built from the
 * session's ordered surface and deep-frozen before the `llm/stream` waterfall ever sees it, so nothing downstream
 * can shorten it. What the session does offer is a surface `replace` op — a node that shadows an earlier one and
 * is what every later request derives from. So the company never rewrites a request: it appends a replacement
 * `tool/result` in the session, once, and the loop builds the shorter history by itself. The original event stays
 * in the log, which is what `Rehydration` reads back and what a human transcript keeps showing (a replacement
 * copy is model-only by the harness's own rule).
 *
 * Two consequences worth naming. The pass runs in the `agent/request` waterfall, and the loop derives its
 * messages *before* awaiting that waterfall, so a pass takes effect on the request after the one that triggered
 * it — which is why compaction triggers well below the `Wrap-up` fraction rather than beside it. And a `Stub` is
 * derived from the body it replaces (`sha` of the content, not a counter), so the same body always reads as the
 * same stub and a `Trace` of two requests differing only in what came after them still interns as two different
 * message lists for the right reason.
 *
 * @module @companai/runtime/compaction
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Message, ToolResultMessage } from '@deepseek-ai/dsh-llm'

/** How a ref is derived from the body it stands for: content, never position (ADR 0033). */
export function refFor(body: string): string {
  return createHash('sha256').update(body).digest('hex').slice(0, 8)
}

/** What a `Stub` starts with. Also how a later pass recognizes what it already elided. */
export const STUB_PREFIX = '[elided'

/** The text that stands in place of an elided tool result. Deterministic: the same body reads the same way. */
export function stubText(input: { ref: string; tool: string; chars: number; summary?: string }): string {
  const head = `${STUB_PREFIX} tool result — tool=${input.tool}, ref=${input.ref}, ${input.chars} chars]`
  const tail = ` Read part of it back with ${RECALL_TOOL} (ref "${input.ref}"), or keep it for the rest of this turn with ${PIN_TOOL}.`
  return input.summary ? `${head} ${input.summary.trim()}${tail}` : `${head}${tail}`
}

/** Whether a tool result's text is one of ours. A stub is never elided again — there is nothing left to take. */
export function isStub(text: string): boolean { return text.startsWith(STUB_PREFIX) }

export const PIN_TOOL = 'companai_pin_result'
export const RECALL_TOOL = 'companai_recall_result'

/**
 * Four characters to the token, which is what every estimate in this codebase started with. It is only ever a
 * seed: the first answer a route gives replaces it with what that model's own tokenizer actually did.
 */
export const DEFAULT_CHARS_PER_TOKEN = 4

/** What one route's requests are worth, as its own Endpoint counts them. */
export interface RouteCalibration {
  /** Characters of history per token, the lowest ratio observed. */
  ratio: number
  /** Tokens a request carries before any history does: the system prompt and the tool-schema block. */
  overhead: number
  /** Which way of measuring produced these numbers ({@link CALIBRATION_BASIS}). A row from another basis is not read back. */
  basis?: number
}

/**
 * The way of measuring a calibration row stands on. Raised whenever a change makes the numbers already stored wrong
 * rather than merely stale, because both are held at their most pessimistic and a wrong one never washes out.
 *
 * 2: a request is measured once the provider has answered it, from the history the request actually carried. Before
 * that it was measured when the compaction pass ran, and the harness appends a turn's opening message and its
 * system-prompt updates after that point. The whole brief was then counted as fixed overhead — 100 623 tokens on the
 * box's remote route — and rows stored before the floor of two characters per token still held 1.17. Priced from
 * those, a reflection's first request read as 4.9 times its real size and closed its tools before one read ran.
 */
export const CALIBRATION_BASIS = 2

/** Below this a delta measured a schema or a cache, not a tokenizer. */
const MIN_CHARS_PER_TOKEN = 2

/**
 * What a model's tokenizer really does with this company's text, learned from the provider's own count.
 *
 * A local tokenizer is not available — LM Studio serves models this process has no tokenizer for — but every
 * response reports how many input tokens the request it answered was worth, and the characters of the history in
 * that request are known here. Two numbers come out of that, and a turn needs both.
 *
 * The **ratio** is measured on the difference between two consecutive requests of one turn. A request also
 * carries a system prompt and a tool-schema block this end does not measure, so a straight ratio charges their
 * tokens against characters nothing counted and lands low — permanently, since the lowest ratio is what is kept.
 * Between two requests those fixed parts are identical and cancel.
 *
 * The **overhead** is what that cancelling then leaves out, and leaving it out is not free: a request is its
 * history *plus* those fixed parts, and on a 32k local model they are a bigger share of the window than the gap
 * between compacting and wrapping up. It is read straight off one request — the tokens reported, less what the
 * history it carried is worth at the current ratio.
 *
 * Both are kept at the value that over-estimates a request rather than under-estimates it: the lowest ratio, the
 * highest overhead. Over-estimating compacts a little early; under-estimating overruns the window and loses the
 * turn, and those two errors are not worth the same.
 */
export class CharsPerToken {
  private readonly routes = new Map<string, RouteCalibration>()
  constructor(private readonly load?: () => Record<string, number | RouteCalibration> | undefined, private readonly save?: (all: Record<string, RouteCalibration>) => void) {
    for (const [key, value] of Object.entries(this.load?.() ?? {})) {
      // A row from another basis is dropped whole, not repaired: its overhead was measured against its ratio, and
      // both only ever move the pessimistic way, so a wrong pair would never be replaced. The route learns again
      // from its next two answers. A bare number is what the first version stored, and is from another basis too.
      if (typeof value !== 'object' || value?.basis !== CALIBRATION_BASIS) continue
      if (Number.isFinite(value.ratio) && value.ratio > 0) this.routes.set(key, { ratio: Math.max(MIN_CHARS_PER_TOKEN, value.ratio), overhead: Math.max(0, value.overhead ?? 0), basis: CALIBRATION_BASIS })
    }
  }

  static key(provider: string, model: string): string { return `${provider}/${model}` }

  /**
   * What the history that grew between two requests was worth. Ignores a step that cannot be a tokenizer result.
   */
  observe(key: string, chars: number, inputTokens: number): void {
    if (chars <= 0 || inputTokens <= 0) return
    const ratio = chars / inputTokens
    // Below one character per token is not a measurement, it is a provider counting something else (an image, a
    // cached prefix it did not re-read). Taking it would make every later estimate wildly pessimistic and compact
    // a turn that had all the room it needed.
    if (ratio < 1) return
    // And below two is a delta that carried more than text — a tool schema that appeared, a cached prefix — not
    // what a tokenizer does to prose or code. Kept, it would double every later estimate.
    const floored = Math.max(MIN_CHARS_PER_TOKEN, ratio)
    const held = this.routes.get(key)
    if (held !== undefined && held.ratio <= floored) return
    this.routes.set(key, { ratio: floored, overhead: held?.overhead ?? 0, basis: CALIBRATION_BASIS })
    this.persist()
  }

  /**
   * What one whole request cost beyond its history: the system prompt and the tool schemas, in tokens. Kept at
   * the largest seen, because a turn that gains a tool gains overhead and never gives it back within that turn.
   */
  observePrompt(key: string, chars: number, inputTokens: number): void {
    if (chars <= 0 || inputTokens <= 0) return
    const held = this.routes.get(key)
    const ratio = held?.ratio ?? DEFAULT_CHARS_PER_TOKEN
    const overhead = Math.round(inputTokens - chars / ratio)
    // A negative number says the ratio is still too low for this route, not that the request had no system prompt.
    if (overhead <= (held?.overhead ?? 0)) return
    this.routes.set(key, { ratio, overhead, basis: CALIBRATION_BASIS })
    this.persist()
  }

  private persist(): void { this.save?.(Object.fromEntries(this.routes)) }

  get(key: string): number { return this.routes.get(key)?.ratio ?? DEFAULT_CHARS_PER_TOKEN }
  overhead(key: string): number { return this.routes.get(key)?.overhead ?? 0 }
}

/** When a turn is compacted, how hard, and what is kept whatever happens. */
export interface CompactionSettings {
  enabled: boolean
  /** Share of the room a request has (window minus the `Answer ceiling`) at which a pass runs. */
  contextFraction: number
  /** Where a pass tries to get back to, as the same share. Below `contextFraction` or a pass frees nothing. */
  targetFraction: number
  /** A pass that frees less than this has nothing left to take: the turn goes to `Wrap-up` instead. */
  minFreedChars: number
  /** Tool results this size or smaller are left alone — a stub costs more than the body saves. */
  minBodyChars: number
  /** How many of the most recent tool results are never elided: what the persona is working with right now. */
  protectRecent: number
  /** A recent result longer than this is not protected: two 49 000-character `grep` dumps in the protected three left a pass with nothing it could take. */
  protectRecentMaxChars: number
  /** Bodies at least this long are worth a summarizing `Direct call`; shorter ones get the plain stub. */
  summarizeMinChars: number
  /**
   * How many of the most recent answers keep their reasoning. A model's own thinking is replayed with every
   * request (70 000 characters of it on one box step), and thinking about a result that was since elided is worth
   * nothing to the next answer; the last few answers' reasoning is what the persona is still working from.
   */
  protectRecentReasoning: number
  /** How many times one turn may read an elided body back. */
  maxRecallCalls: number
  /** The most one `Rehydration` may return. A whole body handed back undoes the pass that removed it. */
  recallSliceChars: number
  /** How many summarizing `Direct call`s one pass may make. The rest of its elisions get the plain `Stub`. */
  maxSummaries: number
}

export const COMPACTION_DEFAULTS: CompactionSettings = {
  enabled: true,
  contextFraction: 0.7,
  targetFraction: 0.5,
  minFreedChars: 2_000,
  minBodyChars: 1_000,
  protectRecent: 3,
  protectRecentMaxChars: 12_000,
  summarizeMinChars: 4_000,
  protectRecentReasoning: 2,
  maxRecallCalls: 2,
  recallSliceChars: 4_000,
  maxSummaries: 3,
}

/**
 * Tools whose results are never elided. The gate pack and the reporting channel are what a persona hands its work
 * back with; taking those away would free room by removing the point of the turn.
 */
export const PROTECTED_TOOLS = new Set(['companai_submit', 'companai_publish_artefact', 'companai_gate_pack', 'companai_proposal_pack'])

/** One tool result standing on the surface, as a pass sees it. */
export interface SurfaceResult {
  /** The surface node's own seq — what a replacement shadows. */
  seq: number
  callId: string
  tool: string
  /** The model-facing text of the result, joined across its blocks. */
  body: string
}

/** What a pass decided to do, before anything is written. */
export interface Elision {
  seq: number
  callId: string
  tool: string
  ref: string
  chars: number
  body: string
}

/**
 * Which results this pass takes, oldest first, until it has freed what it needs.
 *
 * Oldest first because the newest results are what the persona is working with, and because a history that loses
 * its middle reads as a history with a hole rather than one with a summary.
 */
export function planElisions(results: readonly SurfaceResult[], need: number, settings: CompactionSettings, pinned: ReadonlySet<string> = new Set()): Elision[] {
  const recent = new Set(results.slice(Math.max(0, results.length - settings.protectRecent)).filter(r => r.body.length <= settings.protectRecentMaxChars).map(r => r.seq))
  const plan: Elision[] = []
  let freed = 0
  for (const result of results) {
    if (freed >= need) break
    if (recent.has(result.seq)) continue
    if (isStub(result.body)) continue
    if (PROTECTED_TOOLS.has(result.tool)) continue
    if (result.body.length <= settings.minBodyChars) continue
    const ref = refFor(result.body)
    if (pinned.has(ref)) continue
    // What the stub costs is real: a body barely above the floor can free almost nothing once its stub is written.
    const cost = stubText({ ref, tool: result.tool, chars: result.body.length }).length
    if (result.body.length - cost <= 0) continue
    plan.push({ seq: result.seq, callId: result.callId, tool: result.tool, ref, chars: result.body.length, body: result.body })
    freed += result.body.length - cost
  }
  return plan
}

/**
 * How much of a request's room is already spent, and how much a pass would have to free to reach the target.
 *
 * What is compared is the whole request, history plus the fixed overhead the system prompt and tool schemas cost,
 * because that is what the `Wrap-up` watchdog compares: it reads the provider's own reported prompt against its
 * own fraction of the same room. An estimate that counted only the history would put compaction's threshold at
 * `0.7 × room + overhead` in the terms the watchdog uses, and on a 32k local model the overhead is larger than
 * the gap between the two fractions — so the tools would be closed before a pass ever ran, on exactly the
 * Endpoints this was built for.
 */
export function pressure(input: { chars: number; contextWindow: number | undefined; answerCeiling: number; charsPerToken: number; overheadTokens?: number; settings: CompactionSettings; anchor?: { chars: number; tokens: number } | undefined }): { room: number; estimateTokens: number; over: boolean; need: number } {
  const room = (input.contextWindow ?? 0) - input.answerCeiling
  const ratio = Math.max(1, input.charsPerToken)
  const overhead = Math.max(0, input.overheadTokens ?? 0)
  // The provider's own count for the last request, where there is one, is the estimate; the ratio prices only
  // what the history grew by since. Priced from scratch, a request was worth 2.5 times its real count on the
  // box — the lowest ratio ever seen times the largest overhead ever seen — and a turn at 60k of 262k tokens was
  // compacted to exhaustion and wrapped up.
  const anchored = input.anchor && input.anchor.tokens > 0
  const estimateTokens = anchored ? Math.max(0, input.anchor!.tokens + (input.chars - input.anchor!.chars) / ratio) : input.chars / ratio + overhead
  if (room <= 0) return { room: 0, estimateTokens, over: false, need: 0 }
  // Held apart here rather than trusted from the settings: a target at or above the trigger asks a pass to free
  // nothing, and a pass that frees nothing reports itself exhausted, which would close the research tools of
  // every turn that so much as reached the threshold.
  const target = Math.min(input.settings.targetFraction, Math.max(0.05, input.settings.contextFraction - 0.05))
  const over = estimateTokens >= room * input.settings.contextFraction
  // The overhead is not history, so it cannot be freed: what a pass has to give back is measured against what is
  // left of the target once the fixed part has taken its share.
  const targetChars = Math.max(0, room * target - overhead) * ratio
  const need = anchored ? Math.ceil((estimateTokens - room * target) * ratio) : Math.ceil(input.chars - targetChars)
  return { room, estimateTokens, over, need: Math.max(0, need) }
}

/** Where a `Rehydration` starts reading, and how much of the body it gets. */
export function sliceBody(body: string, opts: { find?: string; from?: number }, max: number): { text: string; from: number; truncated: boolean } {
  const found = opts.find ? body.indexOf(opts.find) : -1
  // A search that matches starts a little before the match: a number is rarely useful without its column heading.
  // The lead-in is a quarter of the slice at most, or a small slice would spend itself before reaching the match.
  const lead = Math.min(200, Math.floor(max / 4))
  const from = found >= 0 ? Math.max(0, found - lead) : Math.max(0, Math.min(opts.from ?? 0, Math.max(0, body.length - 1)))
  const text = body.slice(from, from + max)
  return { text, from, truncated: from + text.length < body.length }
}

// -- the session side ---------------------------------------------------------------------------------

/**
 * What a pass needs of a harness session. Structural on purpose: the planning above is the part worth testing
 * hard, and it stays testable without a live agent.
 */
export interface SessionLike {
  readonly surface: { readonly nodes: readonly number[] }
  eventAt(seq: number): SessionEvent | undefined
  snapshotEvents(): readonly SessionEvent[]
  deriveMessages(): Message[]
  /**
   * `sourceEventSeqs` says which events a replacement was derived from. A `tool/result` needs it. An
   * `assistant/message` must not carry it: the harness refuses one that does, because such an event embeds the
   * source stream it was folded from and naming the source twice is the two records disagreeing waiting to happen.
   */
  append(type: 'tool/result' | 'assistant/message', data: ToolResultEventData | AssistantEventData, opts: { surfaceOp: { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs?: number[] }): unknown
}

type AssistantEventData = { turn: number; step: number; message: { content: unknown[] } & Record<string, unknown>; usage?: unknown; interrupted?: true }

/**
 * Assistant answers on the surface whose reasoning is still there, oldest first. Only real reasoning counts: a
 * block already blanked by an earlier pass is not there to take.
 */
export function surfaceReasoning(session: SessionLike): { seq: number; chars: number }[] {
  const out: { seq: number; chars: number }[] = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const content = ((event.data as unknown as AssistantEventData).message?.content ?? []) as { type?: string; text?: string }[]
    const chars = content.filter(b => b.type === 'reasoning' && typeof b.text === 'string').reduce((n, b) => n + b.text!.length, 0)
    if (chars > 0) out.push({ seq, chars })
  }
  return out
}

type ToolResultEventData = { turn: number; step: number; message: ToolResultMessage; meta?: unknown }

/** The model-facing text of a tool result, joined across its blocks the way a provider would read it. */
export function resultBody(message: ToolResultMessage): string {
  // A result written by an older build wraps its blocks in a `tool-result` block, which the current block union no
  // longer has. Both shapes are read, so a session that predates the change is still measured correctly.
  const blocks = (message.content as readonly unknown[]).flatMap(block => (block as { type?: string })?.type === 'tool-result'
    ? (block as { content: unknown[] }).content
    : [block])
  return blocks.map(block => (block as { text?: string }).text ?? '').join('')
}

/** Every tool result currently on the surface, oldest first, with the tool that produced it. */
export function surfaceResults(session: SessionLike): SurfaceResult[] {
  const names = new Map<string, string>()
  for (const event of session.snapshotEvents()) if (event.type === 'tool/call') names.set(String(event.data.callId), event.data.name)
  const results: SurfaceResult[] = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    const message = event.data.message
    const callId = String(message.source.kind === 'tool' ? message.source.callId : '')
    results.push({ seq, callId, tool: names.get(callId) ?? 'unknown', body: resultBody(message) })
  }
  return results
}

/**
 * The body behind a ref, read back out of the session's own log.
 *
 * Nothing is copied into a store for this: the replaced event is still in the log — a replacement shadows a
 * surface node, it does not delete the event — and the log is the one copy that survives a resume, which is the
 * durability a `Rehydration` needs (a `Failover` starts a new session that has nothing elided in it yet).
 */
export function bodyForRef(session: SessionLike, ref: string): { body: string; tool: string } | undefined {
  const names = new Map<string, string>()
  for (const event of session.snapshotEvents()) {
    if (event.type === 'tool/call') names.set(String(event.data.callId), event.data.name)
    if (event.type !== 'tool/result') continue
    const body = resultBody(event.data.message)
    if (isStub(body) || refFor(body) !== ref) continue
    const callId = String(event.data.message.source.kind === 'tool' ? event.data.message.source.callId : '')
    return { body, tool: names.get(callId) ?? 'unknown' }
  }
  return undefined
}

/** What one pass did, as the audit log and the `Trace` record it. */
export interface CompactionPass {
  elided: number
  chars_freed: number
  summarized: number
  refs: string[]
  /** Answers whose reasoning this pass blanked. */
  reasoning_elided: number
  /** The pass could not free what it needed: everything left is protected, recent or already a stub. */
  exhausted: boolean
}

export interface CompactionInput {
  session: SessionLike
  contextWindow: number | undefined
  answerCeiling: number
  charsPerToken: number
  /** What a request costs before any history does, as this route reported it (`CharsPerToken.overhead`). */
  overheadTokens?: number
  settings: CompactionSettings
  pinned: ReadonlySet<string>
  /** A summarizing `Direct call`. Optional, and allowed to fail: a summary is a convenience over the stub. */
  summarize?: (body: string, tool: string) => Promise<string | undefined>
  /** What the history is worth in characters, when the caller has already measured it. */
  chars?: number
  /** The last request as the provider counted it: its history in characters and the prompt tokens it reported. */
  anchor?: { chars: number; tokens: number } | undefined
  /** A result the session refused to let go of. Rare, and worth saying out loud rather than counting silently. */
  onRefused?: (elision: Elision, error: unknown) => void
}

/** What the next request will carry, measured the way a provider will read it. */
export function historyChars(session: SessionLike): number {
  return JSON.stringify(session.deriveMessages()).length
}

/**
 * What the request just answered carried: the history as it stands when its answer arrives, less that answer. A
 * pass cannot measure this itself, because the harness appends a turn's opening message and any system-prompt
 * update after the pass and before it builds the request.
 */
export function answeredRequestChars(session: SessionLike): number {
  const messages = session.deriveMessages()
  let end = messages.length
  while (end > 0 && (messages[end - 1] as { role?: string } | undefined)?.role === 'assistant') end--
  return JSON.stringify(messages.slice(0, end)).length
}

/**
 * Run one pass. Returns what it did, or `undefined` when the history is not under pressure yet.
 *
 * Never throws. A company that loses a turn because it could not shorten the turn's history has made the problem
 * it was solving worse.
 */
export async function compact(input: CompactionInput): Promise<CompactionPass | undefined> {
  if (!input.settings.enabled) return undefined
  const chars = input.chars ?? historyChars(input.session)
  const state = pressure({ chars, contextWindow: input.contextWindow, answerCeiling: input.answerCeiling, charsPerToken: input.charsPerToken, ...(input.overheadTokens !== undefined ? { overheadTokens: input.overheadTokens } : {}), settings: input.settings, ...(input.anchor ? { anchor: input.anchor } : {}) })
  if (!state.over) return undefined
  const plan = planElisions(surfaceResults(input.session), state.need, input.settings, input.pinned)
  // The summaries are asked for together and bounded, because each one is a `Direct call` the persona's own
  // request is waiting behind: a dozen of them one after another on a slow local Endpoint spends the turn's wall
  // clock on its own bookkeeping, and the time watchdog then wraps up the turn compaction was there to save.
  const wanted = input.summarize ? plan.filter(e => e.chars >= input.settings.summarizeMinChars).slice(0, input.settings.maxSummaries) : []
  const summaries = new Map<string, string>()
  await Promise.all(wanted.map(async elision => {
    const summary = await input.summarize!(elision.body, elision.tool).catch(() => undefined)
    if (summary) summaries.set(elision.ref, summary)
  }))
  let freed = 0
  let elided = 0
  let summarized = 0
  const refs: string[] = []
  for (const elision of plan) {
    const summary = summaries.get(elision.ref)
    const text = stubText({ ref: elision.ref, tool: elision.tool, chars: elision.chars, ...(summary ? { summary } : {}) })
    const event = input.session.eventAt(elision.seq)
    if (event?.type !== 'tool/result') continue
    // Every block stays where it was; what goes is the text inside the tool-result blocks, and the stub takes the
    // first text's place. A result of several blocks — a page of text and a rendered image — used to be rebuilt
    // from its first block alone, so the image vanished and the freed count claimed the whole body.
    let stubbed = false
    let removed = 0
    const isText = (b: unknown): b is { type: 'text'; text: string } => (b as { type?: string })?.type === 'text' && typeof (b as { text?: unknown }).text === 'string'
    // The text blocks are taken wherever they sit. A tool result reaches the session in two shapes — its blocks
    // wrapped in a `tool-result` block, and its blocks directly on the message — and only the wrapped one used to
    // be read. Against a harness that writes the flat shape, every pass stubbed nothing, freed nothing and
    // reported itself exhausted, which is a compaction that quietly does not compact.
    const stub = (blocks: readonly unknown[]): unknown[] => {
      const kept: unknown[] = []
      for (const b of blocks) {
        if (!isText(b)) { kept.push(b); continue }
        removed += b.text.length
        if (!stubbed) { kept.push({ type: 'text', text }); stubbed = true }
      }
      return kept
    }
    // The wrapped shape is not in the harness's current block union, and a session written by an older build still
    // holds it — so it is recognised at runtime and typed as what it is rather than asserted away.
    const wrapped = (b: unknown): b is { type: 'tool-result'; content: unknown[] } =>
      (b as { type?: string })?.type === 'tool-result' && Array.isArray((b as { content?: unknown }).content)
    const content = (event.data.message.content as readonly unknown[]).flatMap(block => wrapped(block)
      ? [{ ...block, content: stub(block.content) }]
      : stub([block]))
    if (!stubbed) continue
    try {
      // Everything but the result blocks' own text is carried over verbatim. The harness compares the rest of
      // the event field by field and refuses a replacement that changed any of it: `isError` on the block, and
      // `error` and `meta` beside the message, are all part of "the rest". Rebuilding the block from its parts
      // instead of spreading it is what made every pass throw before this was written down.
      input.session.append('tool/result', {
        ...event.data,
        message: { ...event.data.message, content } as unknown as ToolResultMessage,
      }, { surfaceOp: { op: 'replace', startSeq: elision.seq, endSeq: elision.seq }, sourceEventSeqs: [elision.seq] })
    } catch (error) {
      // One result the session would not let go of must not lose the elisions already written: without this, a
      // pass that half succeeded would report nothing, and the persona would be left holding stubs that point at
      // a recall tool nobody registered.
      input.onRefused?.(elision, error)
      continue
    }
    elided++
    if (summary) summarized++
    refs.push(elision.ref)
    freed += removed - text.length
  }
  // Then the model's own reasoning, oldest answers first, the last few kept. The block stays, its text goes: the
  // provider replays a `thinking` block with no text as nothing, and the message keeps its shape.
  let reasoningElided = 0
  const answers = surfaceReasoning(input.session)
  const keep = new Set(answers.slice(Math.max(0, answers.length - input.settings.protectRecentReasoning)).map(a => a.seq))
  for (const a of answers) {
    if (freed >= state.need) break
    if (keep.has(a.seq)) continue
    const event = input.session.eventAt(a.seq)
    if (event?.type !== 'assistant/message') continue
    const data = event.data as unknown as AssistantEventData
    try {
      input.session.append('assistant/message', {
        ...data,
        message: { ...data.message, content: data.message.content.map(b => (b as { type?: string }).type === 'reasoning' ? { ...(b as object), text: '' } : b) },
        // No `sourceEventSeqs`: an assistant message carries its own source stream, and the harness refuses a
        // replacement that names one as well.
      }, { surfaceOp: { op: 'replace', startSeq: a.seq, endSeq: a.seq } })
    } catch (error) {
      input.onRefused?.({ seq: a.seq, callId: '', tool: 'reasoning', ref: String(a.seq), chars: a.chars, body: '' }, error)
      continue
    }
    reasoningElided++
    freed += a.chars
  }
  // A pass that reached what it needed is not exhausted, however little that turned out to be. What exhausted
  // means is "there is nothing left here to take", and that is the question the `Wrap-up` hangs off.
  return { elided, chars_freed: freed, summarized, refs, reasoning_elided: reasoningElided, exhausted: freed < Math.min(state.need, input.settings.minFreedChars) }
}

// -- one turn's compaction ----------------------------------------------------------------------------

/** What a turn needs to be able to compact itself, supplied by whoever staffed it. */
export interface AgentCompaction {
  settings: CompactionSettings
  /** What this route's model really does with characters, learned from what it reported ({@link CharsPerToken}). */
  charsPerToken: () => number
  /** What a request on this route costs before any history does: system prompt and tool schemas, in tokens. */
  overheadTokens: () => number
  /** Tell the calibration what the history that grew between two requests was worth. */
  observe?: (chars: number, inputTokens: number) => void
  /** Tell the calibration what one whole request cost: the history it carried, and the tokens reported for it. */
  observePrompt?: (chars: number, inputTokens: number) => void
  /** The summarizing `Direct call`. Allowed to fail; the plain `Stub` stands in its place. */
  summarize?: (body: string, tool: string) => Promise<string | undefined>
  /** Every pass, as it happens: the `Audit` log, which records what the company did when it did it. */
  onPass?: (pass: CompactionPass) => void
  /**
   * The totals of every pass whose stubs the *next* request will actually carry, told just before that request is
   * built. The `Trace` keys hang off this rather than off {@link onPass}: the loop derives a request's messages
   * before a pass runs, so the request that triggered a pass is the last one with the full history in it, and
   * marking that one `compacted` would say the opposite of what happened.
   */
  onApplied?: (totals: { elided: number; chars_freed: number; summarized: number }) => void
}

/** Below this many tokens, the step between two requests says more about caching than about a tokenizer. */
const MIN_CALIBRATION_TOKENS = 50

/** What the tools a compacted turn gains tell the persona when there is nothing to answer with. */
export const NOTHING_ELIDED = 'nothing has been elided in this turn yet, so there is nothing to read back'

/**
 * The state one turn's compaction carries: what the persona pinned, how often it has read a body back, and what
 * the last request was worth in characters (the other half of the calibration the provider reports).
 *
 * Both tools are registered on the agent's own scope. `Pin` is there from the first request, because a persona
 * knows an artefact matters when it reads it rather than when it is gone; `Recall` appears only after a pass has
 * actually taken something, because a tool that can only answer "nothing has been elided yet" is a slot and a
 * paragraph of description spent on every turn that never fills its window.
 */
export class TurnCompaction {
  private readonly pinned = new Set<string>()
  private recalls = 0
  private recallRegistered = false
  /** The history after the last pass, measured when it ran. Only a fallback: it misses what the harness appends after a pass. */
  private lastRequestChars = 0
  /** What the request before it carried and what the provider counted for it, for the delta below. */
  private lastSample: { chars: number; tokens: number } | undefined
  /** Passes already written whose stubs reach the next request. Flushed when that request is built. */
  private pending: { elided: number; chars_freed: number; summarized: number } | undefined

  constructor(private readonly deps: {
    spec: () => AgentCompaction | undefined
    session: () => SessionLike | undefined
    answerCeiling: () => number
    contextWindow: () => number | undefined
    scope: () => Context | undefined
    /** A pass that could not free enough: the turn is wrapped up instead, which is the move it was delaying. */
    onExhausted: () => void
    onError: (error: unknown) => void
  }) {}

  /**
   * A new turn on the same agent — a meeting agent's next round. Both the recall budget and the pins are this
   * turn's: a `Pin` is a statement about the work in front of the persona now, and one taken in round one would
   * otherwise protect a body for the life of the meeting and starve every later pass.
   */
  resetTurn(): void {
    this.recalls = 0
    this.pinned.clear()
  }

  /**
   * The provider's own count for the request just answered, folded into this route's chars-per-token.
   *
   * What is measured is the *difference* between two consecutive requests of the same turn, not one request
   * against its own token count. A request carries a system prompt and a tool-schema block this end cannot
   * measure, so a straight ratio counts tokens that no counted character produced, and lands low — permanently,
   * because the calibration keeps the lowest ratio it has seen. Between two requests those fixed parts are
   * identical and cancel: what is left is the history that grew, against the tokens it cost.
   */
  observeUsage(inputTokens: number): void {
    const chars = this.answeredChars()
    const previous = this.lastSample
    this.lastSample = { chars, tokens: inputTokens }
    const spec = this.deps.spec()
    // The whole request, for the fixed overhead: what it cost, less what its history is worth at the ratio held.
    if (chars > 0) spec?.observePrompt?.(chars, inputTokens)
    if (!previous || chars <= previous.chars) return
    const deltaTokens = inputTokens - previous.tokens
    // Too small a step is noise — a cached prefix, a rounding difference — not a measurement of a tokenizer.
    if (deltaTokens < MIN_CALIBRATION_TOKENS) return
    spec?.observe?.(chars - previous.chars, deltaTokens)
  }

  /** {@link answeredRequestChars}, or what the pass measured when the session cannot be read. */
  private answeredChars(): number {
    const session = this.deps.session()
    if (!session) return this.lastRequestChars
    try { return answeredRequestChars(session) } catch { return this.lastRequestChars }
  }

  /** Run one pass, if this turn is under pressure. Never throws: a failed pass leaves the wrap-up to catch the turn. */
  async run(): Promise<void> {
    const spec = this.deps.spec()
    const session = this.deps.session()
    if (!spec || !session) return
    try {
      const chars = historyChars(session)
      this.lastRequestChars = chars
      // Everything written by earlier passes is in the history this request is about to be built from: now is when
      // it becomes true of an answer, so now is when the turn's keys are told.
      if (this.pending) { spec.onApplied?.(this.pending); this.pending = undefined }
      const pass = await compact({
        session, chars,
        contextWindow: this.deps.contextWindow(),
        answerCeiling: this.deps.answerCeiling(),
        charsPerToken: spec.charsPerToken(),
        overheadTokens: spec.overheadTokens(),
        settings: spec.settings,
        pinned: this.pinned,
        ...(this.lastSample ? { anchor: this.lastSample } : {}),
        ...(spec.summarize ? { summarize: spec.summarize } : {}),
        onRefused: (elision, error) => this.deps.onError(new Error(`the session refused to elide ${elision.tool} result ${elision.ref}: ${String(error)}`)),
      })
      // The history after this pass, which is what the request about to be built is derived from. It is not all of
      // it — the harness may still append the turn's opening message — so the usage reads the session itself.
      this.lastRequestChars = historyChars(session)
      if (!pass) return
      spec.onPass?.(pass)
      if (pass.elided > 0) {
        this.registerRecall(this.deps.scope())
        const held: { elided: number; chars_freed: number; summarized: number } = this.pending ?? { elided: 0, chars_freed: 0, summarized: 0 }
        this.pending = {
          elided: held.elided + pass.elided,
          chars_freed: held.chars_freed + pass.chars_freed,
          summarized: held.summarized + pass.summarized,
        }
      }
      if (pass.exhausted) this.deps.onExhausted()
    } catch (error) {
      this.deps.onError(error)
    }
  }

  /** The pin tool, registered for the life of the agent. */
  registerPin(scope: Context | undefined): void {
    const pinned = this.pinned
    const session = this.deps.session
    scope?.tools.register(defineTool({
      name: PIN_TOOL,
      description: 'Keep one tool result in your context for the rest of this turn. Old tool results are replaced by a short note when your context fills up; a pinned one never is. Pin the few results you are actually working from — the specification you are implementing, the table you are checking against — and pin them when you read them, not once they are gone.',
      parameters: {
        ref: { type: 'string', required: true, description: 'The ref of the result to keep: the 8-character id in an elided note, or the ref reported when you pinned it before.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const ref = String(args['ref'] ?? '').trim()
        if (!/^[0-9a-f]{8}$/.test(ref)) return `"${ref}" is not a ref. A ref is the 8-character id printed in an elided note.`
        pinned.add(ref)
        const live = session()
        const known = live ? bodyForRef(live, ref) : undefined
        return known
          ? `kept: ${known.tool} result ${ref} (${known.body.length} chars) stays in your context for this turn.`
          : `kept: ${ref} stays in your context for this turn if it is still there to keep.`
      },
    }))
  }

  /** The recall tool, registered the first time a pass takes something. */
  private registerRecall(scope: Context | undefined): void {
    if (this.recallRegistered || !scope) return
    this.recallRegistered = true
    const self = this
    scope.tools.register(defineTool({
      name: RECALL_TOOL,
      description: 'Read part of a tool result that was replaced by an elided note. Give the note\'s ref, and either a phrase to search for or a character offset — you get a slice, never the whole result, because the whole result is what had to go. You may do this a limited number of times per turn.',
      parameters: {
        ref: { type: 'string', required: true, description: 'The 8-character id printed in the elided note.' },
        find: { type: 'string', description: 'A phrase to look for; the slice starts just before the match.' },
        from: { type: 'number', description: 'Character offset to start at, when you are reading the result in order.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const settings = self.deps.spec()?.settings
        const live = self.deps.session()
        if (!settings || !live) return NOTHING_ELIDED
        if (self.recalls >= settings.maxRecallCalls) return `you have already read ${self.recalls} elided results back this turn, which is the most one turn may. Work from what you have, or publish what you have.`
        const ref = String(args['ref'] ?? '').trim()
        const found = bodyForRef(live, ref)
        if (!found) return `no elided result has ref "${ref}". The ref is the 8-character id printed in the note that replaced it.`
        self.recalls++
        const find = typeof args['find'] === 'string' ? String(args['find']) : undefined
        const from = typeof args['from'] === 'number' ? Number(args['from']) : undefined
        const slice = sliceBody(found.body, { ...(find ? { find } : {}), ...(from !== undefined ? { from } : {}) }, settings.recallSliceChars)
        const head = `${found.tool} result ${ref}, characters ${slice.from}–${slice.from + slice.text.length} of ${found.body.length}${slice.truncated ? ' (more follows)' : ''}:`
        return `${head}\n${slice.text}`
      },
    }))
  }
}

