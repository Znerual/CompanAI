import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CompanaiStore } from '@companai/store'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { Traces, toParts } from '../src/traces.ts'
import { Trace, TRACE_SCHEMA_VERSION } from '@companai/domain'
import { Companai } from '../src/core.ts'
import { makeServices } from './harness.ts'

/** A model answer as the provider streams it: thinking, then text, then usage, then a terminal finish. */
function answer(opts: { reasoning?: string; text?: string; tool?: { id: string; name: string; args: string }; finish?: StreamChunk & { type: 'finish' } } = {}): StreamChunk[] {
  const chunks: StreamChunk[] = []
  let index = 0
  if (opts.reasoning !== undefined) {
    chunks.push({ type: 'block-start', index, blockType: 'reasoning' }, { type: 'block-delta', index, delta: { type: 'reasoning', text: opts.reasoning } }, { type: 'block-end', index, block: { type: 'reasoning', text: opts.reasoning } })
    index++
  }
  if (opts.text !== undefined) {
    chunks.push({ type: 'block-start', index, blockType: 'text' }, { type: 'block-delta', index, delta: { type: 'text', text: opts.text } }, { type: 'block-end', index, block: { type: 'text', text: opts.text } })
    index++
  }
  if (opts.tool) {
    const block = { type: 'tool-call' as const, id: opts.tool.id as never, name: opts.tool.name, arguments: opts.tool.args }
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' }, { type: 'block-end', index, block })
    index++
  }
  chunks.push({ type: 'usage', usage: { inputTokens: 120, outputTokens: 9 } })
  chunks.push(opts.finish ?? { type: 'finish', reason: { kind: 'stop' } })
  return chunks
}

function setup(): { ctx: Context; store: CompanaiStore; traces: Traces; call: (options: Record<string, unknown>, chunks: StreamChunk[]) => Promise<StreamChunk[]> } {
  const dir = mkdtempSync(join(tmpdir(), 'companai-trace-capture-'))
  const ctx = new Context()
  const store = new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') })
  const traces = new Traces(ctx, store)
  traces.install()
  const call = async (options: Record<string, unknown>, chunks: StreamChunk[]): Promise<StreamChunk[]> => {
    const seen: StreamChunk[] = []
    const stream = ctx.waterfall('llm/stream' as never, options as never, () => (async function* () { yield* chunks })() as never) as unknown as AsyncIterable<StreamChunk>
    for await (const chunk of stream) seen.push(chunk)
    return seen
  }
  return { ctx, store, traces, call }
}

const request = { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], system: 'be brief', temperature: 0, maxTokens: 256 }

describe('trace capture', () => {
  it('stores each turn of a session as what it added, and reads every one back whole', async () => {
    const { store, traces, call } = setup()
    // Turn-sized rather than word-sized: an envelope naming its base costs ~90 characters, so a conversation
    // smaller than that is rightly stored whole and would prove nothing here.
    const say = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}: ${String(i).repeat(400)}` }))
    // Three turns of one session, each sending the whole conversation plus one more message — the shape that made
    // a session cost O(N²) in message bytes when every turn was stored whole.
    await traces.within({ run_id: 'run_1' }, async () => {
      for (let n = 1; n <= 3; n++) await call({ ...request, sessionId: 'sess_a', messages: say(n) }, answer({ text: 'ok' }))
    })
    const rows = store.traces!.list().sort((a, b) => a.at - b.at)
    expect(rows).toHaveLength(3)
    for (let i = 0; i < 3; i++) {
      expect(store.traces!.blob(rows[i]!.messages_hash!), 'the whole conversation of that turn').toBe(JSON.stringify(say(i + 1)))
    }
    const bases = store.db.prepare('SELECT count(*) n FROM trace_blobs WHERE base_hash IS NOT NULL').get() as unknown as { n: number }
    expect(bases.n, 'the turns after the first are stored against the one before them').toBe(2)
  })

  it('does not build one session\'s conversation out of another\'s', async () => {
    const { store, traces, call } = setup()
    await traces.within({ run_id: 'run_1' }, () => call({ ...request, sessionId: 'sess_a', messages: [{ role: 'user', content: 'mine' }] }, answer({ text: 'ok' })))
    await traces.within({ run_id: 'run_2' }, () => call({ ...request, sessionId: 'sess_b', messages: [{ role: 'user', content: 'theirs' }] }, answer({ text: 'ok' })))
    const bases = store.db.prepare('SELECT count(*) n FROM trace_blobs WHERE base_hash IS NOT NULL').get() as unknown as { n: number }
    expect(bases.n, 'two sessions share no history, so neither is stored against the other').toBe(0)
  })

  it('books the tokens of every response, including the ones the agent loop never accepts as a message', async () => {
    const { traces, call } = setup()
    const booked: { provider: string; model: string; usage: { inputTokens: number; outputTokens: number }; sessionId: string; attribution: Record<string, unknown> }[] = []
    traces.meter = (report, attribution) => { booked.push({ ...report, usage: { inputTokens: report.usage.input_tokens, outputTokens: report.usage.output_tokens }, attribution: attribution as Record<string, unknown> }) }
    // A turn cut off at its token ceiling: fully captured, and — when the meter read `assistant/message` — never booked.
    await traces.within({ run_id: 'run_1', actor: 'writer:alpha' }, () => call(request, answer({ text: 'half an ans', finish: { type: 'finish', reason: { kind: 'max-tokens' } } })))
    expect(booked, 'a response with tokens on it is a response that was paid for').toHaveLength(1)
    expect(booked[0]).toMatchObject({ provider: 'ait-internal', model: 'qwen3.8-flash-next', usage: { inputTokens: 120, outputTokens: 9 } })
    expect(booked[0]!.attribution, 'booked to the same keys the Trace carries, so the two join').toMatchObject({ run_id: 'run_1', actor: 'writer:alpha' })
  })

  it('books nothing for a call nobody opened a context for, nor for a response that reports no tokens', async () => {
    const { traces, call } = setup()
    const booked: unknown[] = []
    traces.meter = r => { booked.push(r) }
    // The person's own harness chat: same waterfall, not the company's spend.
    await call(request, answer({ text: 'hello' }))
    // A request the endpoint refused before it ran: captured, with nothing to book.
    await traces.within({ run_id: 'run_1' }, () => call(request, [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }, { type: 'finish', reason: { kind: 'error', failure: { code: 'endpoint', message: 'refused' } } } as never]))
    expect(booked).toHaveLength(0)
  })

  it('writes one trace per model call, with the answer in the parts the model emitted', async () => {
    const { store, traces, call } = setup()
    await traces.within({}, () => call(request, answer({ reasoning: 'the question is simple', text: 'hello' })))
    const rows = store.traces!.list()
    expect(rows).toHaveLength(1)
    const trace = store.traces!.get(rows[0]!.id)!
    expect(trace.parts.map(p => p.type)).toEqual(['reasoning', 'text'])
    expect(trace.parts[0]!.text).toBe('the question is simple')
    expect(trace.request.provider).toBe('ait-internal')
    expect(trace.request.temperature).toBe(0)
    expect(trace.request.max_tokens).toBe(256)
    expect(trace.usage).toMatchObject({ input_tokens: 120, output_tokens: 9 })
    store.close()
  })

  it('passes every chunk through untouched', async () => {
    const { store, call } = setup()
    const chunks = answer({ text: 'hello' })
    const seen = await call(request, chunks)
    expect(seen).toEqual(chunks)
    store.close()
  })

  it('keeps the thinking beside the text rather than folded into it', async () => {
    const { store, traces, call } = setup()
    await traces.within({}, () => call(request, answer({ reasoning: 'weighing two options', text: 'the second one' })))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.parts).toEqual([
      { type: 'reasoning', text: 'weighing two options' },
      { type: 'text', text: 'the second one' },
    ])
    store.close()
  })

  it('records a tool call as its own part, with the arguments the model wrote', async () => {
    const { store, traces, call } = setup()
    await traces.within({}, () => call(request, answer({ text: 'reporting', tool: { id: 'call_1', name: 'companai_submit', args: '{"title":"x"}' } })))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    const toolPart = trace.parts.find(p => p.type === 'tool-call')!
    expect(toolPart.name).toBe('companai_submit')
    expect(toolPart.arguments).toBe('{"title":"x"}')
    expect(toolPart.tool_call_id).toBe('call_1')
    store.close()
  })

  it('records a ceiling hit as the finish reason rather than as a normal answer', async () => {
    const { store, traces, call } = setup()
    await traces.within({}, () => call(request, answer({ text: 'a long answer that ran out of', finish: { type: 'finish', reason: { kind: 'max-tokens' } } })))
    expect(store.traces!.list()[0]!.finish).toBe('max-tokens')
    store.close()
  })

  it('keeps a failed call, with the provider failure on it', async () => {
    const { store, traces, call } = setup()
    const failure = { code: 'ECONNREFUSED', message: 'connection refused', provider: 'ait-internal', retryable: true }
    await traces.within({}, () => call(request, [{ type: 'finish', reason: { kind: 'error', failure } } as StreamChunk]))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.finish).toBe('error')
    expect(trace.failure).toEqual({ code: 'ECONNREFUSED', message: 'connection refused' })
    expect(trace.parts).toEqual([])
    store.close()
  })

  it('attributes a call to the work it was made for', async () => {
    const { store, traces, call } = setup()
    await traces.within({ run_id: 'run_1', step_run_id: 'stp_1', actor: 'scientific:p:default', project_id: 'proj_1', priority: 'foreground', guidelines_version: 'gv_abc' },
      () => call(request, answer({ text: 'done' })))
    const row = store.traces!.list({ run_id: 'run_1' })[0]!
    expect(row.step_run_id).toBe('stp_1')
    expect(row.project_id).toBe('proj_1')
    expect(row.guidelines_version).toBe('gv_abc')
    expect(store.traces!.get(row.id)!.priority).toBe('foreground')
    store.close()
  })

  it("prefers the keys of the call's own session over the context it happened to run in", async () => {
    const { store, traces, call } = setup()
    traces.bind('ses_1', { run_id: 'run_owner', actor: 'scientific:p:default' })
    await traces.within({ run_id: 'run_bystander' }, () => call({ ...request, sessionId: 'ses_1' }, answer({ text: 'done' })))
    const row = store.traces!.list()[0]!
    expect(row.run_id).toBe('run_owner')
    expect(row.agent_session_id).toBe('ses_1')
    store.close()
  })

  it('keeps a company call it cannot place, rather than dropping it', async () => {
    const { store, traces, call } = setup()
    // An empty context is what `DirectLlm` opens for a call whose caller named no keys: still the company's work.
    await traces.within({}, () => call(request, answer({ text: 'facilitator decision' })))
    expect(store.traces!.list({ run_id: null })).toHaveLength(1)
    store.close()
  })

  it("marks a call it could not place, rather than claiming it as the company's", async () => {
    const { store, traces, call } = setup()
    // The person's own harness chat runs through the same global waterfall, and arrives here with no keys at all.
    await call(request, answer({ text: 'a private conversation' }))
    await traces.within({ run_id: 'run_1' }, () => call(request, answer({ text: 'company work' })))
    expect(store.traces!.list({ origin: 'unknown' })).toHaveLength(1)
    expect(store.traces!.list({ origin: 'company' })).toHaveLength(1)
    expect(traces.unplacedCalls).toBe(1)
    store.close()
  })

  it('interns the system prompt once across many calls of the same persona', async () => {
    const { store, traces, call } = setup()
    for (let i = 0; i < 5; i++) {
      await traces.within({}, () => call({ ...request, messages: [{ role: 'user', content: [{ type: 'text', text: `question ${i}` }] }] }, answer({ text: `answer ${i}` })))
    }
    // One system prompt, five distinct message lists: the prompt is stored once however often the persona speaks.
    expect(store.traces!.blobCount()).toBe(6)
    expect(store.traces!.list()).toHaveLength(5)
    const hashes = new Set(store.traces!.list().map(r => store.traces!.get(r.id)!.request.system_hash))
    expect(hashes.size).toBe(1)
    store.close()
  })

  it('does not fail a turn when the trace cannot be written', async () => {
    const { store, call } = setup()
    store.close()
    const chunks = answer({ text: 'still answers' })
    await expect(call(request, chunks)).resolves.toEqual(chunks)
  })

  it('installs nothing when the company keeps no traces', async () => {
    const ctx = new Context()
    const store = CompanaiStore.memory()
    new Traces(ctx, store).install()
    const seen: StreamChunk[] = []
    const chunks = answer({ text: 'hi' })
    for await (const c of ctx.waterfall('llm/stream' as never, request as never, () => (async function* () { yield* chunks })() as never) as unknown as AsyncIterable<StreamChunk>) seen.push(c)
    expect(seen).toEqual(chunks)
    store.close()
  })
})

describe('what happened to the turn while it ran', () => {
  it('marks every answer written after the tools closed, and none before', async () => {
    const { store, traces, call } = setup()
    const context = { run_id: 'run_1' } as Record<string, unknown>
    traces.bind('ses_w', context)
    await call({ ...request, sessionId: 'ses_w' }, answer({ text: 'researching' }))
    context.wrap_up = 'context'
    await call({ ...request, sessionId: 'ses_w' }, answer({ text: 'publishing what I have' }))
    const [first, second] = store.traces!.list().map(r => store.traces!.get(r.id)!)
    expect(first!.wrap_up).toBeUndefined()
    expect(second!.wrap_up).toBe('context')
    store.close()
  })

  it('forgets what happened to an attempt that was thrown away', async () => {
    const { store, traces, call } = setup()
    // What core does on failover: the abandoned session's flags go, because the new session has its own context
    // window and its own ceiling, and only the failover itself is true of it.
    const context = { run_id: 'run_1', wrap_up: 'context', ceiling_raised: true } as Record<string, unknown>
    delete context.wrap_up
    delete context.ceiling_raised
    context.failover = true
    traces.bind('ses_f', context)
    await call({ ...request, sessionId: 'ses_f' }, answer({ text: 'the second attempt' }))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.wrap_up).toBeUndefined()
    expect(trace.ceiling_raised).toBeUndefined()
    expect(trace.failover).toBe(true)
    store.close()
  })

  it('marks an answer written after a raise, and one written on another candidate', async () => {
    const { store, traces, call } = setup()
    const context = { run_id: 'run_1', ceiling_raised: true, failover: true } as Record<string, unknown>
    traces.bind('ses_r', context)
    await call({ ...request, sessionId: 'ses_r' }, answer({ text: 'the long one' }))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.ceiling_raised).toBe(true)
    expect(trace.failover).toBe(true)
    store.close()
  })
})

describe('one turn, one counter', () => {
  it('counts a loop call and a direct call of the same turn in one sequence', async () => {
    const { store, traces, call } = setup()
    // What core does: the turn's context is the ALS scope AND the session's binding, one object. Two objects would
    // count from 0 independently, and two calls of one turn would claim the same place in it.
    const context = { run_id: 'run_1', step_run_id: 'stp_1' }
    await traces.within(context, async () => {
      traces.bind('ses_one', context)
      // The agent loop's own call, placed by its session.
      await call({ ...request, sessionId: 'ses_one' }, answer({ text: 'loop turn' }))
      // A direct call made inside the same turn (a web search, a facilitator question): placed by the scope.
      await call(request, answer({ text: 'a direct call' }))
      await call({ ...request, sessionId: 'ses_one' }, answer({ text: 'loop turn again' }))
    })
    expect(store.traces!.list().map(r => store.traces!.get(r.id)!.seq)).toEqual([0, 1, 2])
    store.close()
  })
})

describe('binding a turn to its session', () => {
  it('gives the runner a way to announce its session, and lets it go when the turn ends', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const bound: string[] = []
    const released: string[] = []
    core.traces.bind = (id, context) => { bound.push(id); void context }
    core.traces.release = id => { released.push(id) }
    // The test harness replaces `runAgent`; this reaches past it to the real one, with a stubbed runner beneath.
    core.runner.runOnce = (async spec => {
      spec.onSession?.('ses_bound')
      return { sessionId: 'ses_bound', text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }, toolCalls: [], retries: 0, turnEnd: 'completed', route: spec.route, startSeq: 0, endSeq: 1 }
    }) as never
    await Companai.prototype.runAgent.call(core, { label: 'test', persona: 'p', route: { provider: 'test', model: 'fake-model' } } as never, 'go', { run_id: 'run_1', actor: 'scientific:p:default' })
    expect(bound).toEqual(['ses_bound'])
    expect(released).toEqual(['ses_bound'])
  })
})

describe('toParts', () => {
  it('keeps an unknown block type so a reader knows something stood there', () => {
    expect(toParts([{ type: 'image' } as never])).toEqual([{ type: 'image', text: '' }])
  })
})

describe('whether capture is alive', () => {
  it('says what it has kept and what it has lost', async () => {
    const { store, traces, call } = setup()
    await traces.within({ run_id: 'run_1' }, () => call(request, answer({ text: 'company work' })))
    await call(request, answer({ text: 'somebody else’s call' }))
    expect(traces.health()).toEqual({ capturing: true, failures: 0, unplaced: 1, traces: 2 })
    store.close()
  })

  it('says it is not capturing at all, rather than reading like a company that has nothing to show yet', () => {
    const store = CompanaiStore.memory()
    const traces = new Traces(new Context(), store)
    traces.install()
    expect(traces.health().capturing).toBe(false)
    store.close()
  })

  it('counts a write it could not make, without failing the turn', async () => {
    const { store, traces, call } = setup()
    store.close()
    await traces.within({}, () => call(request, answer({ text: 'still answers' })))
    expect(traces.captureFailures).toBe(1)
  })
})

describe('the shape a Trace was written in', () => {
  it('stamps every record with the schema version capture is writing', async () => {
    const { store, traces, call } = setup()
    await traces.within({}, () => call(request, answer({ text: 'hello' })))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.schema_version).toBe(TRACE_SCHEMA_VERSION)
    store.close()
  })

  it('reads a record written before capture recorded its own shape as version 0', () => {
    // What a shard written by an earlier build holds: no `schema_version`, so absence has to mean something.
    const parsed = Trace.parse({ id: 'trc_old', at: 1, request: { provider: 'p', model: 'm', messages_hash: 'h' }, finish: 'stop' })
    expect(parsed.schema_version).toBe(0)
    expect(parsed.request.sampler_pinned).toBe(false)
  })
})

describe('the sampler that produced the answer', () => {
  it('records the settings the call was made with, and says the company chose them', async () => {
    const { store, traces, call } = setup()
    await traces.within({}, () => call({ ...request, temperature: 0.3, topP: 0.95, topK: 40, seed: 7 }, answer({ text: 'hello' })))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.request.temperature).toBe(0.3)
    expect(trace.request.top_p).toBe(0.95)
    expect(trace.request.top_k).toBe(40)
    expect(trace.request.seed).toBe(7)
    expect(trace.request.sampler_pinned).toBe(true)
    store.close()
  })

  it('says so when the sampler was left to whatever the server was configured with', async () => {
    const { store, traces, call } = setup()
    const { temperature: _omitted, ...unpinned } = request
    await traces.within({}, () => call(unpinned, answer({ text: 'hello' })))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.request.sampler_pinned).toBe(false)
    expect(trace.request.temperature).toBeUndefined()
    store.close()
  })
})

describe('where a call stands in its turn', () => {
  it('counts the calls of one turn in the order they were made', async () => {
    const { store, traces, call } = setup()
    const context = {}
    await traces.within(context, async () => {
      await call(request, answer({ text: 'first, calling a tool' }))
      await call(request, answer({ text: 'second' }))
      await call(request, answer({ text: 'third' }))
    })
    expect(store.traces!.list().map(r => store.traces!.get(r.id)!.seq)).toEqual([0, 1, 2])
    store.close()
  })

  it('counts each turn from zero, so one turn never reads as a continuation of another', async () => {
    const { store, traces, call } = setup()
    await traces.within({ run_id: 'run_1' }, () => call(request, answer({ text: 'turn one' })))
    await traces.within({ run_id: 'run_1' }, () => call(request, answer({ text: 'turn two' })))
    expect(store.traces!.list().map(r => store.traces!.get(r.id)!.seq)).toEqual([0, 0])
    store.close()
  })

  it('counts a bound session the same way, however the call found its keys', async () => {
    const { store, traces, call } = setup()
    traces.bind('ses_seq', { run_id: 'run_1' })
    await call({ ...request, sessionId: 'ses_seq' }, answer({ text: 'first' }))
    await call({ ...request, sessionId: 'ses_seq' }, answer({ text: 'second' }))
    expect(store.traces!.list().map(r => store.traces!.get(r.id)!.seq)).toEqual([0, 1])
    store.close()
  })

  it('leaves a call nobody opened a turn for without a place in one', async () => {
    const { store, call } = setup()
    await call(request, answer({ text: 'the person’s own chat' }))
    expect(store.traces!.get(store.traces!.list()[0]!.id)!.seq).toBeUndefined()
    store.close()
  })
})

describe('a trace is booked to the same project as the ledger', () => {
  /**
   * `Attribution.project_id` is documented as derived when absent, and the ledger derives it at booking
   * (`Companai.bookingProject`). Capture used to write the raw field instead, so every trace of a run that did not
   * name its project explicitly — which is every persona turn — landed with a null `project_id`, and a `TraceExport`
   * selected by project came back empty.
   */
  function core() {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core as unknown as Companai
    c.specialists.createProject({ id: 'library', display_name: 'Library', kind: 'leit', default_booking: true, charter: { mission: 'know what we have' } })
    c.specialists.createProject({ id: 'drones', display_name: 'Drones', kind: 'delivery' })
    return c
  }

  it('takes the run\'s project when the attribution does not name one', () => {
    const c = core()
    c.store.runs.put({ id: 'run_1', process_id: 'p', process_version: '1', project_id: 'drones', state: 'running', completed_stages: [], participants: [], run_context: {}, created_at: Date.now(), updated_at: Date.now() } as never)
    expect(c.traceContext({}, { run_id: 'run_1' }).project_id).toBe('drones')
  })

  it('falls back to the default-booking Leitprojekt, exactly as the ledger does', () => {
    const c = core()
    expect(c.traceContext({}, { actor: 'human' }).project_id).toBe('library')
    expect(c.traceContext({}, { actor: 'human' }).project_id).toBe(c.bookingProject({ actor: 'human' }))
  })

  it('keeps a project the attribution names explicitly', () => {
    const c = core()
    c.store.runs.put({ id: 'run_2', process_id: 'p', process_version: '1', project_id: 'drones', state: 'running', completed_stages: [], participants: [], run_context: {}, created_at: Date.now(), updated_at: Date.now() } as never)
    expect(c.traceContext({}, { run_id: 'run_2', project_id: 'library' }).project_id).toBe('library')
  })
})
