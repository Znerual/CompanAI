import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { makeServices } from './harness.ts'
import { LLM_KINDS, parseSession, sessions } from '../src/llmlog.ts'
import { CompanaiApi, READ_OPS } from '../src/api.ts'

/** A session log the way the harness writes one: the request header, the task, a tool round trip, a failed turn. */
const log = (): SessionEvent[] => [
  { type: 'session', seq: 0, time: 1, data: {} },
  { type: 'request/header', seq: 1, time: 10, data: { reason: 'initial', header: { config: { provider: 'mistral', model: 'zai-glm-5-2', maxTokens: 8192 }, system: 'You are Aris.', tools: [{ name: 'bash' }, { name: 'companai_submit' }] } } },
  { type: 'user/message', seq: 2, time: 11, data: { content: [{ type: 'text', text: 'Task: count the files.' }] } },
  { type: 'assistant/chunk', seq: 3, time: 12, data: { chunk: { type: 'text-delta', text: 'ignored delta' } } },
  { type: 'assistant/message', seq: 4, time: 13, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'Think first.' }, { type: 'text', text: 'Running ls.' }], source: { provider: 'mistral', model: 'zai-glm-5-2' } }, usage: { inputTokens: 120, outputTokens: 7, cacheReadTokens: 100 } } },
  { type: 'tool/call', seq: 5, time: 14, data: { name: 'bash', arguments: '{"command":"ls"}' } },
  { type: 'tool/result', seq: 6, time: 15, data: { message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: 'a.txt\nb.txt' }] }] } } },
  { type: 'tool/result', seq: 7, time: 16, data: { error: { name: 'E', code: 'DENIED' }, message: { content: [{ type: 'tool-result', isError: true, content: [{ type: 'text', text: 'denied' }] }] } } },
  { type: 'turn/end', seq: 8, time: 17, data: { turn: 1, reason: { kind: 'error', error: { code: 'PROVIDER', message: 'stream dropped' } } } },
] as unknown as SessionEvent[]

describe('LLM traffic (the harness log, read through sessionQuery)', () => {
  it('maps a session log to filterable kinds, keeps the system prompt and tool schemas, skips streaming deltas', () => {
    const parsed = parseSession(log(), 4000)
    expect(parsed.model).toBe('mistral/zai-glm-5-2')
    expect(parsed.system).toBe('You are Aris.')
    expect(parsed.tools).toEqual(['bash', 'companai_submit'])
    expect(parsed.messages.map(m => m.kind)).toEqual(['request', 'prompt', 'reasoning', 'answer', 'usage', 'tool_call', 'tool_result', 'tool_result', 'error'])
    const byKind = (k: string) => parsed.messages.filter(m => m.kind === k)
    // the request line carries what the model was actually configured and equipped with
    expect(byKind('request')[0]!.name).toBe('initial')
    expect(byKind('request')[0]!.text).toContain('"model":"zai-glm-5-2"')
    expect(byKind('request')[0]!.text).toContain('tools (2): bash, companai_submit')
    expect(byKind('request')[0]!.text).toContain('You are Aris.')
    expect(byKind('tool_call')[0]).toMatchObject({ name: 'bash', text: '{"command":"ls"}' })
    expect(byKind('tool_result')[0]!.text).toBe('a.txt\nb.txt')
    expect(byKind('tool_result')[0]!.is_error).toBeUndefined()
    expect(byKind('tool_result')[1]!.is_error).toBe(true)
    expect(byKind('usage')[0]!.tokens).toEqual({ input: 120, output: 7, cache_read: 100, cache_write: 0 })
    expect(byKind('error')[0]!.text).toBe('PROVIDER: stream dropped')
    // every kind the parser produced here is one the console offers as a toggle
    for (const m of parsed.messages) expect(LLM_KINDS).toContain(m.kind)
  })

  it('truncates each message to the asked length and says how much was cut', () => {
    const long = [{ type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'x'.repeat(500) }] } }] as unknown as SessionEvent[]
    const [m] = parseSession(long, 100).messages
    expect(m!.text).toHaveLength(100)
    expect(m!.cut).toBe(400)
    expect(parseSession(long, 4000).messages[0]!.cut).toBeUndefined()
  })

  it('indexes sessions from the ledger with the identity the harness does not know', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core, meetings } = services
    const { meeting } = meetings.schedule({ title: 'Weekly review', agenda_md: 'Where do we stand?', participants: ['scientific'], prepare: false })
    core.meter({ provider: 'mistral', model: 'zai-glm-5-2', usage: { inputTokens: 100, outputTokens: 10 }, sessionId: 'aaaaaaaa-1111-2222-3333-444444444444' }, { actor: 'scientific:p:aris', meeting_id: meeting.id })
    core.meter({ provider: 'mistral', model: 'zai-glm-5-2', usage: { inputTokens: 50, outputTokens: 5 }, sessionId: 'aaaaaaaa-1111-2222-3333-444444444444' }, { actor: 'scientific:p:aris', meeting_id: meeting.id })
    core.meter({ provider: 'test', model: 'fake-model', usage: { inputTokens: 1, outputTokens: 1 }, sessionId: 'bbbbbbbb-1111-2222-3333-444444444444' }, { actor: 'human:chat' })
    const rows = sessions(core)
    const mtg = rows.find(r => r.session_id.startsWith('aaaa'))!
    expect(mtg).toMatchObject({ kind: 'meeting', label: 'Weekly review', actor: 'scientific:p:aris', provider: 'mistral', model: 'zai-glm-5-2', requests: 2, input_tokens: 150, output_tokens: 15 })
    expect(mtg.cost_usd).toBeGreaterThan(0)
    expect(rows.find(r => r.session_id.startsWith('bbbb'))).toMatchObject({ kind: 'chat', label: 'chat with the company', requests: 1 })
    // newest first, so the console's merged log reads top-down
    expect(rows.map(r => r.last_at)).toEqual([...rows.map(r => r.last_at)].sort((a, b) => b - a))
  })

  it('the traffic ops are reads: a polled console must not write audit rows (it fed itself events and refetched)', async () => {
    const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
    const { core, engine, decisions, meetings, autonomy } = services
    const api = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
    const before = core.store.audit.list({ desc: true, limit: 1 })[0]?.seq ?? 0
    for (const op of ['llm.kinds', 'llm.sessions', 'audit.list']) await api.ops.get(op)!({ limit: 5 })
    expect(core.store.audit.list({ desc: true, limit: 1 })[0]?.seq ?? 0).toBe(before)
    // and a mutating op still is audited
    await api.ops.get('projects.create')!({ id: 'audited', display_name: 'Audited' })
    expect(core.store.audit.list({ desc: true, limit: 1 })[0]!.seq).toBeGreaterThan(before)
  })

  it('every op the console polls is a read: one that is not feeds itself events and refetches', () => {
    // The panes poll these on the console-wide tick. A miss here is not a wrong answer, it is a loop.
    for (const op of ['state', 'inbox.list', 'timeline.list', 'runs.list', 'runs.get', 'meetings.get', 'meetings.turns', 'projects.overview', 'personas.activity', 'budget.summary', 'usage.series', 'schedule.load', 'store.doctor', 'llm.sessions', 'audit.list', 'jobs.list']) {
      expect(READ_OPS.test(op), `${op} is polled by the console and must be a read`).toBe(true)
    }
    for (const op of ['meetings.say', 'runs.execute', 'runs.set_priority', 'projects.create', 'proposals.decide']) {
      expect(READ_OPS.test(op), `${op} changes something and must be audited`).toBe(false)
    }
  })

  it('the newest audit events are readable, not only the oldest page', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core } = services
    for (let i = 0; i < 12; i++) core.record('test/event', 'human', { i })
    const newest = core.store.audit.list({ desc: true, limit: 3 })
    const oldest = core.store.audit.list({ limit: 3 })
    expect(newest.map(e => e.payload.i)).toEqual([9, 10, 11]) // still oldest-first within the page
    expect(newest[2]!.seq).toBeGreaterThan(oldest[2]!.seq)
  })
})

describe('query embeddings are cached', () => {
  it('asks the server once per distinct text and keeps the newest 512', async () => {
    let calls = 0
    const ctx = { logger: { warn() {}, info() {}, debug() {} } } as never
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => { calls++; return { ok: true, async json() { return { data: [{ embedding: [1, 0, 0, 0] }] } } } }) as never
    try {
      // The cache is a wrapper around any provider, which is how createEmbeddings composes them.
      const { CachedEmbeddings, OpenAiCompatibleEmbeddings } = await import('../src/embeddings.ts')
      const e = new CachedEmbeddings(new OpenAiCompatibleEmbeddings(ctx, { provider: 'openai-compatible', baseURL: 'http://x/v1', model: 'm' } as never))
      const a = await e.embed('which calls fit our fingerprint work?')
      const b = await e.embed('which calls fit our fingerprint work?')
      expect(calls, 'the same question is embedded once').toBe(1)
      expect([...b]).toEqual([...a])
      await e.embed('a different question')
      expect(calls).toBe(2)
      // the cache is bounded: 512 distinct texts later, the first one is gone
      for (let i = 0; i < 512; i++) await e.embed(`filler ${i}`)
      const before = calls
      await e.embed('which calls fit our fingerprint work?')
      expect(calls, 'the oldest entry was evicted, so it is fetched again').toBe(before + 1)
    } finally { globalThis.fetch = originalFetch }
  })
})
