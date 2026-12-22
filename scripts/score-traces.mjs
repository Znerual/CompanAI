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
 * A turn that used tools is scored, which matters because nearly every turn this company takes ends in a tool
 * call: a step runs until its tool sets say it is done. The tool halves of the template are not rebuilt here —
 * they are handed back to the server as tool schemas, tool calls and tool messages, and the server renders them
 * with the same template it used the first time. What cannot be verified is caught instead of assumed: every
 * score carries `reproduced`, and a score whose `reproduced` is false must never be trained on. The reconstruction
 * itself lives in `scripts/lib/scoring.mjs`, where it is unit-tested, because a wrong logprob does not look wrong.
 *
 * `Re-roll` — asking for k fresh answers where Scoring is impossible — is still not built: it is what to fall back
 * to if the reproduction rate here turns out to be poor.
 *
 * It also does not import `@companai/store`, so it runs against a database with plain `node` and no build step.
 * The price is that the frame read and the score upsert are written twice; if either changes, change both.
 *
 * Usage:
 *   AIT_INTERN_LLM_API_KEY=... node scripts/score-traces.mjs [--db <path>] [--traces <dir>] \
 *     [--base <url>] [--provider <endpoint>] [--model <id>] [--limit <n>] [--dry-run]
 *
 * `--base` and `--provider` travel together: the URL to ask, and the Endpoint whose Traces may be asked of it.
 */
import { DatabaseSync } from 'node:sqlite'
import { openSync, readSync, closeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { answerText, scoringRequest, toOpenAiTools, toScore, unscorable } from './lib/scoring.mjs'

const argv = process.argv.slice(2)
const flag = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback }
const dbPath = resolve(flag('--db', 'dsh_home/companai/companai.sqlite'))
const tracesDir = resolve(flag('--traces', 'dsh_home/companai/traces'))
const base = flag('--base', process.env.COMPANAI_AIT_BASE_URL ?? '').replace(/\/$/, '')
const onlyModel = flag('--model', null)
// A score is the probability THIS model gave its own answer, so it is only meaningful from the endpoint that
// produced it. `--base` serves one Endpoint; a Trace from another is skipped rather than scored against whatever
// that endpoint happens to call by the same name — two endpoints serving one model id are two sets of weights.
const onlyProvider = flag('--provider', 'ait-internal')
const limit = Number(flag('--limit', '50'))
const dryRun = argv.includes('--dry-run')
const apiKey = process.env.AIT_INTERN_LLM_API_KEY
if (!base && !dryRun) { console.error('no endpoint to ask: set COMPANAI_AIT_BASE_URL or pass --base'); process.exit(1) }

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

async function score(trace) {
  if (onlyProvider && trace.request.provider !== onlyProvider) {
    return { skipped: `answered by ${trace.request.provider}, and this pass asks ${onlyProvider} (pass --provider/--base to score it)` }
  }
  // Resolve first, refuse second: a blob that is gone means the prompt cannot be rebuilt, and a score against a
  // prompt we could not rebuild looks exactly like a good one.
  const rawMessages = blob(trace.request.messages_hash)
  let messages
  try { messages = rawMessages === undefined ? undefined : JSON.parse(rawMessages) } catch { messages = undefined }
  const resolved = {
    system: trace.request.system_hash ? blob(trace.request.system_hash) : undefined,
    messages,
    tools: trace.request.tools_hash ? toOpenAiTools(blob(trace.request.tools_hash)) : undefined,
  }
  const refusal = unscorable(trace, resolved)
  if (refusal) return { skipped: refusal }
  const body = scoringRequest(trace, resolved)
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  })
  if (!res.ok) return { skipped: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` }
  const json = await res.json()
  if (!Array.isArray(json.prompt_logprobs)) return { skipped: 'the endpoint returned no prompt_logprobs' }
  return { score: toScore(trace, json.prompt_logprobs) }
}

const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name))
if (!tables.has('traces')) {
  console.error(`${dbPath} holds no traces yet: the company has not run since trace capture was added`)
  process.exit(1)
}


// The Endpoint filter belongs in the query, not after it: selecting Traces this pass cannot ask about would spend
// the limit on rows it then skips, and a pass that reports "skipped 21" while never reaching a scorable Trace
// looks like a broken reconstruction rather than a filter doing its job.
// Already-scored Traces are excluded in the query rather than after it. Taking the newest N and then dropping the
// scored ones means that once the newest N are done the pass finds nothing more to do, however many unscored
// Traces sit behind them — which is the same mistake `TraceStore.unscored` documents not making.
const clauses = [...(onlyModel ? ['model = ?'] : []), ...(onlyProvider ? ['provider = ?'] : [])]
const where = clauses.length ? `${clauses.join(' AND ')} AND ` : ''
const params = [...(onlyModel ? [onlyModel] : []), ...(onlyProvider ? [onlyProvider] : [])]
const rows = db.prepare(`SELECT * FROM traces WHERE ${where}id NOT IN (SELECT trace_id FROM trace_scores) ORDER BY at DESC LIMIT ?`)
  .all(...params, limit)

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
  // The reproduction rate is the only thing that says whether these numbers mean anything. A mismatch is not the
  // model failing: it says the sequence we rebuilt is not the one it answered, so the logprobs describe a
  // conversation that never happened. They look perfectly reasonable either way, which is why this is printed
  // every run rather than only when it is bad.
  const reproduced = done - mismatched
  console.log(`reproduced ${reproduced}/${done}${done ? ` (${((reproduced / done) * 100).toFixed(0)}%)` : ''}`)
  if (mismatched) {
    console.log(`${mismatched} scored sequence(s) did not contain the stored answer. Do not train on those: filter`)
    console.log('on `reproduced` (it is a column in the parquet export). A low rate here is the signal to fall back')
    console.log('to `Re-roll` rather than to trust the reconstruction.')
  }
}
