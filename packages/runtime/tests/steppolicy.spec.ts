import { describe, expect, it } from 'vitest'
import * as policy from '../src/steppolicy.ts'
import { clampCeiling, grantCeiling, wrapUpCeiling } from '../src/agents.ts'

const failed = (error: string, over: Partial<policy.StepOutcome> = {}): policy.StepOutcome => ({ state: 'failed', error, artefacts: 0, toolCalls: 0, ...over })
const done = (over: Partial<policy.StepOutcome> = {}): policy.StepOutcome => ({ state: 'done', artefacts: 1, toolCalls: 3, ...over })

describe('step policy', () => {
  describe('retrying an attempt', () => {
    it('retries a transient provider failure that produced nothing, twice', () => {
      const a = failed('LM Studio returned HTTP 500')
      expect(policy.retryStep(a, 1)).toBe(true)
      expect(policy.retryStep(a, 2)).toBe(true)
      expect(policy.retryStep(a, 3)).toBe(false)
    })

    it('retries a context window blown by the turn\'s own tool calls, on a fresh agent', () => {
      // The prompt fits; the conversation the tool calls grew does not. A new agent starts from a short context.
      const grown = failed('CONTEXT_WINDOW_EXCEEDED: 400 status code (no body)', { toolCalls: 42 })
      expect(policy.retryStep(grown, 1)).toBe(true)
      expect(policy.retryStep(grown, 3)).toBe(false)
      // Nothing was looked up, so the request itself is too big: repeating it changes nothing.
      expect(policy.retryStep(failed('CONTEXT_WINDOW_EXCEEDED: 400 status code (no body)'), 1)).toBe(false)
      expect(policy.retryStep(failed('CONTEXT_WINDOW_EXCEEDED', { toolCalls: 9, artefacts: 1 }), 1)).toBe(false)
    })

    it('retries an Endpoint that did not answer in time, whichever layer noticed', () => {
      // Both of these are one slow model. Only the second used to be retried, and the difference failed 24 runs.
      expect(policy.retryStep(failed('TIMEOUT: Request timed out.'), 1)).toBe(true)
      expect(policy.retryStep(failed('TIMEOUT: pi-ai stream idle timeout after 180000ms'), 1)).toBe(true)
      expect(policy.retryStep(failed('ETIMEDOUT'), 1)).toBe(true)
    })

    it('does not quietly take a step\'s own clock three times over', () => {
      // The step was given 300s and used them. Retrying spends 900s on a bound somebody chose deliberately.
      expect(policy.retryStep(failed('aborted ({"kind":"hook","reason":"companai timeout after 300000ms"})'), 1)).toBe(false)
      expect(policy.retryStep(failed('agent hung: no idle after 630000ms (cancelled)'), 1)).toBe(false)
    })

    it('never repeats an attempt that already published: the work would be duplicated', () => {
      expect(policy.retryStep(failed('fetch failed', { artefacts: 1 }), 1)).toBe(false)
    })

    it('leaves a real failure to the human', () => {
      expect(policy.retryStep(failed('the artefact contradicts the template'), 1)).toBe(false)
      expect(policy.retryStep(done(), 1)).toBe(false)
    })

    it('stops on an interrupt', () => {
      expect(policy.retryStep(failed('socket hang up'), 1, true)).toBe(false)
    })

    it('backs off between attempts', () => {
      expect([policy.retryDelayMs(1), policy.retryDelayMs(2)]).toEqual([3_000, 6_000])
    })
  })

  describe('progress despite a failure', () => {
    it('keeps what was done when the check moved', () => {
      expect(policy.progressDespiteFailure(failed('turn ended without an artefact'), { has: true, before: '3 rows left', after: '1 row left' })).toBe(true)
    })

    it('keeps what was done when the agent worked the tools, even if the check stood still', () => {
      expect(policy.progressDespiteFailure(failed('idle timeout', { toolCalls: 7 }), { has: true, before: '3 rows left', after: '3 rows left' })).toBe(true)
    })

    it('is a failure when nothing moved and no tool was called', () => {
      expect(policy.progressDespiteFailure(failed('idle timeout'), { has: true, before: '3 rows left', after: '3 rows left' })).toBe(false)
    })

    it('is a failure where no tool set can judge it', () => {
      expect(policy.progressDespiteFailure(failed('idle timeout', { toolCalls: 7 }), { has: false, before: undefined, after: undefined })).toBe(false)
    })
  })

  describe('continuing a step', () => {
    it('runs again while a check reports work outstanding, within the step bound', () => {
      expect(policy.continues(done(), { after: '2 rows left', n: 1, maxContinuations: 3 })).toBe(true)
      expect(policy.continues(done(), { after: '2 rows left', n: 3, maxContinuations: 3 })).toBe(true)
      expect(policy.continues(done(), { after: '2 rows left', n: 4, maxContinuations: 3 })).toBe(false)
    })

    it('stops when the check is satisfied, when the attempt failed, and on an interrupt', () => {
      expect(policy.continues(done(), { after: undefined, n: 1, maxContinuations: 3 })).toBe(false)
      expect(policy.continues(failed('nope'), { after: '2 rows left', n: 1, maxContinuations: 3 })).toBe(false)
      expect(policy.continues(done(), { after: '2 rows left', n: 1, maxContinuations: 3, aborted: true })).toBe(false)
    })
  })

  describe('which errors are transient', () => {
    it('reads provider failures as transient and the model’s own words as final', () => {
      for (const m of ['HTTP 503 from upstream', 'ECONNRESET', 'stream ended', 'model is unloaded', 'rate limit exceeded', 'peg-native crash'])
        expect(policy.transientError(m), m).toBe(true)
      for (const m of ['the template requires a risk section', 'author≠reviewer', 'budget exceeded'])
        expect(policy.transientError(m), m).toBe(false)
    })
  })
})

describe('the turn watchdog', () => {
  it('closes the tools with room left for the answer, and stays out of the way when the window is unknown', () => {
    // A 32k window with an 8k answer cap: the tools close at 75% of the 24k that is left.
    expect(wrapUpCeiling(32_768, 8_192, 0.75)).toBe(18_432)
    // A free Endpoint's wide window with the wide answer cap.
    expect(wrapUpCeiling(131_072, 131_072, 0.75), 'no room for an answer: no ceiling to enforce').toBe(0)
    expect(wrapUpCeiling(undefined, 8_192, 0.75), 'an Endpoint that reports no window is not guessed at').toBe(0)
    expect(wrapUpCeiling(0, 8_192, 0.8)).toBe(0)
  })
})

describe('a jury that is still voting', () => {
  it('is presumed in flight for its own clock, or for an hour when it has none', async () => {
    const { juryInflightWindowMs, JURY_INFLIGHT_MS } = await import('../src/decisions.ts')
    expect(juryInflightWindowMs(600_000)).toBe(660_000)
    // With no clock on a juror, the guard cannot be derived from one: a second jury must not be fired over the first.
    expect(juryInflightWindowMs(0)).toBe(JURY_INFLIGHT_MS)
  })
})

describe('the answer ceiling a route will accept', () => {
  it('holds a ceiling to what the model writes in one answer', () => {
    // The console doubled a stage to 2M on a model that writes 32k: every turn came back 400, which reads exactly
    // like a ceiling that is too low. It is held at the model's own maximum instead.
    expect(clampCeiling(2_097_152, { maxTokens: 32_768, contextWindow: 262_144 })).toBe(32_768)
    expect(clampCeiling(8_192, { maxTokens: 32_768, contextWindow: 262_144 })).toBe(8_192)
  })

  it('falls back to the context window, and leaves an unknown model alone', () => {
    expect(clampCeiling(300_000, { contextWindow: 131_072 })).toBe(131_072)
    expect(clampCeiling(300_000, {})).toBe(300_000)
    expect(clampCeiling(300_000)).toBe(300_000)
  })

  it('never goes below what a turn needs to finish a sentence', () => {
    expect(clampCeiling(0, { maxTokens: 32_768 })).toBe(256)
    expect(clampCeiling(-5)).toBe(256)
  })
})

describe('the answer ceiling a persona may raise', () => {
  it('grants up to the limit, never below what it already has, and says when it capped the request', () => {
    expect(grantCeiling(16_000, 8_192, 32_768)).toEqual({ granted: 16_000, capped: false })
    // More than the limit: it gets the limit and is told, so it knows the real number it writes under.
    expect(grantCeiling(200_000, 8_192, 32_768)).toEqual({ granted: 32_768, capped: true })
    // Asking for less than it has changes nothing.
    expect(grantCeiling(4_000, 8_192, 32_768)).toEqual({ granted: 8_192, capped: false })
    // Staffed at the model's own maximum: there is nothing to grant.
    expect(grantCeiling(64_000, 32_768, 32_768)).toEqual({ granted: 32_768, capped: true })
  })
})

describe('the company being torn down', () => {
  it('is recognised wherever the harness phrases it', () => {
    expect(policy.shuttingDown('no agent factory registered (load an agent-loop plugin)')).toBe(true)
    expect(policy.shuttingDown('agent initiator scope is disposed')).toBe(true)
    expect(policy.shuttingDown('aborted ({"kind":"disposed"})')).toBe(true)
  })

  it('is not confused with the work going wrong', () => {
    expect(policy.shuttingDown('TIMEOUT: Request timed out.')).toBe(false)
    expect(policy.shuttingDown('step produced no artefact')).toBe(false)
    expect(policy.shuttingDown(undefined)).toBe(false)
  })
})
