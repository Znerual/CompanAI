/**
 * Trace — one model request and the answer it got, kept whole so the company can learn from its own work.
 *
 * A Trace is not the harness's session log and not the `Audit` log: those record what happened for a reader.
 * This records what the model was given and what it produced, in the form a later `Scoring` or `Re-roll` has to
 * reconstruct — which is why the answer is kept in the parts the model emitted, in order, thinking included
 * (ADR 0013). A Trace that kept only the visible text would be scored against a sequence the model never wrote.
 *
 * Nothing here judges the work. Whether a Trace may be trained on is a question asked of these facts later, so
 * every fact that could disqualify it — a truncated answer, a closed tool set, background work — is a field, and
 * eligibility is a query (ADR 0015 and the `Attempt` entry in CONTEXT.md).
 */
import { z } from 'zod'

/**
 * The shape of the records capture is writing now. A shard is append-only and a Trace written last year is read
 * by this year's code, so absence has to be readable: without a version, a missing `top_p` means either "this
 * model had none" or "we were not recording it yet", and nothing can tell a reader which. Bump it whenever a
 * field is added, removed or given a new meaning, and never reuse a number.
 *
 * 0 — everything written before capture recorded its own shape.
 * 1 — the sampler is recorded in full and said to be pinned or not; a call carries its place in its turn (`seq`).
 * 2 — a request says whether `Compaction` had shortened the history it was built from, and every Trace carries the
 *     version of the code that produced it.
 */
export const TRACE_SCHEMA_VERSION = 2

/**
 * One piece of an answer, as the model emitted it. `reasoning` is the thinking a model returns beside its text
 * rather than inside it; keeping it in the same ordered list is what makes the answer reconstructable.
 */
export const TracePart = z.object({
  type: z.string(),
  text: z.string().default(''),
  /** Tool name for a `tool-call` part. */
  name: z.string().optional(),
  /**
   * The tool call's arguments in the provider's parsed form — not as the model emitted them. The model writes its
   * call in the endpoint's own syntax and the harness parses that before the `llm/stream` waterfall sees it, so
   * the emitted text is recoverable only by re-rendering. Never re-encoded by us (ADR 0013, correction).
   */
  arguments: z.string().optional(),
  /** Provider-assigned id of a `tool-call` part, needed to match the result that answered it. */
  tool_call_id: z.string().optional(),
})
export type TracePart = z.infer<typeof TracePart>

/** What the model was asked to do, and under what settings. The heavy, repeated halves are referenced by hash. */
export const TraceRequest = z.object({
  provider: z.string(),
  model: z.string(),
  /** Hash of the system prompt blob; absent when the call carried no system prompt. */
  system_hash: z.string().optional(),
  /** Hash of the tool-schema blob; absent when the call offered no tools. */
  tools_hash: z.string().optional(),
  /** Hash of the message list blob — the conversation as the provider saw it, after the system slot. */
  messages_hash: z.string(),
  temperature: z.number().optional(),
  max_tokens: z.number().optional(),
  stop: z.array(z.string()).optional(),
  /** Reasoning effort the adapter selected for this exact model, when it selects one. */
  reasoning_effort: z.string().optional(),
  top_p: z.number().optional(),
  top_k: z.number().optional(),
  /** The sampler's seed, when the request named one. A seed is what makes an answer reproducible at all. */
  seed: z.number().optional(),
  /**
   * Whether the company chose the sampling settings for this call, or left them to whatever the server was
   * configured with that day. An unpinned sampler means two Traces with identical fields may have been produced
   * by different distributions with nothing on the record to say so, which is exactly the ambiguity that makes an
   * off-policy correction unsound. Recorded rather than assumed, because it is a fact about the call.
   */
  sampler_pinned: z.boolean().default(false),
})
export type TraceRequest = z.infer<typeof TraceRequest>

/** Tokens the provider reported, in the ledger's own words so a Trace and its usage row say the same thing. */
export const TraceUsage = z.object({
  input_tokens: z.number().default(0),
  output_tokens: z.number().default(0),
  cache_read_tokens: z.number().default(0),
  cache_write_tokens: z.number().default(0),
})
export type TraceUsage = z.infer<typeof TraceUsage>

/**
 * Why the answer stopped. `max-tokens` is the `Answer ceiling`: such an answer is cut mid-sentence and publishes
 * nothing, so it is a fact a training set will almost always want to exclude — and never one to drop at write time.
 */
export const TraceFinish = z.enum(['stop', 'tool-calls', 'max-tokens', 'aborted', 'error', 'unknown'])
export type TraceFinish = z.infer<typeof TraceFinish>

/**
 * The whole record. `attribution` is the ledger's key set, unchanged on purpose: a Trace and the usage row for the
 * same model response must join one to one, and if they cannot, one of them is wrong (ADR 0013).
 */
export const Trace = z.object({
  id: z.string(),
  at: z.number(),
  /** Which shape this record was written in. 0 is everything written before capture recorded its own shape. */
  schema_version: z.number().int().default(0),
  request: TraceRequest,
  /** The answer in emitted order. Empty when the call failed before producing anything. */
  parts: z.array(TracePart).default([]),
  finish: TraceFinish,
  /** Provider failure code and message when `finish` is `error` or `aborted`. */
  failure: z.object({ code: z.string(), message: z.string() }).optional(),
  usage: TraceUsage.optional(),
  /** Wall-clock milliseconds from the first byte sent to the terminal chunk. */
  duration_ms: z.number().optional(),

  // --- whose work this was (the ledger's keys) ---
  run_id: z.string().optional(),
  stage_id: z.string().optional(),
  stage_run_id: z.string().optional(),
  /**
   * The Attempt this turn passed judgement on, for a turn that judges rather than works — a jury vote, a gate.
   * Deliberately not `stage_run_id`: ADR 0021 makes the Attempt the unit a `Reward` is about, and a vote that
   * joined the Trajectory it decided would make the reward partly a function of the turn that assigned it. Kept
   * separate, the judging turns are addressable without ever becoming members of what they judged.
   */
  judges_stage_run_id: z.string().optional(),
  step_run_id: z.string().optional(),
  meeting_id: z.string().optional(),
  proposal_id: z.string().optional(),
  project_id: z.string().optional(),
  actor: z.string().optional(),
  agent_session_id: z.string().optional(),
  /**
   * Where this call stands in the turn it belongs to, counted from 0 as the calls were made. An agent loop makes
   * many calls for one turn and `at` cannot order them: it is a wall clock, two calls of one loop can land in the
   * same millisecond, and parallel steps of a stage interleave in it. A trajectory is assembled from this, so a
   * Trace with no `seq` is a call nobody opened a turn for.
   */
  seq: z.number().int().optional(),

  // --- what the persona was told, and under which doctrine ---
  /** The `Guidelines version` in force, which is the key a training set partitions on and never mixes across. */
  guidelines_version: z.string().optional(),
  role: z.string().optional(),
  tier: z.string().optional(),

  // --- facts that decide eligibility, stored and never acted on here ---
  /** `background` is work the company runs on itself; learning from it is learning from its own opinions. */
  priority: z.enum(['foreground', 'background']).optional(),
  /** The call came from the agent loop rather than a direct one-shot call. */
  agent_loop: z.boolean().default(false),
  /**
   * Whether this call could be placed as the company's work at all. `unknown` is a call the waterfall saw with no
   * keys: another part of the harness talking to a model in the same process — the person's own chat — or company
   * work whose keys did not reach that depth. An `unknown` call is kept and marked rather than dropped, and
   * `Export` leaves it out unless asked for: what must not leave is decided at the boundary, not at the write.
   */
  origin: z.enum(['company', 'unknown']).default('company'),
  /**
   * The `Wrap-up`: this answer was written with the research tools already closed, so the persona had fewer options
   * than its prompt describes. Learning from it teaches the shape of an ending, not the shape of the work.
   */
  wrap_up: z.enum(['context', 'time', 'usage', 'tools']).optional(),
  /** The persona had lifted its own `Answer ceiling` before this answer: the stage was not run as it was staffed. */
  ceiling_raised: z.boolean().optional(),
  /** This answer came from a `Failover`: a different Candidate than the turn started on. */
  failover: z.boolean().optional(),
  /**
   * `Compaction` had already shortened this turn's history: what the persona was shown is a `Stub` where a tool
   * result stood. It is an eligibility fact for the same reason `wrap_up` is — an answer written from a compacted
   * history is an answer to a different question than the full history would have asked, and a training set that
   * cannot tell the two apart is learning from two distributions without knowing it.
   */
  compacted: z.boolean().optional(),
  /** How many tool results had been elided by the time this answer was written, and what that freed. */
  compaction_elided: z.number().int().optional(),
  compaction_chars_freed: z.number().int().optional(),
  /** How many of those elisions carry a summarizing `Direct call`'s words rather than the plain `Stub`. */
  compaction_summarized: z.number().int().optional(),
  /**
   * The company's own code as it stood when this call was made: the commit, `-dirty` when the tree had uncommitted
   * changes. The tool *schemas* a call offered are already recoverable by `tools_hash`, but two builds can serve
   * identical schemas and behave differently, and repeating a run means knowing which build answered.
   */
  code_version: z.string().optional(),
})
export type Trace = z.infer<typeof Trace>

/** A Trace is disqualified as a training example when its answer is not the answer the persona meant to give. */
export function traceTruncated(trace: Trace): boolean {
  return trace.finish === 'max-tokens'
}

/** Whether an answer arrived at all. A failed call is kept — it is how a model's failures become visible — but it is not work. */
export function traceProducedAnswer(trace: Trace): boolean {
  return trace.parts.length > 0 && trace.finish !== 'error' && trace.finish !== 'aborted'
}

/**
 * TraceScore — what `Scoring` learned about one `Trace`: how likely the model thought its own answer was, token
 * by token. It is a record of its own rather than a field on the Trace, because a shard is append-only and a
 * score arrives long after the answer did.
 *
 * `model` and `guidelines_version` are repeated here on purpose: a score is only meaningful for the exact model
 * that produced it, and a score taken against different weights than the answer is not a behaviour-policy
 * probability at all.
 */
export const TraceScore = z.object({
  trace_id: z.string(),
  at: z.number(),
  provider: z.string(),
  model: z.string(),
  /** Token ids of the scored sequence, in order — the prompt with the answer as its last message. */
  token_ids: z.array(z.number()),
  /** Natural-log probability of each token in `token_ids`. The first is null-ish (0) where the model reports none. */
  logprobs: z.array(z.number()),
  /** Index in `token_ids` where the answer begins; everything before it is the prompt. */
  answer_from: z.number().int(),
  /**
   * Index in `token_ids` just past the answer's last token. Not always the end of the sequence: a tool-calling
   * answer is scored with one trailing message after it, because the template renders a call only when the
   * assistant message is not the last one.
   */
  answer_to: z.number().int().optional(),
  /** Sum of `logprobs` over the answer only — the number a preference method actually compares. */
  answer_logprob: z.number(),
  /** True when replaying the request reproduced the stored answer; false means the reconstruction is wrong. */
  reproduced: z.boolean().optional(),
})
export type TraceScore = z.infer<typeof TraceScore>
