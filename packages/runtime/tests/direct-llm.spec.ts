/**
 * Direct calls: the model calls the company makes itself, outside any agent session.
 *
 * A direct call is not an agent turn and must not borrow its assumptions — it walks its Tier's Candidates on its
 * own, it says so when a reasoning model spent the whole budget thinking, and a JSON call asks for no thinking at all.
 */
import { describe, expect, it } from 'vitest'
import { DirectCallError, DirectLlm, type DirectTier } from '../src/llm.ts'
import type { ModelRoute } from '../src/config.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const SMALL: ModelRoute[] = [
  { provider: 'ait-internal', model: 'qwen3.8-27b' },
  { provider: 'lmstudio', model: 'qwen3.8-27b@q4_k_s' },
  { provider: 'mistral', model: 'mistral-medium-latest' },
]

type Reply = { text?: string; reasoning?: string; error?: string }

/** A `DirectLlm` over a scripted stream, wired the way the core wires the real one. */
function scripted(reply: (route: ModelRoute, options: Record<string, unknown>) => Reply, candidates: ModelRoute[] = SMALL, offersOff = false) {
  const tried: { route: string; options: Record<string, unknown> }[] = []
  const events: { type: string; payload: Record<string, unknown> }[] = []
  const ctx = {
    llm: {
      // What the AIT models do: a reasoning model that offers no way to be asked for less of it.
      resolveModelInfo: async (provider: string, id: string) => ({ provider, id, name: id, ...(offersOff ? { reasoning: { efforts: [{ id: 'off', name: 'Off' }] } } : {}) }),
      async *stream(options: Record<string, unknown>): AsyncGenerator<StreamChunk> {
        const route = { provider: String(options.provider), model: String(options.model) }
        tried.push({ route: `${route.provider}/${route.model}`, options })
        const out = reply(route, options)
        if (out.reasoning) yield { type: 'reasoning-delta', index: 0, text: out.reasoning } as StreamChunk
        if (out.text) yield { type: 'text-delta', index: 1, text: out.text } as StreamChunk
        yield (out.error
          ? { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: out.error } } }
          : { type: 'finish', reason: { kind: 'stop' } }) as unknown as StreamChunk
      },
    },
  }
  const llm = new DirectLlm(ctx as never)
  llm.candidates = () => candidates
  llm.affordable = () => ({ ok: true })
  llm.classifyFailure = () => 'counted'
  llm.onRouteEvent = (type, payload) => { events.push({ type, payload }) }
  return { llm, tried, events }
}

describe('a direct call that comes back with nothing to read', () => {
  it('says the model only reasoned, rather than blaming the JSON', async () => {
    const { llm } = scripted(() => ({ reasoning: 'We need to respond to user: ...' }))
    const err = await llm.text('utility', 'sys', 'user').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DirectCallError)
    expect((err as DirectCallError).kind).toBe('empty')
    expect((err as DirectCallError).message).toMatch(/only reasoning/)
    // The budget is in the message because the budget is the fix.
    expect((err as DirectCallError).message).toMatch(/2048/)
  })

  it('stays on one candidate: another endpoint would think just as hard', async () => {
    const { llm, tried } = scripted(() => ({ reasoning: 'thinking' }))
    await llm.text('utility', 'sys', 'user').catch(() => undefined)
    expect(tried.map(t => t.route)).toEqual(['ait-internal/qwen3.8-27b'])
  })

  it('is raised for an empty answer that carried no reasoning either', async () => {
    const { llm } = scripted(() => ({}))
    const err = await llm.text('utility', 'sys', 'user').catch((e: unknown) => e)
    expect((err as DirectCallError).kind).toBe('empty')
    expect((err as DirectCallError).message).toMatch(/an empty answer/)
  })
})

describe('direct-call failover', () => {
  it('walks the tier candidates when the endpoint fails', async () => {
    const { llm, tried, events } = scripted(route => (route.provider === 'ait-internal' ? { error: 'Request timed out.' } : { text: 'done' }))
    const r = await llm.text('utility', 'sys', 'user')
    expect(r.text).toBe('done')
    expect(tried.map(t => t.route)).toEqual(['ait-internal/qwen3.8-27b', 'lmstudio/qwen3.8-27b@q4_k_s'])
    expect(events.find(e => e.type === 'failover')?.payload).toMatchObject({ to: { provider: 'lmstudio', model: 'qwen3.8-27b@q4_k_s' } })
  })

  it('stops at the tier boundary rather than borrowing another tier', async () => {
    const { llm, tried } = scripted(() => ({ error: 'Request timed out.' }))
    await llm.text('utility', 'sys', 'user').catch(() => undefined)
    expect(tried).toHaveLength(SMALL.length)
  })

  it('never fails over past a candidate the caller cannot afford', async () => {
    const { llm, tried, events } = scripted(() => ({ error: 'Request timed out.' }))
    llm.affordable = route => (route.provider === 'ait-internal' ? { ok: true } : { ok: false, reason: 'run has $0.00 left' })
    await llm.text('utility', 'sys', 'user').catch(() => undefined)
    expect(tried.map(t => t.route)).toEqual(['ait-internal/qwen3.8-27b'])
    expect(events.find(e => e.type === 'failover-declined')?.payload).toMatchObject({ reason: 'run has $0.00 left' })
  })

  it('takes no second candidate for a failure that says nothing about the endpoint', async () => {
    const { llm, tried } = scripted(() => ({ error: 'Request timed out.' }))
    llm.classifyFailure = () => 'ignored'
    await llm.text('utility', 'sys', 'user').catch(() => undefined)
    expect(tried.map(t => t.route)).toEqual(['ait-internal/qwen3.8-27b'])
  })

  it('declines every candidate and says which cap stopped it', async () => {
    const { llm } = scripted(() => ({ text: 'unreachable' }))
    llm.affordable = () => ({ ok: false, reason: 'global cap $5.00 would be exceeded' })
    await expect(llm.text('utility', 'sys', 'user')).rejects.toThrow(/global cap/)
  })
})

describe('a direct JSON call', () => {
  it('asks for no thinking where the model offers it, and floors the budget whatever the caller asked for', async () => {
    const { llm, tried } = scripted(() => ({ text: '{"what":"x","why":"y"}' }), SMALL, true)
    await llm.json('utility', 'sys', 'user', v => v, { maxTokens: 300 })
    expect(tried[0]?.options).toMatchObject({ reasoningEffort: 'off' })
    expect(tried[0]?.options.maxTokens).toBeGreaterThanOrEqual(4000)
  })

  it('sends no reasoning request at all to a model that does not offer one: asking would fail the call', async () => {
    const { llm, tried } = scripted(() => ({ text: '{"a":1}' }))
    await llm.json('utility', 'sys', 'user', v => v, { maxTokens: 300 })
    expect(tried[0]?.options.reasoningEffort, 'pi-ai throws UNSUPPORTED_REASONING_EFFORT rather than ignoring it').toBeUndefined()
    expect(tried[0]?.options.maxTokens, 'and the floor is what carries the call instead').toBe(4000)
  })

  it('leaves a larger budget the caller asked for alone', async () => {
    const { llm, tried } = scripted(() => ({ text: '{"a":1}' }))
    await llm.json('utility', 'sys', 'user', v => v, { maxTokens: 8000 })
    expect(tried[0]?.options.maxTokens).toBe(8000)
  })

  it('still retries once when the answer is not the JSON the caller wanted', async () => {
    let n = 0
    const { llm, tried } = scripted(() => (++n === 1 ? { text: 'sure thing!' } : { text: '{"ok":true}' }))
    const { value } = await llm.json<{ ok: boolean }>('utility', 'sys', 'user', v => v as { ok: boolean })
    expect(value).toEqual({ ok: true })
    expect(tried).toHaveLength(2)
  })

  it('does not retry a thinking model that produced nothing: the budget is the problem, not the prompt', async () => {
    const { llm, tried } = scripted(() => ({ reasoning: 'thinking' }))
    await expect(llm.json('utility', 'sys', 'user', v => v)).rejects.toThrow(/only reasoning/)
    expect(tried).toHaveLength(1)
  })
})

describe('tiers', () => {
  it('asks the core for the candidates of the tier it was given', async () => {
    const asked: DirectTier[] = []
    const { llm } = scripted(() => ({ text: 'ok' }))
    llm.candidates = tier => { asked.push(tier); return SMALL }
    await llm.text('primary', 'sys', 'user')
    await llm.text('utility', 'sys', 'user')
    expect(asked).toEqual(['primary', 'utility'])
  })
})
