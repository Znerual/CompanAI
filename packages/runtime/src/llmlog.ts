/**
 * LLM traffic — every request a persona sent to a model, and what came back.
 *
 * The harness already logs this, per agent session, and we do not log it a second time: `request/header` carries the
 * rendered system prompt, the assembled tool schemas and the call config; `user/message`, `assistant/message` (with
 * usage), `tool/call` and `tool/result` carry the conversation; `step/start`…`step/end` bracket one request/response.
 * `ctx.sessionQuery` (the `session-query-sqlite` plugin of dsh-base) reads those logs — from memory while a session is
 * live, from its zstd file afterwards — so this module only maps events to kinds the console can filter.
 *
 * What the harness cannot know is *whose* traffic a session is. That mapping is ours: every metered assistant message
 * writes a ledger row carrying the actor, run, stage, step run, meeting or proposal, so `sessions()` builds the index
 * from the ledger and adds the sessions that died before their first message (audit `agent/*` rows carry the id).
 *
 * @module @companai/runtime/llmlog
 */
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type { Context } from '@deepseek-ai/cordis'
import type { Companai } from './core.ts'
import { ProcessError } from './engine.ts'

/**
 * What one line of traffic is. `request` is the header the harness assembled (system prompt, tool schemas, config) —
 * everything below it is the conversation; `usage` is the tokens the provider reported for the message above it.
 */
export const LLM_KINDS = ['request', 'prompt', 'reasoning', 'answer', 'tool_call', 'tool_result', 'usage', 'approval', 'error'] as const
export type LlmKind = (typeof LLM_KINDS)[number]

export interface LlmMessage {
  seq: number
  at: number
  kind: LlmKind
  /** Tool name for `tool_call`/`tool_result`, the header's reason for `request`, the tool for `approval`. */
  name?: string
  text: string
  is_error?: boolean
  tokens?: { input: number; output: number; cache_read: number; cache_write: number }
  /** Characters cut from `text` (0 when whole). */
  cut?: number
}

export interface LlmSessionRow {
  session_id: string
  first_at: number
  last_at: number
  kind: 'step' | 'jury' | 'meeting' | 'chat' | 'other'
  /** What this session was doing, e.g. `index/write-index` or a meeting title. */
  label: string
  actor?: string
  provider?: string
  model?: string
  /** Metered assistant messages — one per model response. */
  requests: number
  input_tokens: number
  output_tokens: number
  cost_usd: number
  run_id?: string
  stage_id?: string
  step_id?: string
  meeting_id?: string
  proposal_id?: string
  project_id?: string
  /** The turn ended in an error (audit `agent/turn-failed`). */
  failed?: boolean
}

const cutTo = (text: string, max: number): { text: string; cut?: number } =>
  text.length > max ? { text: text.slice(0, max), cut: text.length - max } : { text }

/** Text of a content-block list, whatever shape the block uses (`text`, or nested `content` for tool results). */
function blockText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : ''
  return blocks.map(b => {
    const block = b as { text?: string; content?: unknown }
    if (typeof block?.text === 'string') return block.text
    if (block?.content !== undefined) return blockText(block.content)
    return ''
  }).filter(Boolean).join('\n')
}

/**
 * One session's raw events as filterable traffic. Streaming deltas (`assistant/chunk` and the packed chunk rows) are
 * skipped: the folded `assistant/message` says the same thing once.
 */
export function parseSession(events: readonly SessionEvent[], maxChars: number): { model: string; system: string; tools: string[]; messages: LlmMessage[] } {
  const messages: LlmMessage[] = []
  let model = ''
  let system = ''
  let tools: string[] = []
  const push = (seq: number, at: number, kind: LlmKind, text: string, max: number, extra: Partial<LlmMessage> = {}) =>
    messages.push({ seq, at, kind, ...cutTo(text, max), ...extra })
  for (const event of events) {
    const e = event as unknown as { type: string; seq: number; time?: number; data?: Record<string, unknown> }
    const d = e.data ?? {}
    const at = e.time ?? 0
    switch (e.type) {
      case 'request/header': {
        const h = d.header as { system?: string; tools?: { name?: string }[]; config?: Record<string, unknown> } | undefined
        const names = (h?.tools ?? []).map(t => String(t?.name ?? '')).filter(Boolean)
        const cfg = h?.config ?? {}
        if (h?.system) system = h.system
        if (names.length) tools = names
        model = `${String(cfg.provider ?? '')}/${String(cfg.model ?? '')}`
        const head = [`config ${JSON.stringify(cfg)}`, names.length ? `tools (${names.length}): ${names.join(', ')}` : 'tools: none', h?.system ? `system prompt (${h.system.length} chars):\n${h.system}` : 'no system prompt'].join('\n')
        push(e.seq, at, 'request', head, maxChars, { name: String(d.reason ?? 'initial') })
        break
      }
      case 'user/message':
        push(e.seq, at, 'prompt', blockText(d.content), maxChars)
        break
      case 'assistant/message': {
        const m = d.message as { content?: { type: string; text?: string }[]; source?: { provider?: string; model?: string } } | undefined
        if (m?.source?.model) model = `${m.source.provider ?? ''}/${m.source.model}`
        for (const b of m?.content ?? []) {
          if (b.type === 'reasoning' && b.text) push(e.seq, at, 'reasoning', b.text, maxChars)
          else if (b.type === 'text' && b.text) push(e.seq, at, 'answer', b.text, maxChars)
        }
        const u = d.usage as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined
        if (u) {
          const tokens = { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cache_read: u.cacheReadTokens ?? 0, cache_write: u.cacheWriteTokens ?? 0 }
          push(e.seq, at, 'usage', `in ${tokens.input} · out ${tokens.output} · cache read ${tokens.cache_read} · cache write ${tokens.cache_write}`, maxChars, { tokens })
        }
        break
      }
      case 'tool/call':
        push(e.seq, at, 'tool_call', String(d.arguments ?? ''), maxChars, { name: String(d.name ?? '') })
        break
      case 'tool/result': {
        const m = d.message as { content?: { isError?: boolean }[] } | undefined
        const blocks = m?.content ?? []
        const failed = Boolean(d.error) || blocks.some(b => b?.isError)
        push(e.seq, at, 'tool_result', blockText(blocks), maxChars, failed ? { is_error: true } : {})
        break
      }
      case 'approval/asked':
        push(e.seq, at, 'approval', String(d.reason ?? ''), maxChars, { name: String(d.toolName ?? '') })
        break
      case 'turn/end': {
        const r = d.reason as { kind?: string; error?: { code?: string; message?: string } } | undefined
        if (r?.kind === 'error') push(e.seq, at, 'error', `${r.error?.code ?? 'error'}: ${r.error?.message ?? ''}`, maxChars, { is_error: true })
        break
      }
      default:
        if (e.type === 'llm/retry') {
          const r = d as { retry?: number; maxRetries?: number; failure?: { code?: string; message?: string } }
          push(e.seq, at, 'error', `retry ${r.retry ?? '?'}/${r.maxRetries ?? '?'}: ${r.failure?.code ?? ''} ${r.failure?.message ?? ''}`.trim(), maxChars, { is_error: true })
        }
    }
  }
  return { model, system, tools, messages }
}

/** Read one session through the harness (live session from memory, finished one from its log). */
async function readEvents(ctx: Context, sessionId: string): Promise<readonly SessionEvent[]> {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) throw new ProcessError('bad session id', 'BAD_REQUEST')
  // Lazy, non-strict lookup: the service ships in dsh-base, but a host that composed without it must still serve the
  // rest of the console instead of failing to load the plugin (which a static `inject` entry would cause).
  const query = (ctx as unknown as { get(name: string, strict?: boolean): Context['sessionQuery'] | undefined }).get('sessionQuery', false)
  if (!query) throw new ProcessError('the harness session-query service is not mounted on this host', 'BAD_STATE')
  try {
    return (await query.readSession(SessionId(sessionId))).events
  } catch (error) {
    throw new ProcessError(`session ${sessionId} cannot be read: ${error instanceof Error ? error.message : String(error)}`, 'NOT_FOUND')
  }
}

/** Who owned a metered call: the step, jury, meeting or chat behind a ledger row. */
function identify(core: Companai, row: { step_run_id?: string | undefined; stage_id?: string | undefined; proposal_id?: string | undefined; meeting_id?: string | undefined; actor?: string | undefined; run_id?: string | undefined }): Pick<LlmSessionRow, 'kind' | 'label' | 'step_id'> {
  if (row.step_run_id) {
    const sr = core.store.stepRuns.get(row.step_run_id)
    const label = [row.stage_id, sr?.step_id].filter(Boolean).join('/') || row.step_run_id
    return { kind: 'step', label, ...(sr?.step_id ? { step_id: sr.step_id } : {}) }
  }
  if (row.proposal_id) return { kind: 'jury', label: `jury ${row.stage_id ? `${row.stage_id} · ` : ''}${row.proposal_id}` }
  if (row.meeting_id) return { kind: 'meeting', label: core.store.meetings.get(row.meeting_id)?.title ?? row.meeting_id }
  if (row.actor?.startsWith('human')) return { kind: 'chat', label: 'chat with the company' }
  return { kind: 'other', label: row.run_id ? `run ${row.run_id}` : (row.actor ?? 'unattributed') }
}

/**
 * Index of LLM sessions, newest first: one row per agent session with who ran it, on which route, and what it cost.
 * Built from the ledger (one row per model response) plus the sessions that failed before their first response.
 */
export function sessions(core: Companai, opts: { run_id?: string; project_id?: string; meeting_id?: string; actor?: string; limit?: number } = {}): LlmSessionRow[] {
  const rows = new Map<string, LlmSessionRow>()
  const entries = core.store.ledger.list({
    ...(opts.run_id ? { run_id: opts.run_id } : {}),
    ...(opts.project_id ? { project_id: opts.project_id } : {}),
    ...(opts.meeting_id ? { meeting_id: opts.meeting_id } : {}),
  }, 20_000)
  for (const e of entries) {
    if (e.kind !== 'actual' || !e.agent_session_id) continue
    if (opts.actor && e.actor !== opts.actor) continue
    const prev = rows.get(e.agent_session_id)
    const row: LlmSessionRow = prev ?? {
      session_id: e.agent_session_id, first_at: e.ts, last_at: e.ts, requests: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0,
      ...identify(core, e),
      ...(e.actor ? { actor: e.actor } : {}), ...(e.run_id ? { run_id: e.run_id } : {}), ...(e.stage_id ? { stage_id: e.stage_id } : {}),
      ...(e.meeting_id ? { meeting_id: e.meeting_id } : {}), ...(e.proposal_id ? { proposal_id: e.proposal_id } : {}), ...(e.project_id ? { project_id: e.project_id } : {}),
    }
    row.first_at = Math.min(row.first_at, e.ts)
    row.last_at = Math.max(row.last_at, e.ts)
    row.requests += 1
    row.input_tokens += e.input_tokens
    row.output_tokens += e.output_tokens
    row.cost_usd += e.cost_usd
    row.provider = e.provider
    row.model = e.model
    rows.set(e.agent_session_id, row)
  }
  // A turn that died before its first assistant message never metered anything; the audit still names its session.
  for (const ev of core.store.audit.list({ type: 'agent/*', limit: 2000 })) {
    const id = ev.session_id
    if (!id) continue
    const known = rows.get(id)
    if (known) { if (ev.type === 'agent/turn-failed') known.failed = true; continue }
    if (opts.run_id && ev.ref_id !== opts.run_id) continue
    if (opts.actor && ev.actor !== opts.actor) continue
    const label = String((ev.payload as { label?: string }).label ?? ev.type)
    rows.set(id, {
      session_id: id, first_at: ev.ts, last_at: ev.ts, kind: 'other', label, actor: ev.actor,
      requests: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, failed: ev.type === 'agent/turn-failed',
      ...(ev.ref_kind === 'run' && ev.ref_id ? { run_id: ev.ref_id } : {}),
    })
  }
  return [...rows.values()].sort((a, b) => b.last_at - a.last_at).slice(0, opts.limit ?? 200)
}

/** One session's traffic: the index row (when we know it), the request header, and the messages of the wanted kinds. */
export async function session(ctx: Context, core: Companai, sessionId: string, opts: { kinds?: readonly string[]; max_chars?: number; limit?: number } = {}) {
  const maxChars = opts.max_chars ?? 4000
  const wanted = new Set((opts.kinds ?? LLM_KINDS).filter((k): k is LlmKind => (LLM_KINDS as readonly string[]).includes(k)))
  const parsed = parseSession(await readEvents(ctx, sessionId), maxChars)
  const messages = parsed.messages.filter(m => wanted.has(m.kind))
  const counts = Object.fromEntries(LLM_KINDS.map(k => [k, parsed.messages.filter(m => m.kind === k).length])) as Record<LlmKind, number>
  const index = sessions(core, { limit: 20_000 }).find(r => r.session_id === sessionId)
  return {
    session_id: sessionId, model: parsed.model, system: parsed.system, tools: parsed.tools,
    counts, total: parsed.messages.length, messages: messages.slice(-(opts.limit ?? 500)),
    ...(index ? { index } : {}),
  }
}

/**
 * The legacy transcript shape the gate inspector renders (roles, not kinds): the system prompt, the task, what the
 * agent said, which tools it called with what, and what came back.
 */
export async function transcript(ctx: Context, sessionId: string, maxChars: number) {
  const parsed = parseSession(await readEvents(ctx, sessionId), maxChars)
  const role: Partial<Record<LlmKind, string>> = { prompt: 'user', reasoning: 'reasoning', answer: 'assistant', tool_call: 'tool-call', tool_result: 'tool-result', approval: 'approval', error: 'error' }
  const turns = parsed.messages.flatMap(m => {
    const r = role[m.kind]
    return r ? [{ at: m.at, role: r, text: m.text, ...(m.name ? { name: m.name } : {}), ...(m.is_error ? { is_error: true } : {}) }] : []
  })
  return { session_id: sessionId, model: parsed.model, system: parsed.system, turns, tool_calls: turns.filter(t => t.role === 'tool-call').length }
}
