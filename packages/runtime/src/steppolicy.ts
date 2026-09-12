/**
 * Step policy — when an attempt is retried, when a failure counts as progress, when a step runs again.
 *
 * These are the three decisions the step lifecycle used to interleave inline over shared mutable state, and they
 * are where the bugs were: a transient provider error retried even though the agent had already published, a
 * continuation that ran once more after the run was interrupted, a step failed although the tool set's rows show
 * the work was done. They need no store, no agent and no clock, so they live here as functions over what an
 * attempt produced, and a table of cases can exercise them without booting the company.
 */

/** Retries of a step whose agent failed on a transient provider error before making any progress. */
export const STEP_TRANSIENT_RETRIES = 2
const STEP_RETRY_DELAY_MS = 3_000

/** Provider-side failures worth one more try: 5xx, dropped or idle streams, connection resets, malformed-output rejections. */
export function transientError(message: string): boolean {
  return /SERVER:|server_error|"code":5\d\d|HTTP 5\d\d|\b50[0234]\b|ECONNRESET|ECONNREFUSED|EPIPE|fetch failed|socket hang up|idle timeout|stream (returned an error|ended|closed)|peg-native|overloaded|rate.?limit|model is unloaded|model (is )?not loaded|no models? loaded/i.test(message)
}

/** What one attempt produced, as far as the policy is concerned. */
export interface Attempt {
  state: 'running' | 'done' | 'failed' | 'cancelled'
  error?: string
  /** Artefacts this attempt published. Anything published is progress, so the attempt is never repeated. */
  artefacts: number
  /** Tool calls the agent made. With a tool set watching, activity alone counts as progress. */
  toolCalls: number
}

/** How long to wait before attempt `n` (1-based): 3s, 6s. */
export function retryDelayMs(attempt: number): number { return STEP_RETRY_DELAY_MS * attempt }

/**
 * A request the model could not take because the conversation had grown too long. The prompt itself is not too big —
 * the turn's own tool calls are — so a fresh agent starts from a short context and gets further. Only worth a retry
 * when the attempt actually worked the tools; a first request that does not fit would only fail again.
 */
export function contextExceeded(message: string): boolean {
  return /CONTEXT_WINDOW_EXCEEDED|context (window|length) exceeded|maximum context length|prompt is too long|too many tokens/i.test(message)
}

/**
 * A transient provider failure that produced nothing is tried again with a fresh agent, up to
 * `STEP_TRANSIENT_RETRIES` times. Having published anything ends it: repeating the attempt would duplicate work.
 */
export function retryAttempt(attempt: Attempt, tries: number, aborted = false): boolean {
  if (aborted || tries > STEP_TRANSIENT_RETRIES) return false
  if (attempt.state !== 'failed' || !attempt.error || attempt.artefacts > 0) return false
  if (contextExceeded(attempt.error)) return attempt.toolCalls > 0
  return transientError(attempt.error)
}

/**
 * A failure after real progress keeps what was done: the tool set's check moved, or the agent worked the tools.
 * Judged only where a tool set can judge it — without a check, a failure is a failure.
 */
export function progressDespiteFailure(attempt: Attempt, check: { has: boolean; before: string | undefined; after: string | undefined }): boolean {
  if (attempt.state !== 'failed' || !check.has) return false
  return check.after !== check.before || attempt.toolCalls > 0
}

/**
 * Whether the step runs once more as a continuation: it finished, a tool set still reports work outstanding, and
 * the step's own bound has not been reached.
 */
export function continues(attempt: Attempt, opts: { after: string | undefined; n: number; maxContinuations: number; aborted?: boolean }): boolean {
  if (opts.aborted) return false
  return attempt.state === 'done' && !!opts.after && opts.n <= opts.maxContinuations
}
