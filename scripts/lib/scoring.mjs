/**
 * Rebuilding a `Trace` as the request that produced it — the part of `Scoring` that has to be exactly right.
 *
 * `Scoring` sends the stored conversation back with the answer as its last message and asks the server for a
 * logprob on every token. That only means anything if the sequence the server renders is the sequence the model
 * actually sampled. The template that renders it belongs to the server, and this module deliberately does not
 * reproduce it: it reproduces the *request*. Tool schemas go back as tool schemas, a tool call goes back as a
 * tool call, a tool result goes back as a tool message, and the server renders them the same way it did the
 * first time. Flattening them into prose, which is what this used to do before it refused instead, would have
 * scored the model against a conversation it never saw.
 *
 * Two things about a tool-calling answer, both learned from the endpoint rather than assumed.
 *
 * The template drops `tool_calls` on the *last* assistant message — under `continue_final_message` and without it
 * alike — so the calls the model made would simply be absent from the scored sequence. Trailing empty `tool`
 * messages make the answer no longer last, and the server then renders the calls exactly as it renders every
 * other call in the history. One per call: an assistant turn that made two calls and got one response is not a
 * conversation, and the server says so with a 400. The tokens those messages cost are outside the answer window
 * and are not summed.
 *
 * And the call comes back in the server's own syntax — `<function=glob><parameter=pattern>…` — not as the JSON
 * our `arguments` holds. What a `Trace` stores for a tool call is the provider's parsed form, not the tokens the
 * model emitted, so the JSON string can never be found in the rendered sequence. The argument *values* can, and
 * they are what the model actually chose, so they are what the check looks for.
 *
 * What cannot be reproduced is caught rather than assumed. Every score carries `reproduced`, and it is false
 * unless every part of the answer is found in the sequence that came back. Nothing should ever be trained on a
 * score whose `reproduced` is false — that is the whole point of computing it.
 *
 * This lives beside the script rather than in a package because the scoring pass runs against a database with
 * plain `node` and no build step (ADR 0013 explains why it is outside the harness at all).
 *
 * @module scripts/lib/scoring
 */

/** The answer as the model wrote it in words: thinking included, in emitted order, tool calls left out. */
export function answerText(trace) {
  return (trace.parts ?? [])
    .filter(p => p.type === 'text' || p.type === 'reasoning')
    .map(p => p.text)
    .join('')
}

/** The tool calls the answer itself made, in the order the model emitted them. */
export function answerToolCalls(trace) {
  return (trace.parts ?? [])
    .filter(p => p.type === 'tool-call')
    .map(p => ({ id: p.tool_call_id ?? '', type: 'function', function: { name: p.name ?? '', arguments: p.arguments ?? '' } }))
}

/**
 * Whether this Trace can be scored honestly at all.
 *
 * Two things still make it impossible, and neither is "the conversation used tools" any more. An answer with no
 * words and no calls is nothing to score. And a `max-tokens` answer was cut mid-token by the server, so the
 * sequence it produced is not one the template can be asked to re-render.
 */
export function unscorable(trace, resolved = {}) {
  if (trace.finish === 'max-tokens') return 'the answer was cut off at the ceiling, so it is not a sequence the model finished'
  if (trace.finish === 'error' || trace.finish === 'aborted') return 'the call failed, so there is no answer to score'
  if (!answerText(trace).trim() && answerToolCalls(trace).length === 0) return 'the trace has no answer to score'
  // A Trace on disk is not self-contained (ADR 0015): the prompt and the tool schemas are interned by hash. If a
  // blob cannot be resolved, the request we would send is shorter than the one the model answered — and the
  // answer would still be found at the tail, so the score would come back `reproduced: true` and be wrong.
  // Refusing is the only honest answer; scoring a prompt we could not rebuild is the failure this guards against.
  if (resolved.messages === undefined) return 'the conversation blob is missing, so the prompt cannot be rebuilt'
  if (trace.request.system_hash && resolved.system === undefined) return 'the system prompt blob is missing, so the prompt cannot be rebuilt'
  if (trace.request.tools_hash && resolved.tools === undefined) return 'the tool schema blob is missing, so the prompt cannot be rebuilt'
  return null
}

/** One stored message's text blocks, joined. The harness keeps content as blocks; the endpoint wants a string. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  return content.map(b => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
}

/**
 * The stored conversation in the OpenAI shape the endpoint speaks, with the tool traffic intact.
 *
 * An assistant message that called tools carries them in `tool_calls`, and each result comes back as its own
 * `tool` message naming the call it answers. That is what the server's template expects, and rendering it is the
 * server's job — this only has to hand over the same facts in the same order.
 */
export function toOpenAiMessages(messages) {
  const out = []
  for (const m of messages ?? []) {
    const blocks = Array.isArray(m.content) ? m.content : []
    const calls = blocks.filter(b => b?.type === 'tool-call')
    const results = blocks.filter(b => b?.type === 'tool-result')
    const text = textOf(m.content)
    if (m.role === 'assistant') {
      if (!text && calls.length === 0) continue
      out.push({
        role: 'assistant', content: text,
        ...(calls.length ? { tool_calls: calls.map(c => ({ id: String(c.id ?? c.tool_call_id ?? ''), type: 'function', function: { name: c.name ?? '', arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) } })) } : {}),
      })
      continue
    }
    // A tool result arrives inside a user-role message; the endpoint wants it as its own message, named by the
    // call it answers, because that is how the template pairs them back up. The harness spells that id
    // `toolCallId` (`ToolResultBlock`) — reading it as `tool_call_id` produced an empty id on every result, and
    // an empty id does not pair with anything.
    for (const r of results) out.push({ role: 'tool', tool_call_id: String(r.toolCallId ?? r.tool_call_id ?? r.id ?? ''), content: textOf(r.content ?? r.text ?? '') })
    const spoken = results.length ? blocks.filter(b => b?.type !== 'tool-result').map(b => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n') : text
    if (spoken) out.push({ role: m.role === 'system' ? 'system' : 'user', content: spoken })
  }
  return out
}

/**
 * The tool schemas the call offered, in the endpoint's shape. They are part of the rendered prompt, so a score
 * taken without them is a score against a shorter prompt than the model saw.
 */
export function toOpenAiTools(raw) {
  if (raw === undefined) return undefined
  let parsed
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!Array.isArray(parsed)) return undefined
  return parsed.map(t => (t?.type === 'function' && t.function
    ? t
    : { type: 'function', function: { name: t?.name ?? '', description: t?.description ?? '', parameters: t?.parameters ?? t?.input_schema ?? { type: 'object' } } }))
}

/**
 * The request that asks the server to re-render this exact call and report a logprob per token. `max_tokens: 1`
 * because nothing is being generated: the server prefills the sequence and one decode token is the cost.
 */
export function scoringRequest(trace, { system, messages, tools }) {
  const calls = answerToolCalls(trace)
  const text = answerText(trace)
  const answer = { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) }
  return {
    model: trace.request.model,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      ...toOpenAiMessages(messages),
      answer,
      // A tool-calling answer must not be the last message, or the template renders the words and drops the call.
      // Empty `tool` messages put it back in the history, where the calls are rendered like every other one — one
      // per call, because an assistant turn with two calls and one response is a conversation the server refuses.
      ...calls.map(c => ({ role: 'tool', tool_call_id: c.id, content: '' })),
    ],
    ...(tools?.length ? { tools } : {}),
    max_tokens: 1,
    temperature: 0,
    prompt_logprobs: 0,
    // For a written answer the last message IS the answer, so the server continues it rather than opening a fresh
    // assistant turn after it. A tool-calling answer is already in the history and needs no continuation.
    ...(calls.length ? {} : { continue_final_message: true }),
    add_generation_prompt: false,
  }
}

/**
 * Everything of the answer that must be found in the rendered sequence for the score to mean anything.
 *
 * For a tool call that is the tool's name and the *values* of its arguments, not the JSON they are stored in: the
 * server renders a call in its own syntax, and what a `Trace` holds is the provider's parsed form rather than the
 * tokens the model emitted. A value the model chose survives both spellings; the punctuation around it does not.
 */
export function answerNeedles(trace) {
  const text = answerText(trace).trim()
  const out = text ? [text] : []
  for (const c of answerToolCalls(trace)) {
    out.push(c.function.name)
    let args
    try { args = JSON.parse(c.function.arguments || '{}') } catch { args = undefined }
    if (args === undefined) { if (c.function.arguments.trim()) out.push(c.function.arguments) ; continue }
    for (const value of Object.values(args)) {
      // Only what renders as itself: a string or a number is written into the call verbatim, an object is not.
      if (typeof value === 'string' && value.trim()) out.push(value)
      else if (typeof value === 'number' || typeof value === 'boolean') out.push(String(value))
    }
  }
  return out
}

/**
 * Where the answer sits in the scored sequence, and whether it is the answer at all.
 *
 * The window is found from both ends: walk the start back until every piece of the answer is inside it, then pull
 * the end in while they all still are. Pulling the end in is what keeps the trailing `tool` message — the one
 * that exists only to make a tool call render — out of the sum.
 *
 * A written answer is anchored exactly, because it is the last thing in the sequence and must end it. Anything
 * less than a full match is reported as not reproduced: a score against a sequence we cannot identify is worse
 * than no score at all.
 */
export function locateAnswer(decoded, trace) {
  const text = answerText(trace)
  const calls = answerToolCalls(trace)
  if (!calls.length) {
    let from = decoded.length
    let tail = ''
    while (from > 0 && !tail.endsWith(text)) { from--; tail = decoded[from] + tail }
    return { answer_from: from, answer_to: decoded.length, reproduced: tail.endsWith(text) }
  }
  const needles = answerNeedles(trace)
  const holds = (from, to) => { const t = decoded.slice(from, to).join(''); return needles.every(n => t.includes(n)) }
  let from = decoded.length
  while (from > 0 && !holds(from, decoded.length)) from--
  if (!holds(from, decoded.length)) return { answer_from: from, answer_to: decoded.length, reproduced: false }
  let to = decoded.length
  while (to > from && holds(from, to - 1)) to--
  return { answer_from: from, answer_to: to, reproduced: true }
}

/** The per-token logprobs the endpoint reported, as three parallel lists. A null entry is the first token. */
export function readPromptLogprobs(promptLogprobs) {
  const token_ids = []
  const logprobs = []
  const decoded = []
  for (const entry of promptLogprobs) {
    if (!entry) { token_ids.push(-1); logprobs.push(0); decoded.push(''); continue }
    const [id, info] = Object.entries(entry)[0]
    token_ids.push(Number(id))
    logprobs.push(info.logprob ?? 0)
    decoded.push(info.decoded_token ?? '')
  }
  return { token_ids, logprobs, decoded }
}

/** What `Scoring` records for one Trace, built from what the endpoint returned. */
export function toScore(trace, promptLogprobs) {
  const { token_ids, logprobs, decoded } = readPromptLogprobs(promptLogprobs)
  const { answer_from, answer_to, reproduced } = locateAnswer(decoded, trace)
  return {
    trace_id: trace.id, at: Date.now(), provider: trace.request.provider, model: trace.request.model,
    token_ids, logprobs, answer_from, answer_to,
    // Only the answer's own tokens. A sequence whose answer was not found sums nothing rather than summing the
    // whole prompt, which is what a walk that fell through to index 0 used to produce: a huge, meaningless number
    // that looked like a score.
    answer_logprob: reproduced ? logprobs.slice(answer_from, answer_to).reduce((a, b) => a + b, 0) : 0,
    reproduced,
  }
}
