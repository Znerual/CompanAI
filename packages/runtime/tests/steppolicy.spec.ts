import { describe, expect, it } from 'vitest'
import * as policy from '../src/steppolicy.ts'

const failed = (error: string, over: Partial<policy.Attempt> = {}): policy.Attempt => ({ state: 'failed', error, artefacts: 0, toolCalls: 0, ...over })
const done = (over: Partial<policy.Attempt> = {}): policy.Attempt => ({ state: 'done', artefacts: 1, toolCalls: 3, ...over })

describe('step policy', () => {
  describe('retrying an attempt', () => {
    it('retries a transient provider failure that produced nothing, twice', () => {
      const a = failed('LM Studio returned HTTP 500')
      expect(policy.retryAttempt(a, 1)).toBe(true)
      expect(policy.retryAttempt(a, 2)).toBe(true)
      expect(policy.retryAttempt(a, 3)).toBe(false)
    })

    it('never repeats an attempt that already published: the work would be duplicated', () => {
      expect(policy.retryAttempt(failed('fetch failed', { artefacts: 1 }), 1)).toBe(false)
    })

    it('leaves a real failure to the human', () => {
      expect(policy.retryAttempt(failed('the artefact contradicts the template'), 1)).toBe(false)
      expect(policy.retryAttempt(done(), 1)).toBe(false)
    })

    it('stops on an interrupt', () => {
      expect(policy.retryAttempt(failed('socket hang up'), 1, true)).toBe(false)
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
