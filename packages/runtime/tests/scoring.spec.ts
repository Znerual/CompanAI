/**
 * Scoring reconstruction. These are the numbers that look perfectly reasonable when they are wrong, so the
 * rebuild is tested rather than trusted.
 */
import { describe, expect, it } from 'vitest'
// The scoring pass runs against a database with plain node and no build step, so its pure half is a .mjs module.
import { answerText, answerToolCalls, locateAnswer, scoringRequest, toOpenAiMessages, toOpenAiTools, toScore, unscorable } from '../../../scripts/lib/scoring.mjs'

type Any = Record<string, unknown>

const trace = (over: Any = {}): Any => ({
  id: 'trc_1', at: 1, finish: 'stop',
  request: { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages_hash: 'h' },
  parts: [{ type: 'reasoning', text: 'weighing it' }, { type: 'text', text: 'the answer' }],
  ...over,
})

/** One decoded token per array entry, which is what `prompt_logprobs` comes back as. */
const promptLogprobs = (tokens: string[]): Any[] => [null, ...tokens.map((t, i) => ({ [String(100 + i)]: { logprob: -0.5, decoded_token: t } }))]

describe('the answer as the model wrote it', () => {
  it('keeps the thinking, because that is what the model actually sampled', () => {
    expect(answerText(trace())).toBe('weighing itthe answer')
  })

  it('reads the calls the answer made, with the arguments the model wrote', () => {
    const t = trace({ parts: [{ type: 'text', text: 'searching' }, { type: 'tool-call', name: 'companai_catalogue_search', arguments: '{"q":"x"}', tool_call_id: 'call_1' }] })
    expect(answerToolCalls(t)).toEqual([{ id: 'call_1', type: 'function', function: { name: 'companai_catalogue_search', arguments: '{"q":"x"}' } }])
  })
})

describe('what may be scored', () => {
  it('scores a turn that used tools, which is nearly every turn this company takes', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'text', text: 'looking' }, { type: 'tool-call', name: 'search', arguments: '{}', tool_call_id: 'c1' }] })
    expect(unscorable(t)).toBeNull()
  })

  it('refuses an answer cut off at the ceiling: it is not a sequence the model finished', () => {
    expect(unscorable(trace({ finish: 'max-tokens' }))).toMatch(/cut off/)
  })

  it('refuses a failed call and an empty answer', () => {
    expect(unscorable(trace({ finish: 'error', parts: [] }))).toMatch(/failed/)
    expect(unscorable(trace({ parts: [{ type: 'text', text: '  ' }] }))).toMatch(/no answer/)
  })
})

describe('the conversation as the endpoint speaks it', () => {
  it('sends a tool call back as a tool call, not as prose about one', () => {
    const out = toOpenAiMessages([
      { role: 'user', content: [{ type: 'text', text: 'find it' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'searching' }, { type: 'tool-call', id: 'c1', name: 'search', arguments: '{"q":"x"}' }] },
    ])
    expect(out[1]).toEqual({ role: 'assistant', content: 'searching', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } }] })
  })

  it('sends each tool result as its own message, naming the call it answers', () => {
    const out = toOpenAiMessages([
      { role: 'user', content: [{ type: 'tool-result', tool_call_id: 'c1', content: [{ type: 'text', text: '4 hits' }] }] },
    ])
    expect(out).toEqual([{ role: 'tool', tool_call_id: 'c1', content: '4 hits' }])
  })

  it('keeps what the person said beside a tool result, rather than losing it', () => {
    const out = toOpenAiMessages([
      { role: 'user', content: [{ type: 'tool-result', tool_call_id: 'c1', content: [{ type: 'text', text: '4 hits' }] }, { type: 'text', text: 'now write it up' }] },
    ])
    expect(out).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: '4 hits' },
      { role: 'user', content: 'now write it up' },
    ])
  })

  it('offers the tool schemas back, because they are part of the prompt the model saw', () => {
    expect(toOpenAiTools('[{"name":"search","description":"find","parameters":{"type":"object"}}]'))
      .toEqual([{ type: 'function', function: { name: 'search', description: 'find', parameters: { type: 'object' } } }])
    // Already in the endpoint's shape: left alone rather than wrapped twice.
    expect(toOpenAiTools('[{"type":"function","function":{"name":"search"}}]')).toEqual([{ type: 'function', function: { name: 'search' } }])
  })
})

describe('the request that asks for the logprobs', () => {
  it('ends on the answer being scored, and asks the server to continue it rather than start a new turn', () => {
    const body = scoringRequest(trace(), { system: 'be brief', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], tools: [] })
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be brief' })
    expect(body.messages[body.messages.length - 1]).toEqual({ role: 'assistant', content: 'weighing itthe answer' })
    expect(body.continue_final_message).toBe(true)
    expect(body.add_generation_prompt).toBe(false)
    expect(body.max_tokens).toBe(1)
    expect(body.prompt_logprobs).toBe(0)
    expect(body.tools).toBeUndefined()
  })

  it('puts the answer’s own tool calls in the final message, so the template renders what the model emitted', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'text', text: 'searching' }, { type: 'tool-call', name: 'search', arguments: '{"q":"x"}', tool_call_id: 'c1' }] })
    const body = scoringRequest(t, { messages: [], tools: toOpenAiTools('[{"name":"search"}]') })
    const last = body.messages[body.messages.length - 1] as Any
    expect((last.tool_calls as Any[])[0]).toMatchObject({ id: 'c1', function: { name: 'search', arguments: '{"q":"x"}' } })
    expect(body.tools).toHaveLength(1)
  })
})

describe('finding the answer in what came back', () => {
  it('finds where a written answer starts, exactly', () => {
    const decoded = ['You', ' are', ' brief', 'weighing it', 'the answer']
    expect(locateAnswer(decoded, trace())).toEqual({ answer_from: 3, reproduced: true })
  })

  it('reports an answer it cannot find as not reproduced, rather than scoring the wrong tokens', () => {
    // What a wrong reconstruction looks like: the sequence holds something else entirely.
    expect(locateAnswer(['a', 'different', 'answer'], trace())).toMatchObject({ reproduced: false })
  })

  it('finds a tool-calling answer by its words, its tool name and its arguments together', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'text', text: 'searching' }, { type: 'tool-call', name: 'search', arguments: '{"q":"x"}', tool_call_id: 'c1' }] })
    const decoded = ['prompt', 'searching', '<tool_call>', 'search', '{"q":"x"}', '</tool_call>']
    expect(locateAnswer(decoded, t)).toEqual({ answer_from: 1, reproduced: true })
  })

  it('does not call a tool-calling answer reproduced when the arguments are not in the sequence', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'tool-call', name: 'search', arguments: '{"q":"x"}', tool_call_id: 'c1' }] })
    expect(locateAnswer(['prompt', 'search', '{"q":"something else"}'], t)).toMatchObject({ reproduced: false })
  })
})

describe('the score', () => {
  it('sums the logprobs over the answer only, never over the prompt', () => {
    const score = toScore(trace(), promptLogprobs(['You', ' are', ' brief', 'weighing it', 'the answer']))
    expect(score.reproduced).toBe(true)
    expect(score.answer_from).toBe(4)
    // Two answer tokens at -0.5 each; the prompt's four are not in the sum.
    expect(score.answer_logprob).toBeCloseTo(-1)
    expect(score.token_ids).toHaveLength(6)
    expect(score.logprobs).toHaveLength(6)
  })
})
