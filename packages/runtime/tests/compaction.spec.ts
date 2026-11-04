import { describe, expect, it } from 'vitest'
import { deriveEventMessage, foldSurface, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import {
  CALIBRATION_BASIS, CharsPerToken, COMPACTION_DEFAULTS, DEFAULT_CHARS_PER_TOKEN, compact, isStub, planElisions, pressure,
  refFor, resultBody, sliceBody, stubText, surfaceResults, bodyForRef, TurnCompaction, PIN_TOOL, RECALL_TOOL,
  type RouteCalibration, type SessionLike, type SurfaceResult,
} from '../src/compaction.ts'

const settings = { ...COMPACTION_DEFAULTS, protectRecent: 1, minBodyChars: 100, summarizeMinChars: 500 }

function body(n: number, seed = 'x'): string { return seed.repeat(n) }

function result(seq: number, tool: string, text: string): SurfaceResult {
  return { seq, callId: `call-${seq}`, tool, body: text }
}

describe('refs and stubs', () => {
  it('derives a ref from the body, not from its position', () => {
    expect(refFor('hello')).toBe(refFor('hello'))
    expect(refFor('hello')).not.toBe(refFor('hellp'))
    expect(refFor('hello')).toHaveLength(8)
  })

  it('writes a stub the same way every time, and recognizes its own', () => {
    const first = stubText({ ref: 'abc12345', tool: 'artefact_read', chars: 8000 })
    expect(stubText({ ref: 'abc12345', tool: 'artefact_read', chars: 8000 })).toBe(first)
    expect(isStub(first)).toBe(true)
    expect(first).toContain('artefact_read')
    expect(first).toContain('abc12345')
    expect(isStub('the report says')).toBe(false)
  })

  it('carries a summary when there is one', () => {
    expect(stubText({ ref: 'a', tool: 't', chars: 9, summary: '  three findings  ' })).toContain('three findings')
  })
})

describe('chars per token', () => {
  it('starts at the seed and learns from what a provider reported', () => {
    const calibration = new CharsPerToken()
    expect(calibration.get('lmstudio/qwen')).toBe(DEFAULT_CHARS_PER_TOKEN)
    calibration.observe('lmstudio/qwen', 9_000, 3_000)
    expect(calibration.get('lmstudio/qwen')).toBe(3)
  })

  it('keeps the lowest ratio it has seen, because over-estimating the prompt is the safe error', () => {
    const calibration = new CharsPerToken()
    calibration.observe('a/b', 9_000, 3_000)
    calibration.observe('a/b', 10_000, 2_000)
    expect(calibration.get('a/b')).toBe(3)
    calibration.observe('a/b', 4_000, 2_000)
    expect(calibration.get('a/b')).toBe(2)
  })

  it('ignores a count that cannot be a tokenizer result', () => {
    const calibration = new CharsPerToken()
    calibration.observe('a/b', 100, 0)
    calibration.observe('a/b', 100, 400)
    expect(calibration.get('a/b')).toBe(DEFAULT_CHARS_PER_TOKEN)
  })

  it('persists what it learned and reads it back', () => {
    const disk: Record<string, number> = {}
    const first = new CharsPerToken(() => disk, all => Object.assign(disk, all))
    first.observe('a/b', 6_000, 2_000)
    expect(new CharsPerToken(() => disk).get('a/b')).toBe(3)
  })
})

describe('pressure', () => {
  const base = { contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, settings }

  it('is not over while the request fits the fraction', () => {
    expect(pressure({ ...base, chars: 4 * 8_000 * 0.5 }).over).toBe(false)
  })

  it('is over at the fraction, and asks for enough to reach the target', () => {
    const state = pressure({ ...base, chars: 4 * 8_000 * 0.8 })
    expect(state.over).toBe(true)
    // room 8000 tokens, target 0.5 → 4000 tokens → 16000 chars; held 25600 chars
    expect(state.need).toBe(25_600 - 16_000)
  })

  it('does nothing when the Endpoint reports no window', () => {
    expect(pressure({ ...base, contextWindow: undefined, chars: 10_000_000 }).over).toBe(false)
  })
})

describe('planning a pass', () => {
  it('takes the oldest results first and stops once it has freed enough', () => {
    const results = [result(1, 'search', body(5_000)), result(2, 'read', body(5_000, 'y')), result(3, 'read', body(5_000, 'z')), result(4, 'read', body(5_000, 'w'))]
    const plan = planElisions(results, 6_000, settings)
    expect(plan.map(e => e.seq)).toEqual([1, 2])
  })

  it('never takes the most recent results', () => {
    const results = [result(1, 'read', body(5_000)), result(2, 'read', body(5_000, 'y'))]
    const plan = planElisions(results, 1_000_000, { ...settings, protectRecent: 2 })
    expect(plan).toEqual([])
  })

  it('leaves small bodies, stubs, pinned refs and the reporting tools alone', () => {
    const pinnedBody = body(5_000, 'p')
    const results = [
      result(1, 'read', body(50)),
      result(2, 'read', stubText({ ref: 'aaaa1111', tool: 'read', chars: 9_000 })),
      result(3, 'read', pinnedBody),
      result(4, 'companai_submit', body(5_000, 's')),
      result(5, 'read', body(5_000, 'k')),
      result(6, 'read', body(10)),
    ]
    const plan = planElisions(results, 1_000_000, settings, new Set([refFor(pinnedBody)]))
    expect(plan.map(e => e.seq)).toEqual([5])
  })

  it('reports the ref and size of what it plans to take', () => {
    const text = body(5_000)
    const [first] = planElisions([result(1, 'read', text), result(2, 'read', body(200, 'y'))], 1_000, settings)
    expect(first).toMatchObject({ seq: 1, tool: 'read', chars: 5_000, ref: refFor(text) })
  })
})

describe('reading a body back', () => {
  it('returns a slice from the start by default', () => {
    const slice = sliceBody(body(10_000), {}, 1_000)
    expect(slice.text).toHaveLength(1_000)
    expect(slice.from).toBe(0)
    expect(slice.truncated).toBe(true)
  })

  it('starts a little before a match so the match keeps its context', () => {
    const text = `${body(3_000)}NEEDLE${body(3_000)}`
    const slice = sliceBody(text, { find: 'NEEDLE' }, 5_000)
    expect(slice.from).toBe(3_000 - 200)
    expect(slice.text).toContain('NEEDLE')
  })

  it('does not spend a short slice on the lead-in and miss the match', () => {
    const text = `${body(3_000)}NEEDLE${body(3_000)}`
    expect(sliceBody(text, { find: 'NEEDLE' }, 100).text).toContain('NEEDLE')
  })

  it('says when it handed the whole rest back', () => {
    expect(sliceBody('short', {}, 1_000).truncated).toBe(false)
  })
})

// -- the session side --------------------------------------------------------------------------------

interface FakeEvent { type: string; seq: number; data: Record<string, unknown> }

/** A session stub with exactly the surface behaviour a pass depends on: replace shadows one node. */
class FakeSession {
  readonly log: FakeEvent[] = []
  nodes: number[] = []
  appended: { start: number; end: number; text: string }[] = []

  toolCall(name: string, callId: string): void {
    this.log.push({ type: 'tool/call', seq: this.log.length, data: { name, callId } })
  }

  toolResult(callId: string, text: string): number {
    const seq = this.log.length
    this.log.push({ type: 'tool/result', seq, data: { turn: 1, step: 1, message: { content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }] }], source: { kind: 'tool', callId } } } })
    this.nodes.push(seq)
    return seq
  }

  /** A user message, as the harness appends a turn's opening one. */
  user(text: string): number {
    const seq = this.log.length
    this.log.push({ type: 'user/message', seq, data: { message: { role: 'user', content: [{ type: 'text', text }] } } })
    this.nodes.push(seq)
    return seq
  }

  /** An answer with reasoning, as the harness logs it. */
  assistant(reasoning: string, text = 'ok'): number {
    const seq = this.log.length
    this.log.push({ type: 'assistant/message', seq, data: { turn: 1, step: 1, message: { id: `m${seq}`, role: 'assistant', content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text }], source: { kind: 'model' } } } })
    this.nodes.push(seq)
    return seq
  }

  get surface(): { readonly nodes: readonly number[] } { return { nodes: this.nodes } }
  eventAt(seq: number): FakeEvent | undefined { return this.log[seq] }
  snapshotEvents(): readonly FakeEvent[] { return this.log }
  deriveMessages(): unknown[] {
    return this.nodes.map(seq => (this.log[seq] as FakeEvent).data['message'])
  }

  append(type: string, data: Record<string, unknown>, opts: { surfaceOp: { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs: number[] }): void {
    const seq = this.log.length
    this.log.push({ type, seq, data })
    const index = this.nodes.indexOf(opts.surfaceOp.startSeq)
    if (index === -1) throw new Error(`surface replace: start seq ${opts.surfaceOp.startSeq} not found in surface`)
    this.nodes.splice(index, 1, seq)
    const message = data['message'] as { content: ({ content?: { text: string }[]; type?: string; text?: string })[] }
    const first = message.content[0]!
    this.appended.push({ start: opts.surfaceOp.startSeq, end: opts.surfaceOp.endSeq, text: first.content ? first.content[0]!.text : (first.text ?? '') })
  }
}

function session(results: { tool: string; text: string }[]): FakeSession {
  const fake = new FakeSession()
  results.forEach((r, i) => { fake.toolCall(r.tool, `call-${i}`); fake.toolResult(`call-${i}`, r.text) })
  return fake
}

const asSession = (fake: FakeSession): SessionLike => fake as unknown as SessionLike

describe('a pass over a session', () => {
  // Room for 8,000 tokens: a pass runs once the history is worth 5,600 of them (22,400 characters at four to one).
  const big = { contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, settings, pinned: new Set<string>() }

  it('does nothing while the history fits', async () => {
    const fake = session([{ tool: 'read', text: body(1_000) }])
    expect(await compact({ session: asSession(fake), ...big })).toBeUndefined()
    expect(fake.appended).toEqual([])
  })

  it('replaces the oldest results with stubs and leaves the surface the same length', async () => {
    const fake = session([
      { tool: 'read', text: body(120_000) },
      { tool: 'search', text: body(5_000, 'y') },
      { tool: 'read', text: body(1_000, 'z') },
    ])
    const before = fake.nodes.length
    const pass = await compact({ session: asSession(fake), ...big })
    expect(pass?.elided).toBe(1)
    expect(pass?.chars_freed).toBeGreaterThan(100_000)
    expect(fake.nodes).toHaveLength(before)
    expect(fake.appended[0]?.start).toBe(1)
    expect(isStub(fake.appended[0]!.text)).toBe(true)
  })

  it('leaves nothing behind for a second pass to take twice', async () => {
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(120_000, 'y') }, { tool: 'read', text: body(10, 'z') }])
    const first = await compact({ session: asSession(fake), ...big })
    expect(first?.elided).toBe(2)
    expect(await compact({ session: asSession(fake), ...big })).toBeUndefined()
  })

  it('says it is exhausted when everything left is protected', async () => {
    const fake = session([{ tool: 'read', text: body(500) }, { tool: 'read', text: body(120_000, 'y') }])
    const pass = await compact({ session: asSession(fake), ...big, settings: { ...big.settings, protectRecentMaxChars: 1_000_000 } })
    expect(pass?.chars_freed).toBeLessThan(settings.minFreedChars)
    expect(pass?.exhausted).toBe(true)
  })

  it('does not protect a recent result that is itself most of the window', async () => {
    // Two 49 000-character grep dumps sat in the protected three on the box; every pass found nothing to take
    // and the turn was wrapped up at a quarter of its window.
    const fake = session([{ tool: 'read', text: body(500) }, { tool: 'read', text: body(120_000, 'y') }])
    const pass = await compact({ session: asSession(fake), ...big })
    expect(pass?.chars_freed).toBeGreaterThan(100_000)
    expect(pass?.exhausted).toBe(false)
  })

  it('blanks the reasoning of older answers once the tool results are gone, and keeps the last two', async () => {
    const fake = new FakeSession()
    for (let i = 0; i < 5; i++) fake.assistant(body(20_000, String(i)), `answer ${i}`)
    // Nothing to elide among tool results (there are none), 100 000 characters of reasoning: over, and the only
    // thing a pass can take is the thinking behind answers that are not the two most recent.
    const pass = await compact({ session: asSession(fake), ...big })
    expect(pass?.reasoning_elided).toBe(3)
    expect(pass?.exhausted).toBe(false)
    const messages = fake.deriveMessages() as { content: { type: string; text: string }[] }[]
    expect(messages.slice(0, 3).every(m => m.content[0]!.text === '')).toBe(true)
    expect(messages.slice(3).every(m => m.content[0]!.text.length === 20_000)).toBe(true)
    expect(messages.every(m => m.content.length === 2)).toBe(true)
  })

  it('prices a request from the provider\'s last count when it has one', () => {
    const base = { contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, settings }
    // 30 000 characters at the ratio would be 7 500 tokens and over; the provider said the last request of 29 000
    // characters was 3 000 tokens, so this one is about 3 250 and under.
    expect(pressure({ ...base, chars: 30_000 }).over).toBe(true)
    expect(pressure({ ...base, chars: 30_000, anchor: { chars: 29_000, tokens: 3_000 } }).over).toBe(false)
  })

  it('asks for a summary only for a body worth one, and survives a summarizer that fails', async () => {
    const asked: number[] = []
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(10, 'z') }])
    const pass = await compact({ session: asSession(fake), ...big, summarize: async b => { asked.push(b.length); throw new Error('tier is down') } })
    expect(asked).toEqual([120_000])
    expect(pass?.elided).toBe(1)
    expect(pass?.summarized).toBe(0)
    expect(fake.appended[0]?.text).toContain('120000 chars')
  })

  it('puts the summary it got into the stub', async () => {
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(10, 'z') }])
    const pass = await compact({ session: asSession(fake), ...big, summarize: async () => 'the budget table for 2026' })
    expect(pass?.summarized).toBe(1)
    expect(fake.appended[0]?.text).toContain('the budget table for 2026')
  })

  it('leaves a pinned body where it is', async () => {
    const pinnedText = body(120_000)
    const fake = session([{ tool: 'read', text: pinnedText }, { tool: 'read', text: body(10, 'z') }])
    const pass = await compact({ session: asSession(fake), ...big, pinned: new Set([refFor(pinnedText)]) })
    expect(pass?.elided).toBe(0)
    expect(fake.appended).toEqual([])
  })

  it('reads an elided body back out of the log after the surface stopped showing it', async () => {
    const text = body(120_000)
    const fake = session([{ tool: 'artefact_read', text }, { tool: 'read', text: body(10, 'z') }])
    await compact({ session: asSession(fake), ...big })
    expect(fake.deriveMessages().length).toBe(2)
    const found = bodyForRef(asSession(fake), refFor(text))
    expect(found?.tool).toBe('artefact_read')
    expect(found?.body).toBe(text)
  })

  it('does not compact when it is switched off', async () => {
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(10) }])
    expect(await compact({ session: asSession(fake), ...big, settings: { ...settings, enabled: false } })).toBeUndefined()
  })
})

describe('reading the surface', () => {
  it('names each result by the tool call it answers', () => {
    const fake = session([{ tool: 'websearch', text: 'hits' }, { tool: 'read', text: 'file' }])
    expect(surfaceResults(asSession(fake)).map(r => [r.tool, r.body])).toEqual([['websearch', 'hits'], ['read', 'file']])
  })

  it('joins a result written in several blocks', () => {
    expect(resultBody({ content: [{ type: 'tool-result', toolCallId: 'c', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] } as never)).toBe('ab')
  })
})

describe('the tools a compacted turn gains', () => {
  const settingsForTurn = { ...settings, maxRecallCalls: 1, recallSliceChars: 100 }

  function turn(fake: FakeSession, overrides: Partial<{ contextWindow: number; overheadTokens: number }> = {}) {
    const registered: { name: string; execute: (args: Record<string, unknown>) => Promise<string> }[] = []
    const scope = { tools: { register: (tool: unknown) => { registered.push(tool as never); return () => {} } } }
    const wrapped: string[] = []
    const passes: { elided: number }[] = []
    const applied: { elided: number }[] = []
    const observed: [number, number][] = []
    const prompts: [number, number][] = []
    const compaction = new TurnCompaction({
      spec: () => ({
        settings: { ...settingsForTurn, ...(overrides.protectRecentMaxChars !== undefined ? { protectRecentMaxChars: overrides.protectRecentMaxChars } : {}) }, charsPerToken: () => 4, overheadTokens: () => overrides.overheadTokens ?? 0,
        onPass: pass => passes.push(pass),
        onApplied: totals => applied.push(totals),
        observe: (chars, tokens) => observed.push([chars, tokens]),
        observePrompt: (chars, tokens) => prompts.push([chars, tokens]),
      }),
      session: () => asSession(fake),
      answerCeiling: () => 2_000,
      contextWindow: () => overrides.contextWindow ?? 10_000,
      scope: () => scope as never,
      onExhausted: () => wrapped.push('exhausted'),
      onError: error => wrapped.push(`error: ${String(error)}`),
    })
    compaction.registerPin(scope as never)
    const tool = (name: string) => registered.find(t => t.name === name)
    return { compaction, tool, registered, wrapped, passes, applied, observed, prompts }
  }

  it('offers the pin tool from the first request and the recall tool only once something was elided', async () => {
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    expect(state.tool(PIN_TOOL)).toBeDefined()
    expect(state.tool(RECALL_TOOL)).toBeUndefined()
    await state.compaction.run()
    expect(state.tool(RECALL_TOOL)).toBeDefined()
  })

  it('reads a slice back, and refuses once the turn has had its share', async () => {
    const text = `${body(1_000)}NEEDLE${body(120_000, 'y')}`
    const fake = session([{ tool: 'artefact_read', text }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    await state.compaction.run()
    const recall = state.tool(RECALL_TOOL)!
    const answer = await recall.execute({ ref: refFor(text), find: 'NEEDLE' })
    expect(answer).toContain('NEEDLE')
    expect(answer).toContain('artefact_read')
    expect(await recall.execute({ ref: refFor(text) })).toContain('which is the most one turn may')
  })

  it('gives the recall budget back at the start of the next turn', async () => {
    const text = body(120_000)
    const fake = session([{ tool: 'read', text }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    await state.compaction.run()
    const recall = state.tool(RECALL_TOOL)!
    await recall.execute({ ref: refFor(text) })
    state.compaction.resetTurn()
    expect(await recall.execute({ ref: refFor(text) })).not.toContain('which is the most one turn may')
  })

  it('says so rather than guessing when the ref is not one of ours', async () => {
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    await state.compaction.run()
    expect(await state.tool(RECALL_TOOL)!.execute({ ref: 'deadbeef' })).toContain('no elided result has ref')
    expect(await state.tool(PIN_TOOL)!.execute({ ref: 'nonsense' })).toContain('is not a ref')
  })

  it('keeps a pinned result through the next pass', async () => {
    const text = body(120_000)
    const fake = session([{ tool: 'read', text }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    await state.tool(PIN_TOOL)!.execute({ ref: refFor(text) })
    await state.compaction.run()
    expect(fake.appended).toEqual([])
  })

  it('asks for the wrap-up when a pass has nothing left to take', async () => {
    const fake = session([{ tool: 'read', text: body(500) }, { tool: 'read', text: body(120_000, 'y') }])
    const state = turn(fake, { protectRecentMaxChars: 1_000_000 })
    await state.compaction.run()
    expect(state.wrapped).toEqual(['exhausted'])
  })

  it('tells the turn its history is compacted only once a request carries the stubs', async () => {
    const fake = session([{ tool: 'read', text: body(120_000) }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    await state.compaction.run()
    // The request this pass ran for was built from the full history: saying `compacted` of it would be a lie.
    expect(state.passes.map(p => p.elided)).toEqual([1])
    expect(state.applied).toEqual([])
    await state.compaction.run()
    expect(state.applied.map(a => a.elided)).toEqual([1])
  })

  it('gives the pins back at the start of the next turn', async () => {
    const text = body(120_000)
    const fake = session([{ tool: 'read', text }, { tool: 'read', text: body(10, 'z') }])
    const state = turn(fake)
    await state.tool(PIN_TOOL)!.execute({ ref: refFor(text) })
    state.compaction.resetTurn()
    await state.compaction.run()
    expect(fake.appended).toHaveLength(1)
  })

  it('calibrates on the step between two requests, so the system prompt it cannot see cancels out', async () => {
    const fake = session([{ tool: 'read', text: body(40_000) }])
    const state = turn(fake, { contextWindow: 1_000_000 })
    await state.compaction.run()
    state.compaction.observeUsage(20_000)
    expect(state.observed).toEqual([])
    fake.toolCall('read', 'call-late'); fake.toolResult('call-late', body(8_000, 'y'))
    await state.compaction.run()
    state.compaction.observeUsage(22_000)
    // 8,000-odd characters of new history against the 2,000 tokens they cost — not 48,000 against 22,000, which
    // would count the system prompt's tokens against characters nothing here measured.
    expect(state.observed).toHaveLength(1)
    expect(state.observed[0]![1]).toBe(2_000)
    expect(state.observed[0]![0]).toBeGreaterThan(7_000)
    expect(state.observed[0]![0]).toBeLessThan(9_000)
  })

  it('counts the opening message the harness appends after the pass as history, not as fixed overhead', async () => {
    // The harness runs the pass, then appends the turn's brief, then builds the request. Measured when the pass ran,
    // the 60,000-character brief was missing from the history and its tokens were booked as overhead.
    const fake = new FakeSession()
    const state = turn(fake, { contextWindow: 1_000_000 })
    await state.compaction.run()
    fake.user(body(60_000))
    fake.assistant('thinking', 'answer')
    state.compaction.observeUsage(17_000)
    expect(state.prompts).toHaveLength(1)
    expect(state.prompts[0]![0]).toBeGreaterThan(60_000)
    // And the answer that reported the count is not part of the request it was counted for.
    expect(state.prompts[0]![0]).toBeLessThan(60_200)
  })

  it('tells the calibration what a whole request cost, not only what grew', async () => {
    const fake = session([{ tool: 'read', text: body(40_000) }])
    const state = turn(fake, { contextWindow: 1_000_000 })
    await state.compaction.run()
    state.compaction.observeUsage(12_000)
    // The delta needs two requests; the whole-request measurement is available from the first.
    expect(state.observed).toEqual([])
    expect(state.prompts).toHaveLength(1)
    expect(state.prompts[0]![1]).toBe(12_000)
  })

  it('never lets a broken session fail the turn', async () => {
    const broken = { ...new FakeSession(), deriveMessages: () => { throw new Error('session is gone') } }
    const state = turn(broken as unknown as FakeSession)
    await state.compaction.run()
    expect(state.wrapped[0]).toContain('session is gone')
  })
})

describe('what the real session accepts', () => {
  /**
   * The harness compares everything but the result block's own content and refuses a replacement that changed any
   * of it. `FakeSession` above cannot know that, so this backs the same pass with the harness's own fold.
   */
  class RealSession {
    readonly log: SessionEvent[] = []
    nodes: number[] = []

    private push(event: Record<string, unknown>): SessionEvent {
      const next = { ...event, seq: this.log.length, time: Date.now() } as unknown as SessionEvent
      const { nodes } = foldSurface([...this.log, next])
      this.log.push(next)
      this.nodes = [...nodes] as number[]
      return next
    }

    call(name: string, callId: string): void {
      // No `sourceEventSeqs` on an assistant message: it embeds the source stream it was folded from, and the
      // session refuses an event that names one as well.
      this.push({ type: 'assistant/message', data: { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'tool-call', id: callId, name, arguments: '{}' }], source: { provider: 'lmstudio', model: 'qwen' } }) }, surfaceOp: 'append' })
      this.push({ type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: '{}' } })
    }

    result(callId: string, text: string, extra: Record<string, unknown> = {}, isError = false): void {
      this.push({
        type: 'tool/result',
        data: { turn: 1, step: 1, message: createToolResultMessage({ callId: callId as never, content: [{ type: 'text', text }], isError }), ...extra },
        surfaceOp: 'append', sourceEventSeqs: [this.log.length - 1],
      })
    }

    /** A user message, as the harness appends a turn's opening one. */
  user(text: string): number {
    const seq = this.log.length
    this.log.push({ type: 'user/message', seq, data: { message: { role: 'user', content: [{ type: 'text', text }] } } })
    this.nodes.push(seq)
    return seq
  }

  /** An answer with reasoning, as the harness logs it. */
  assistant(reasoning: string, text = 'ok'): number {
    const seq = this.log.length
    this.log.push({ type: 'assistant/message', seq, data: { turn: 1, step: 1, message: { id: `m${seq}`, role: 'assistant', content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text }], source: { kind: 'model' } } } })
    this.nodes.push(seq)
    return seq
  }

  get surface(): { readonly nodes: readonly number[] } { return { nodes: this.nodes } }
    eventAt(seq: number): SessionEvent | undefined { return this.log[seq] }
    snapshotEvents(): readonly SessionEvent[] { return this.log }
    deriveMessages(): unknown[] { return this.nodes.map(seq => deriveEventMessage(this.log[seq] as SessionEvent)).filter(Boolean) }
    append(type: string, data: Record<string, unknown>, opts: Record<string, unknown>): void {
      this.push({ type, data, ...opts })
    }
  }

  const input = { contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, settings, pinned: new Set<string>() }

  it('elides an ordinary result the way the session requires', async () => {
    const real = new RealSession()
    real.call('artefact_read', 'call-a'); real.result('call-a', body(120_000))
    real.call('read', 'call-b'); real.result('call-b', body(10, 'z'))
    const refused: unknown[] = []
    const pass = await compact({ session: real as unknown as SessionLike, ...input, onRefused: (_e, error) => refused.push(error) })
    expect(refused).toEqual([])
    expect(pass?.elided).toBe(1)
    const derived = real.deriveMessages().map(m => resultBody(m as never))
    expect(derived.some(isStub)).toBe(true)
    expect(derived.some(text => text.length > 100_000)).toBe(false)
  })

  it('elides a failed result that carries error and meta beside its message', async () => {
    const real = new RealSession()
    real.call('websearch', 'call-a')
    real.result('call-a', body(120_000), { error: { name: 'ToolError', code: 'TIMEOUT' }, meta: { shown: 'a card' } }, true)
    real.call('read', 'call-b'); real.result('call-b', body(10, 'z'))
    const refused: unknown[] = []
    const pass = await compact({ session: real as unknown as SessionLike, ...input, onRefused: (_e, error) => refused.push(error) })
    expect(refused).toEqual([])
    expect(pass?.elided).toBe(1)
  })
})

describe('a pass that met what it needed', () => {
  const window = { contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, pinned: new Set<string>() }

  it('is not exhausted just because the target was small', async () => {
    // Trigger at 22,400 characters, target 16,000: a pass has only ~7,000 to free, less than the 2,000-char floor
    // would care about — but it reached its target, so the turn carries on rather than wrapping up.
    const fake = session([{ tool: 'read', text: body(12_000) }, { tool: 'read', text: body(12_000, 'y') }])
    const pass = await compact({ session: asSession(fake), ...window, settings: { ...settings, minFreedChars: 100_000 } })
    expect(pass?.elided).toBe(1)
    expect(pass?.exhausted).toBe(false)
  })

  it('asks for no more summaries than it is allowed, whatever it elides', async () => {
    const asked: number[] = []
    const fake = session(Array.from({ length: 6 }, (_, i) => ({ tool: 'read', text: body(20_000, String.fromCharCode(97 + i)) })))
    const pass = await compact({
      session: asSession(fake), ...window,
      settings: { ...settings, maxSummaries: 2, summarizeMinChars: 1_000 },
      summarize: async b => { asked.push(b.length); return 'a summary' },
    })
    expect(asked).toHaveLength(2)
    expect(pass!.elided).toBeGreaterThan(2)
    expect(pass?.summarized).toBe(2)
  })
})

describe('the fixed cost of a request', () => {
  it('learns what a request costs beyond its history, and keeps the largest', () => {
    const calibration = new CharsPerToken()
    calibration.observe('a/b', 8_000, 2_000)
    expect(calibration.get('a/b')).toBe(4)
    // 12,000 characters of history is 3,000 tokens at four to one; the answer said 4,200, so 1,200 is the rest.
    calibration.observePrompt('a/b', 12_000, 4_200)
    expect(calibration.overhead('a/b')).toBe(1_200)
    calibration.observePrompt('a/b', 12_000, 3_500)
    expect(calibration.overhead('a/b')).toBe(1_200)
    calibration.observePrompt('a/b', 12_000, 5_000)
    expect(calibration.overhead('a/b')).toBe(2_000)
  })

  it('drops what an earlier way of measuring stored, so the route learns again', () => {
    // The box's remote route as it was stored: a ratio from before the floor, and the brief counted as overhead.
    const disk = {
      'a/b': 3,
      'ait-internal/qwen': { ratio: 1.1668663870581186, overhead: 100_623 },
    } as Record<string, number | RouteCalibration>
    const calibration = new CharsPerToken(() => disk)
    for (const key of ['a/b', 'ait-internal/qwen']) {
      expect(calibration.get(key)).toBe(DEFAULT_CHARS_PER_TOKEN)
      expect(calibration.overhead(key)).toBe(0)
    }
  })

  it('reads back a row of the current basis, held at the floor', () => {
    const disk = { 'a/b': { ratio: 1.5, overhead: 3_000, basis: CALIBRATION_BASIS } } as Record<string, RouteCalibration>
    const calibration = new CharsPerToken(() => disk)
    expect(calibration.get('a/b')).toBe(2)
    expect(calibration.overhead('a/b')).toBe(3_000)
  })

  it('counts the overhead against the window, so a pass still runs before the wrap-up on a small model', () => {
    // A 32k local model with an 8k ceiling: room is 24,000 tokens, the wrap-up watchdog closes the tools at 80% of
    // it, and the system prompt and tool schemas are 2,500 tokens before any history.
    const small = { contextWindow: 32_000, answerCeiling: 8_000, charsPerToken: 4, settings }
    const realPromptAtWrapUp = 24_000 * 0.8
    const historyChars = (24_000 * 0.7 - 2_500) * 4
    const state = pressure({ ...small, overheadTokens: 2_500, chars: historyChars })
    expect(state.over).toBe(true)
    expect(state.estimateTokens).toBeLessThan(realPromptAtWrapUp)
    // Counting only the history is what would let the watchdog get there first.
    expect(pressure({ ...small, chars: historyChars }).over).toBe(false)
  })

  it('asks a pass to free only what history can free', () => {
    const state = pressure({ contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, overheadTokens: 1_000, settings, chars: 40_000 })
    // room 8,000, target 4,000 tokens, of which 1,000 is overhead nothing can elide: 3,000 tokens of history left.
    expect(state.need).toBe(40_000 - 12_000)
  })
})

describe('the fractions are held apart wherever they are read', () => {
  it('never asks for nothing when the target is written at or above the trigger', () => {
    const broken = { ...settings, contextFraction: 0.7, targetFraction: 0.9 }
    const state = pressure({ contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4, settings: broken, chars: 40_000 })
    expect(state.over).toBe(true)
    expect(state.need).toBeGreaterThan(0)
  })
})

describe('a pass the session partly refuses', () => {
  it('counts and summarizes only what it actually wrote', async () => {
    const fake = session([
      { tool: 'read', text: body(30_000) },
      { tool: 'read', text: body(30_000, 'y') },
      { tool: 'read', text: body(10, 'z') },
    ])
    const refused: string[] = []
    const first = fake.nodes[0]!
    const append = fake.append.bind(fake)
    fake.append = (type, data, opts) => {
      if (opts.surfaceOp.startSeq === first) throw new Error('tool/result surface replacement may change only content')
      append(type, data, opts)
    }
    const pass = await compact({
      session: asSession(fake), contextWindow: 10_000, answerCeiling: 2_000, charsPerToken: 4,
      settings: { ...settings, summarizeMinChars: 1_000 }, pinned: new Set<string>(),
      summarize: async () => 'a summary',
      onRefused: (elision, error) => refused.push(`${elision.ref}: ${String(error)}`),
    })
    expect(refused).toHaveLength(1)
    expect(pass?.elided).toBe(1)
    expect(pass?.refs).toHaveLength(1)
    // What the audit row and the Trace report must not exceed what stands in the history.
    expect(pass!.summarized).toBeLessThanOrEqual(pass!.elided)
  })
})
