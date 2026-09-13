import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CompanaiStore } from '@companai/store'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { Traces, toParts } from '../src/traces.ts'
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
  it('writes one trace per model call, with the answer in the parts the model emitted', async () => {
    const { store, call } = setup()
    await call(request, answer({ reasoning: 'the question is simple', text: 'hello' }))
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
    const { store, call } = setup()
    await call(request, answer({ reasoning: 'weighing two options', text: 'the second one' }))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.parts).toEqual([
      { type: 'reasoning', text: 'weighing two options' },
      { type: 'text', text: 'the second one' },
    ])
    store.close()
  })

  it('records a tool call as its own part, with the arguments the model wrote', async () => {
    const { store, call } = setup()
    await call(request, answer({ text: 'reporting', tool: { id: 'call_1', name: 'companai_submit', args: '{"title":"x"}' } }))
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    const toolPart = trace.parts.find(p => p.type === 'tool-call')!
    expect(toolPart.name).toBe('companai_submit')
    expect(toolPart.arguments).toBe('{"title":"x"}')
    expect(toolPart.tool_call_id).toBe('call_1')
    store.close()
  })

  it('records a ceiling hit as the finish reason rather than as a normal answer', async () => {
    const { store, call } = setup()
    await call(request, answer({ text: 'a long answer that ran out of', finish: { type: 'finish', reason: { kind: 'max-tokens' } } }))
    expect(store.traces!.list()[0]!.finish).toBe('max-tokens')
    store.close()
  })

  it('keeps a failed call, with the provider failure on it', async () => {
    const { store, call } = setup()
    const failure = { code: 'ECONNREFUSED', message: 'connection refused', provider: 'ait-internal', retryable: true }
    await call(request, [{ type: 'finish', reason: { kind: 'error', failure } } as StreamChunk])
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

  it('keeps a call it cannot place, rather than dropping it', async () => {
    const { store, call } = setup()
    await call(request, answer({ text: 'facilitator decision' }))
    expect(store.traces!.list({ run_id: null })).toHaveLength(1)
    store.close()
  })

  it('interns the system prompt once across many calls of the same persona', async () => {
    const { store, call } = setup()
    for (let i = 0; i < 5; i++) {
      await call({ ...request, messages: [{ role: 'user', content: [{ type: 'text', text: `question ${i}` }] }] }, answer({ text: `answer ${i}` }))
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
