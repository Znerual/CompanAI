/** The sampler the company chooses, and what a Trace says about it afterwards. */
import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CompanaiStore } from '@companai/store'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { Traces } from '../src/traces.ts'
import { Sampler, applySampler, pins } from '../src/sampler.ts'

type Any = Record<string, unknown>

function answer(): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'hello' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] as unknown as StreamChunk[]
}

/** A company whose calls pass the sampler waterfall and then trace capture, as they do in the real graph. */
function company(settings: Any) {
  const dir = mkdtempSync(join(tmpdir(), 'companai-sampler-'))
  const ctx = new Context()
  const store = new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') })
  const traces = new Traces(ctx, store)
  traces.install()
  new Sampler(ctx, () => settings as never).install()
  const call = async (options: Any): Promise<void> => {
    const stream = ctx.waterfall('llm/stream' as never, options as never, () => (async function* () { yield* answer() })() as never) as unknown as AsyncIterable<StreamChunk>
    for await (const _ of stream) { /* drain */ }
  }
  return { store, traces, call }
}

const request = { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 256 }

describe('the sampler the company chose', () => {
  it('answers an agent turn under the company’s settings, which the harness cannot carry itself', async () => {
    const { store, traces, call } = company({ temperature: 0.7 })
    const sent: Any = { ...request, sessionId: 'ses_1' }
    await traces.within({ run_id: 'run_1' }, () => call(sent))
    // The request that actually went out.
    expect(sent.temperature).toBe(0.7)
    // And the Trace says the company chose it, rather than leaving a reader to guess.
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.request.temperature).toBe(0.7)
    expect(trace.request.sampler_pinned).toBe(true)
    store.close()
  })

  it('never overrules a caller that chose for itself', async () => {
    const { store, traces, call } = company({ temperature: 0.7 })
    // JSON extraction asks for 0 because it needs the same answer shape every time.
    const sent: Any = { ...request, temperature: 0 }
    await traces.within({}, () => call(sent))
    expect(sent.temperature).toBe(0)
    expect(store.traces!.get(store.traces!.list()[0]!.id)!.request.temperature).toBe(0)
    store.close()
  })

  it('installs nothing when the company has pinned nothing, and says so on the Trace', async () => {
    const { store, traces, call } = company({})
    const sent: Any = { ...request }
    await traces.within({}, () => call(sent))
    expect(sent.temperature).toBeUndefined()
    expect(store.traces!.get(store.traces!.list()[0]!.id)!.request.sampler_pinned).toBe(false)
    store.close()
  })

  it('writes the settings the harness cannot forward yet, so they start working the day it can', async () => {
    const { store, traces, call } = company({ temperature: 0.7, top_p: 0.95, top_k: 40, seed: 11 })
    const sent: Any = { ...request }
    await traces.within({}, () => call(sent))
    expect(sent).toMatchObject({ temperature: 0.7, topP: 0.95, topK: 40, seed: 11 })
    const trace = store.traces!.get(store.traces!.list()[0]!.id)!
    expect(trace.request).toMatchObject({ temperature: 0.7, top_p: 0.95, top_k: 40, seed: 11, sampler_pinned: true })
    store.close()
  })
})

describe('applySampler', () => {
  it('fills only what the caller left open', () => {
    const options = { temperature: 0.2 } as Any
    applySampler(options as never, { temperature: 0.7, top_p: 0.9 })
    expect(options).toEqual({ temperature: 0.2, topP: 0.9 })
  })

  it('knows the difference between pinning nothing and pinning zero', () => {
    expect(pins({})).toBe(false)
    // A company that deliberately runs at temperature 0 has pinned its sampler.
    expect(pins({ temperature: 0 })).toBe(true)
  })
})

describe('an options object that cannot take a pin', () => {
  /**
   * Seen in production on the autonomy path: the options object reaching the waterfall was not extensible, the
   * assignment threw `Cannot add property temperature, object is not extensible`, and the error came back as a
   * failed turn — so a project with a Goal could not take its first step. Pinning a sampler is a preference; losing
   * the turn is not an acceptable price for it.
   */
  it('does not throw, and says it could not pin', () => {
    const frozen = Object.freeze({ provider: 'ait-internal', model: 'qwen3.8-27b' }) as never
    expect(() => applySampler(frozen, { temperature: 0.7 })).not.toThrow()
    expect(applySampler(frozen, { temperature: 0.7 })).toBe(false)
    expect((frozen as { temperature?: number }).temperature).toBeUndefined()
  })

  it('still pins an ordinary object, and says so', () => {
    const options = { provider: 'ait-internal', model: 'qwen3.8-27b' } as never
    expect(applySampler(options, { temperature: 0.7 })).toBe(true)
    expect((options as { temperature?: number }).temperature).toBe(0.7)
  })

  it('leaves a caller\'s own choice alone', () => {
    const options = { provider: 'ait-internal', model: 'qwen3.8-27b', temperature: 0 } as never
    expect(applySampler(options, { temperature: 0.7 })).toBe(true)
    expect((options as { temperature?: number }).temperature).toBe(0)
  })
})
