/**
 * Partial acceptance at a gate, and the identity that makes it possible.
 *
 * From a real run: stage `design` blocked 23 times, 52 artefacts, every one of them a new title — "Re-issued
 * closing table (rework 1)", "(rework 2)", "Design (rework 1, closing): claim surface corrected". Nothing could
 * be frozen because nothing could be recognised as a second version of the same thing.
 */
import { describe, expect, it } from 'vitest'
import { JuryVote, acceptedDeliverables, artefactTitleKey, deliverableFamily, deliverableKey, sameDeliverable, stageFingerprint } from '../src/index.ts'

const vote = (over: Partial<ReturnType<typeof JuryVote.parse>> & { role: string }) =>
  JuryVote.parse({ vote: 'approve', rationale: 'r', ...over })

describe('deliverableKey', () => {
  it('is the artefact type, so a new title is still the same deliverable', () => {
    const a = { artefact_type: 'metrics-table', title: 'Re-issued closing table (rework 1): prints 36-316 paired' }
    const b = { artefact_type: 'metrics-table', title: 'Re-issued closing table (rework 2): precedence restated' }
    expect(deliverableKey(a)).toBe('metrics-table')
    expect(deliverableKey(a)).toBe(deliverableKey(b))
  })

  it('falls back to the title when a step declared no type', () => {
    expect(deliverableKey({ title: 'Experiment design — rework 2' })).toBe(artefactTitleKey('Experiment design — rework 2'))
    // And this is the case that failed in the real run: the marker is mid-title, so the fallback cannot save it.
    expect(deliverableKey({ title: 'Design (rework 1, closing): claim surface corrected' }))
      .not.toBe(deliverableKey({ title: 'Design (rework 2, closing): claim surface corrected' }))
  })
})

describe('deliverableFamily', () => {
  it('reads the same type through spelling, case and separators', () => {
    for (const v of ['implementation-note', 'implementation_note', 'Implementation note', ' IMPLEMENTATION-NOTE ']) expect(deliverableFamily(v)).toBe('implementation-note')
  })

  it('reads a variant suffix as the type it varies: the dodge that got past the freeze on the box', () => {
    for (const v of ['implementation-note-rework', 'implementation-note-v2', 'implementation-note-final', 'implementation-note-revised', 'implementation-note-updated', 'implementation-note-new', 'implementation-note-rework-2', 'implementation-note-rework-v2']) {
      expect(deliverableFamily(v), v).toBe('implementation-note')
      expect(sameDeliverable(v, 'implementation-note'), v).toBe(true)
    }
  })

  it('does not fold a different type into a frozen one', () => {
    expect(sameDeliverable('implementation-note', 'implementation-plan')).toBe(false)
    expect(sameDeliverable('metrics-table', 'metrics')).toBe(false)
    expect(sameDeliverable('v2-analysis', 'analysis')).toBe(false)
    expect(sameDeliverable('experiment-1', 'experiment-2'), 'a bare number is a name, not a variant').toBe(false)
  })
})

describe('stageFingerprint', () => {
  it('sees a republished deliverable as the same one with different bytes', () => {
    const one = [{ title: 'Closing table (rework 1)', artefact_type: 'metrics-table', content_hash: 'aaa', step_id: 's', tags: [] }]
    const two = [{ title: 'Closing table (rework 2)', artefact_type: 'metrics-table', content_hash: 'bbb', step_id: 's', tags: [] }]
    const same = [{ title: 'Closing table (rework 3)', artefact_type: 'metrics-table', content_hash: 'aaa', step_id: 's', tags: [] }]
    expect(stageFingerprint(one)).not.toBe(stageFingerprint(two))
    // Same type, same bytes, new prose title: the stall check must call that unchanged, and used to not.
    expect(stageFingerprint(one)).toBe(stageFingerprint(same))
  })
})

describe('acceptedDeliverables', () => {
  it('freezes what every juror accepted, including from a juror who blocked', () => {
    const votes = [
      vote({ role: 'scientific', vote: 'block', accept: ['design-doc'] }),
      vote({ role: 'engineering', vote: 'approve', accept: ['design-doc', 'metrics-table'] }),
    ]
    // The design doc is done for both; the table is what the block is about, so it stays open.
    expect(acceptedDeliverables(votes)).toEqual(['design-doc'])
  })

  it('freezes nothing a juror left off its list', () => {
    const votes = [
      vote({ role: 'scientific', vote: 'block', accept: [] }),
      vote({ role: 'engineering', vote: 'approve', accept: ['design-doc'] }),
    ]
    expect(acceptedDeliverables(votes)).toEqual([])
  })

  it('ignores an abstaining juror rather than letting silence hold a deliverable open', () => {
    const votes = [
      vote({ role: 'scientific', vote: 'block', accept: ['design-doc'] }),
      vote({ role: 'secretary', vote: 'abstain', accept: [] }),
    ]
    expect(acceptedDeliverables(votes)).toEqual(['design-doc'])
  })

  it('freezes nothing when nobody voted substantively', () => {
    expect(acceptedDeliverables([vote({ role: 'scientific', vote: 'abstain', accept: ['x'] })])).toEqual([])
  })
})
