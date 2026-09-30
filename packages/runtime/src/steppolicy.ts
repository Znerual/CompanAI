/**
 * Step policy — when a step is tried again, when a failure counts as progress, when a step runs once more.
 *
 * These are the three decisions the step lifecycle used to interleave inline over shared mutable state, and they
 * are where the bugs were: a transient provider error retried even though the agent had already published, a
 * continuation that ran once more after the run was interrupted, a step failed although the tool set's rows show
 * the work was done. They need no store, no agent and no clock, so they live here as functions over what one run
 * of a step produced, and a table of cases can exercise them without booting the company.
 *
 * Nothing here is an `Attempt`. An Attempt in this company's language is a stage's whole pass at its own work,
 * from its first step to the `Gate` that judged it, and it is what a `Reward` is about — see CONTEXT.md. What
 * these functions judge is one run of one step, which is a `StepOutcome`.
 */

/** Retries of a step whose agent failed on a transient provider error before making any progress. */
export const STEP_TRANSIENT_RETRIES = 2
const STEP_RETRY_DELAY_MS = 3_000

/**
 * Provider-side failures worth one more try: 5xx, a vLLM engine that died, dropped or idle streams, connection resets,
 * malformed-output rejections, and a request the Endpoint did not answer in time.
 *
 * The request timeout belongs here for the same reason the idle timeout does: both say the Endpoint was too slow
 * for this one request, not that the work is wrong. It used to be absent, and the difference was not a policy —
 * `TIMEOUT: pi-ai stream idle timeout` was retried while `TIMEOUT: Request timed out.` was fatal, although both are
 * one slow model. That gap failed 24 reflection runs on 2026-09-13. The harness has already retried the HTTP
 * request by the time this is asked; what a step retry buys is a fresh agent and a shorter context, which is a
 * different remedy.
 *
 * `companai timeout after <n>ms` is deliberately still absent: that clock is the step's own, so a step that used up
 * the time it was given must not silently take it three times over.
 */
export function transientError(message: string): boolean {
  return /SERVER:|server_error|"code":5\d\d|HTTP 5\d\d|\b50[0234]\b|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed|socket hang up|\bTIMEOUT:|request timed out|idle timeout|stream (returned an error|ended|closed)|peg-native|overloaded|rate.?limit|model is unloaded|model (is )?not loaded|no models? loaded|EngineCore encountered an issue|EngineDeadError|400 status code \(no body\)/i.test(message)
}

/** What one run of one step produced, as far as the policy is concerned. Not an `Attempt`: that is a whole stage. */
export interface StepOutcome {
  state: 'running' | 'done' | 'failed' | 'cancelled'
  error?: string
  /** Artefacts this run published. Anything published is progress, so the step is never run again. */
  artefacts: number
  /** Tool calls the agent made. With a tool set watching, activity alone counts as progress. */
  toolCalls: number
}

/** How long to wait before retry `n` (1-based): 3s, 6s. */
export function retryDelayMs(retry: number): number { return STEP_RETRY_DELAY_MS * retry }

/**
 * A request the model could not take because the conversation had grown too long. The prompt itself is not too big —
 * the turn's own tool calls are — so a fresh agent starts from a short context and gets further. Only worth a retry
 * when the run actually worked the tools; a first request that does not fit would only fail again.
 */
export function contextExceeded(message: string): boolean {
  return /CONTEXT_WINDOW_EXCEEDED|context (window|length) exceeded|maximum context length|prompt is too long|too many tokens/i.test(message)
}

/**
 * A transient provider failure that produced nothing is tried again with a fresh agent, up to
 * `STEP_TRANSIENT_RETRIES` times. Having published anything ends it: running the step again would duplicate work.
 */
export function retryStep(outcome: StepOutcome, tries: number, aborted = false): boolean {
  if (aborted || tries > STEP_TRANSIENT_RETRIES) return false
  if (outcome.state !== 'failed' || !outcome.error || outcome.artefacts > 0) return false
  if (contextExceeded(outcome.error)) return outcome.toolCalls > 0
  return transientError(outcome.error)
}

/**
 * A failure after real progress keeps what was done: the tool set's check moved, or the agent worked the tools.
 * Judged only where a tool set can judge it — without a check, a failure is a failure.
 */
export function progressDespiteFailure(outcome: StepOutcome, check: { has: boolean; before: string | undefined; after: string | undefined }): boolean {
  if (outcome.state !== 'failed' || !check.has) return false
  return check.after !== check.before || outcome.toolCalls > 0
}

/**
 * Whether the step runs once more as a continuation: it finished, a tool set still reports work outstanding, and
 * the step's own bound has not been reached.
 */
export function continues(outcome: StepOutcome, opts: { after: string | undefined; n: number; maxContinuations: number; aborted?: boolean }): boolean {
  if (opts.aborted) return false
  return outcome.state === 'done' && !!opts.after && opts.n <= opts.maxContinuations
}

/**
 * The company being torn down, as it reaches a turn that was still running.
 *
 * A turn that asks the harness for an agent while the plugin tree is disposing is told there is no agent factory,
 * or that its scope is gone. Neither says anything about the work: the same stage on the next boot runs normally.
 * They are recognised by their text because they arrive as ordinary errors from inside the harness.
 */
export function shuttingDown(message: string | undefined): boolean {
  return !!message && /no agent factory registered|scope is disposed|\{"kind":"disposed"\}/i.test(message)
}
