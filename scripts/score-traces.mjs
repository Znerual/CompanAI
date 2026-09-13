/**
 * Scoring pass — asks the model that answered how likely its own answer was, token by token.
 *
 * The request is the stored `Trace`'s own messages with its answer appended as the last assistant message, sent
 * with `prompt_logprobs` and `continue_final_message`, and `max_tokens: 1`. The server then prefills the whole
 * sequence and reports a logprob for every token of it, including the answer. That is a prefill, not a
 * generation, so a score costs a fraction of what the answer cost — one wasted decode token per Trace.
 *
 * This runs outside the harness on purpose: the harness's request type carries no `logprobs` field and adding one
 * would be a patch against a dependency we do not own (ADR 0013). Nothing here writes to a shard; a score is its
 * own record, because a shard is append-only and a score arrives long after the answer did.
 *
 * What it does NOT do yet: a Trace that used tools is refused rather than scored, because rebuilding the tool
 * halves of the template is not something this script can do faithfully, and a wrong logprob does not look wrong.
 * `Re-roll` — asking for k fresh answers where Scoring is impossible — is likewise not built: every Endpoint the
 * company uses today answers a Scoring question, so the fallback has no caller.
 *
 * It also does not import `@companai/store`, so it runs against a database with plain `node` and no build step.
 * The price is that the frame read and the score upsert are written twice; if either changes, change both.
 *
 * Usage:
 *   AIT_INTERN_LLM_API_KEY=... node scripts/score-traces.mjs [--db <path>] [--traces <dir>] \
 *     [--base <url>] [--model <id>] [--limit <n>] [--dry-run]
 */
import { DatabaseSync } from 'node:sqlite'
import { openSync, readSync, closeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const argv = process.argv.slice(2)
const flag = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback }
const dbPath = resolve(flag('--db', 'dsh_home/companai/companai.sqlite'))
const tracesDir = resolve(flag('--traces', 'dsh_home/companai/traces'))
const base = flag('--base', 'http://192.0.2.20:3001/api').replace(/\/$/, '')
const onlyModel = flag('--model', null)
const limit = Number(flag('--limit', '50'))
const dryRun = argv.includes('--dry-run')
const apiKey = process.env.AIT_INTERN_LLM_API_KEY

if (!apiKey && !dryRun) {
  console.error('AIT_INTERN_LLM_API_KEY is not set; pass --dry-run to see what would be scored')
  process.exit(1)
}

const db = new DatabaseSync(dbPath)

function readTrace(rec) {
  const fd = openSync(join(tracesDir, rec.shard), 'r')
  try {
    const buf = Buffer.allocUnsafe(rec.length)
    readSync(fd, buf, 0, rec.length, rec.offset)
    return JSON.parse(zstdDecompressSync(buf).toString('utf8'))
  } finally { closeSync(fd) }
}

const blob = hash => {
  const row = db.prepare('SELECT bytes FROM trace_blobs WHERE hash = ?').get(hash)
  return row ? zstdDecompressSync(row.bytes).toString('utf8') : undefined
}

/**
 * The answer as the model wrote it, thinking included. A completion rebuilt from the visible text alone is not
 * the sequence that was sampled, and every logprob taken against it would be wrong without looking wrong.
 */
function answerText(trace) {
  return trace.parts
    .filter(p => p.type === 'text' || p.type === 'reasoning')
    .map(p => p.text)
    .join('')
}

/**
 * Whether this Trace can be scored honestly at all.
 *
 * A tool call is not text: the server renders it into the template in a shape this script does not reproduce, so
 * a Trace whose answer called a tool, or whose conversation carries tool traffic, would be scored against a
 * sequence the model never saw. The logprobs would come back looking perfectly reasonable. Refusing is the only
 * safe answer until the reconstruction handles tools properly.
 */
function unscorable(trace, messages) {
  if (trace.parts.some(p => p.type === 'tool-call')) return 'the answer called a tool, which this reconstruction does not rebuild'
  if (trace.finish === 'tool-calls') return 'the turn ended in a tool call, which this reconstruction does not rebuild'
  if (messages.some(m => hasToolBlock(m))) return 'the conversation carries tool traffic, which this reconstruction does not rebuild'
  if (trace.request.tools_hash) return 'the request offered tool schemas, which the rendered template includes and this one does not'
  return null
}

const hasToolBlock = m => Array.isArray(m?.content) && m.content.some(b => b?.type === 'tool-call' || b?.type === 'tool-result')

/** The harness stores messages in its own block shape; the OpenAI-compatible endpoint wants flat content. */
function flatten(messages) {
  return messages.map(m => ({
    role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
    content: Array.isArray(m.content)
      ? m.content.map(b => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
      : String(m.content ?? ''),
  })).filter(m => m.content.length > 0)
}

async function score(trace) {
  const raw = JSON.parse(blob(trace.request.messages_hash) ?? '[]')
  const refusal = unscorable(trace, raw)
  if (refusal) return { skipped: refusal }
  const messages = flatten(raw)
  const system = trace.request.system_hash ? blob(trace.request.system_hash) : undefined
  const answer = answerText(trace)
  if (!answer.trim()) return { skipped: 'the trace has no answer to score' }
  const body = {
    model: trace.request.model,
    messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages, { role: 'assistant', content: answer }],
    max_tokens: 1,
    temperature: 0,
    prompt_logprobs: 0,
    continue_final_message: true,
    add_generation_prompt: false,
  }
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  })
  if (!res.ok) return { skipped: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` }
  const json = await res.json()
  const promptLogprobs = json.prompt_logprobs
  if (!Array.isArray(promptLogprobs)) return { skipped: 'the endpoint returned no prompt_logprobs' }

  const tokenIds = []
  const logprobs = []
  const decoded = []
  for (const entry of promptLogprobs) {
    if (!entry) { tokenIds.push(-1); logprobs.push(0); decoded.push(''); continue }
    const [id, info] = Object.entries(entry)[0]
    tokenIds.push(Number(id))
    logprobs.push(info.logprob ?? 0)
    decoded.push(info.decoded_token ?? '')
  }

  // Where the answer starts: the shortest tail of decoded tokens whose text ends with the answer.
  let answerFrom = decoded.length
  let tail = ''
  while (answerFrom > 0 && !tail.endsWith(answer)) { answerFrom--; tail = decoded[answerFrom] + tail }
  const reproduced = tail.endsWith(answer)
  const answerLogprob = logprobs.slice(answerFrom).reduce((a, b) => a + b, 0)
  return {
    score: {
      trace_id: trace.id, at: Date.now(), provider: trace.request.provider, model: trace.request.model,
      token_ids: tokenIds, logprobs, answer_from: answerFrom, answer_logprob: answerLogprob, reproduced,
    },
  }
}

const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name))
if (!tables.has('traces')) {
  console.error(`${dbPath} holds no traces yet: the company has not run since trace capture was added`)
  process.exit(1)
}

const scored = new Set(db.prepare('SELECT trace_id FROM trace_scores').all().map(r => r.trace_id))
const where = onlyModel ? ' WHERE model = ?' : ''
const rows = db.prepare(`SELECT * FROM traces${where} ORDER BY at DESC LIMIT ?`).all(...(onlyModel ? [onlyModel] : []), limit * 4)
  .filter(r => !scored.has(r.id))
  .slice(0, limit)

console.log(`db      ${dbPath}`)
console.log(`traces  ${tracesDir}`)
console.log(`to score ${rows.length}${onlyModel ? ` (model ${onlyModel})` : ''}${dryRun ? ' — dry run' : ''}`)

let done = 0
let skipped = 0
let mismatched = 0
for (const rec of rows) {
  const trace = readTrace(rec)
  if (dryRun) { console.log(`  ${trace.id} ${trace.request.model} ${answerText(trace).length} chars`); continue }
  const result = await score(trace)
  if (result.skipped) { skipped++; console.log(`  ${trace.id}: ${result.skipped}`); continue }
  const s = result.score
  if (!s.reproduced) mismatched++
  db.prepare('INSERT INTO trace_scores (trace_id, at, provider, model, answer_logprob, reproduced, data) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(trace_id) DO UPDATE SET at = excluded.at, provider = excluded.provider, model = excluded.model, answer_logprob = excluded.answer_logprob, reproduced = excluded.reproduced, data = excluded.data')
    .run(s.trace_id, s.at, s.provider, s.model, s.answer_logprob, s.reproduced ? 1 : 0, zstdCompressSync(Buffer.from(JSON.stringify(s), 'utf8')))
  done++
  console.log(`  ${s.trace_id} ${s.model} tokens=${s.token_ids.length} answer_from=${s.answer_from} answer_logprob=${s.answer_logprob.toFixed(2)}${s.reproduced ? '' : '  ** answer not found in the scored sequence **'}`)
}

if (!dryRun) {
  console.log(`\nscored ${done}, skipped ${skipped}`)
  // A mismatch is not a failure of the model: it says the prompt we rebuilt is not the prompt it answered.
  if (mismatched) console.log(`${mismatched} scored sequence(s) did not contain the stored answer — the reconstruction is wrong for those`)
}
