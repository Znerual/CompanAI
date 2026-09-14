/**
 * Scoring reconstruction. These are the numbers that look perfectly reasonable when they are wrong, so the
 * rebuild is tested rather than trusted.
 */
import { describe, expect, it } from 'vitest'
// The scoring pass runs against a database with plain node and no build step, so its pure half is a .mjs module.
import { answerNeedles, answerText, answerToolCalls, locateAnswer, scoringRequest, toOpenAiMessages, toOpenAiTools, toScore, unscorable } from '../../../scripts/lib/scoring.mjs'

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
    expect(unscorable(t, { messages: [] })).toBeNull()
  })

  it('refuses an answer cut off at the ceiling: it is not a sequence the model finished', () => {
    expect(unscorable(trace({ finish: 'max-tokens' }), { messages: [] })).toMatch(/cut off/)
  })

  it('refuses a failed call and an empty answer', () => {
    expect(unscorable(trace({ finish: 'error', parts: [] }), { messages: [] })).toMatch(/failed/)
    expect(unscorable(trace({ parts: [{ type: 'text', text: '  ' }] }), { messages: [] })).toMatch(/no answer/)
  })

  it('refuses a trace whose prompt cannot be rebuilt, rather than scoring a shorter one', () => {
    // A Trace on disk is not self-contained: the prompt and the tool schemas are interned by hash. A missing blob
    // means the request would be shorter than the one the model answered — and the answer would still be found at
    // the tail, so the score would come back reproduced and wrong.
    expect(unscorable(trace(), {})).toMatch(/conversation blob is missing/)
    expect(unscorable(trace({ request: { provider: 'p', model: 'm', messages_hash: 'h', system_hash: 's' } }), { messages: [] })).toMatch(/system prompt blob is missing/)
    expect(unscorable(trace({ request: { provider: 'p', model: 'm', messages_hash: 'h', tools_hash: 't' } }), { messages: [] })).toMatch(/tool schema blob is missing/)
  })

  it('scores a trace whose blobs all resolved', () => {
    expect(unscorable(trace(), { messages: [] })).toBeNull()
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

  it('names the call a result answers, reading the id the harness actually stores', () => {
    // `ToolResultBlock.toolCallId`, exactly as it sits in a stored messages blob. Reading it as `tool_call_id`
    // gave every result an empty id, which pairs with nothing — and looked fine in a fixture that used the
    // wrong key.
    const out = toOpenAiMessages([
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: '4 hits' }], isError: false }] },
    ])
    expect(out).toEqual([{ role: 'tool', tool_call_id: 'c1', content: '4 hits' }])
  })

  it('keeps what the person said beside a tool result, rather than losing it', () => {
    const out = toOpenAiMessages([
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: '4 hits' }] }, { type: 'text', text: 'now write it up' }] },
    ])
    expect(out).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: '4 hits' },
      { role: 'user', content: 'now write it up' },
    ])
  })

  it('pairs every result with the call it answers, across a whole stored conversation', () => {
    const out = toOpenAiMessages([
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'search', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] }] },
    ])
    const called = (out[0] as Any).tool_calls as Any[]
    expect((out[1] as Any).tool_call_id).toBe((called[0] as Any).id)
    expect(out.every((m: Any) => m.role !== 'tool' || m.tool_call_id !== '')).toBe(true)
  })

  it('offers the tool schemas back, because they are part of the prompt the model saw', () => {
    expect(toOpenAiTools('[{"name":"search","description":"find","parameters":{"type":"object"}}]'))
      .toEqual([{ type: 'function', function: { name: 'search', description: 'find', parameters: { type: 'object' } } }])
    // Already in the endpoint's shape: left alone rather than wrapped twice.
    expect(toOpenAiTools('[{"type":"function","function":{"name":"search"}}]')).toEqual([{ type: 'function', function: { name: 'search' } }])
  })

  it('says it could not read the schemas, rather than saying there were none', () => {
    // The difference matters: "no tools" is a shorter prompt than the model saw, and the score would look fine.
    expect(toOpenAiTools(undefined)).toBeUndefined()
    expect(toOpenAiTools('not json')).toBeUndefined()
    expect(toOpenAiTools('[]')).toEqual([])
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

  it('keeps a tool-calling answer out of last place, or the template renders the words and drops the call', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'text', text: 'searching' }, { type: 'tool-call', name: 'search', arguments: '{"q":"x"}', tool_call_id: 'c1' }] })
    const body = scoringRequest(t, { messages: [], tools: toOpenAiTools('[{"name":"search"}]') })
    const answer = body.messages[body.messages.length - 2] as Any
    expect((answer.tool_calls as Any[])[0]).toMatchObject({ id: 'c1', function: { name: 'search', arguments: '{"q":"x"}' } })
    // One empty tool message behind it, so the call is rendered as history rather than dropped.
    expect(body.messages[body.messages.length - 1]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '' })
    // And no continuation: the answer is no longer the last message, so there is nothing to continue.
    expect(body.continue_final_message).toBeUndefined()
    expect(body.tools).toHaveLength(1)
  })

  it('answers every call of a turn, because one response to two calls is a conversation the server refuses', () => {
    const t = trace({ finish: 'tool-calls', parts: [
      { type: 'tool-call', name: 'read', arguments: '{"file_path":"/a"}', tool_call_id: 'c1' },
      { type: 'tool-call', name: 'read', arguments: '{"file_path":"/b"}', tool_call_id: 'c2' },
    ] })
    const body = scoringRequest(t, { messages: [] })
    expect(body.messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: '' },
      { role: 'tool', tool_call_id: 'c2', content: '' },
    ])
  })
})

describe('finding the answer in what came back', () => {
  it('finds where a written answer starts, exactly', () => {
    const decoded = ['You', ' are', ' brief', 'weighing it', 'the answer']
    expect(locateAnswer(decoded, trace())).toEqual({ answer_from: 3, answer_to: 5, reproduced: true })
  })

  it('reports an answer it cannot find as not reproduced, rather than scoring the wrong tokens', () => {
    // What a wrong reconstruction looks like: the sequence holds something else entirely.
    expect(locateAnswer(['a', 'different', 'answer'], trace())).toMatchObject({ reproduced: false })
  })

  it('finds a tool call in the server’s own syntax, by the values the model chose', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'text', text: 'searching' }, { type: 'tool-call', name: 'search', arguments: '{"q":"needle"}', tool_call_id: 'c1' }] })
    // What the endpoint actually renders: XML, not the JSON the Trace stores.
    const decoded = ['prompt', 'searching', '<tool_call>\n<function=', 'search', '>\n<parameter=q>\n', 'needle', '\n</parameter>\n</function>\n</tool_call>', '<|im_end|>', '<|im_start|>user']
    expect(locateAnswer(decoded, t)).toMatchObject({ answer_from: 1, reproduced: true })
  })

  it('leaves the trailing message that exists only to render the call out of the answer', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'tool-call', name: 'search', arguments: '{"q":"needle"}', tool_call_id: 'c1' }] })
    const decoded = ['prompt', '<function=', 'search', '>', 'needle', '</tool_call>', '<|im_end|>', '<|im_start|>user', '<tool_response>']
    const at = locateAnswer(decoded, t)
    expect(at.reproduced).toBe(true)
    // The window stops at the last thing the answer contained, not at the end of what was sent.
    expect(at.answer_to).toBe(5)
  })

  it('does not call a tool-calling answer reproduced when the values are not in the sequence', () => {
    const t = trace({ finish: 'tool-calls', parts: [{ type: 'tool-call', name: 'search', arguments: '{"q":"needle"}', tool_call_id: 'c1' }] })
    expect(locateAnswer(['prompt', 'search', 'something else'], t)).toMatchObject({ reproduced: false })
  })

  it('reads the values out of a call, because the JSON around them is never what was rendered', () => {
    const t = trace({ parts: [{ type: 'text', text: 'go' }, { type: 'tool-call', name: 'glob', arguments: '{"pattern":"**/x.yaml","limit":5,"deep":true,"opts":{"a":1}}', tool_call_id: 'c1' }] })
    expect(answerNeedles(t)).toEqual(['go', 'glob', '**/x.yaml', '5', 'true'])
  })
})

describe('the score', () => {
  it('sums nothing when the answer was not found, rather than summing the whole prompt', () => {
    const score = toScore(trace(), promptLogprobs(['a', 'different', 'answer']))
    expect(score.reproduced).toBe(false)
    expect(score.answer_logprob).toBe(0)
  })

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
