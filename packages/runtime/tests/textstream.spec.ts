/** Live answer text: the deltas a console shows while a persona is still writing. */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { TextStreams } from '../src/textstream.ts'

function setup(): { streams: TextStreams; call: (sessionId: string | undefined, chunks: StreamChunk[]) => Promise<StreamChunk[]> } {
  const ctx = new Context()
  const streams = new TextStreams(ctx)
  streams.install()
  const call = async (sessionId: string | undefined, chunks: StreamChunk[]): Promise<StreamChunk[]> => {
    const options = { provider: 'test', model: 'fake', messages: [], ...(sessionId ? { sessionId } : {}) }
    const stream = ctx.waterfall('llm/stream' as never, options as never, () => (async function* () { yield* chunks })() as never) as unknown as AsyncIterable<StreamChunk>
    const seen: StreamChunk[] = []
    for await (const chunk of stream) seen.push(chunk)
    return seen
  }
  return { streams, call }
}

const said = (text: string): StreamChunk => ({ type: 'text-delta', index: 0, text } as StreamChunk)
const thought = (text: string): StreamChunk => ({ type: 'reasoning-delta', index: 0, text } as StreamChunk)

describe('live answer text', () => {
  it('hands each delta to whoever is watching that session', async () => {
    const { streams, call } = setup()
    const seen: string[] = []
    streams.bind('sess_a', d => seen.push(d))
    await call('sess_a', [said('Hel'), said('lo'), { type: 'finish', reason: { kind: 'stop' } } as StreamChunk])
    expect(seen).toEqual(['Hel', 'lo'])
  })

  it('passes every chunk through untouched, so watching costs the turn nothing', async () => {
    const { streams, call } = setup()
    streams.bind('sess_a', () => undefined)
    const chunks = [said('one'), thought('and this is thinking'), said('two'), { type: 'finish', reason: { kind: 'stop' } } as StreamChunk]
    expect(await call('sess_a', chunks)).toEqual(chunks)
  })

  it('does not forward reasoning: a model thinking has said nothing yet', async () => {
    const { streams, call } = setup()
    const seen: string[] = []
    streams.bind('sess_a', d => seen.push(d))
    await call('sess_a', [thought('the question is simple'), said('hello')])
    expect(seen).toEqual(['hello'])
  })

  it('hands nothing to a session nobody is watching, nor to a call with no session at all', async () => {
    const { streams, call } = setup()
    const seen: string[] = []
    streams.bind('sess_a', d => seen.push(d))
    await call('sess_b', [said('someone else')])
    await call(undefined, [said('a direct call')])
    expect(seen).toEqual([])
  })

  it('stops on release, and a watcher that throws does not break the answer', async () => {
    const { streams, call } = setup()
    const seen: string[] = []
    streams.bind('sess_a', d => { seen.push(d); throw new Error('the console went away') })
    const out = await call('sess_a', [said('one'), said('two')])
    expect(out).toHaveLength(2)
    expect(seen).toEqual(['one', 'two'])
    streams.release('sess_a')
    await call('sess_a', [said('three')])
    expect(seen).toEqual(['one', 'two'])
    expect(streams.watching).toBe(0)
  })
})
