import { describe, expect, it } from 'vitest'
import * as read from '../src/readmodels.ts'
import { escalateMarked } from '../src/runcontext.ts'
import type { OpenQuestion } from '../src/runcontext.ts'
import type { ProcessRun } from '@companai/domain'

const run = (over: Partial<ProcessRun> = {}): ProcessRun => ({
  id: 'run_1', process_id: 'research-to-product', process_version: '1.0', state: 'running',
  completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: 1, updated_at: 1, ...over,
})
const q = (over: Partial<OpenQuestion> = {}): OpenQuestion => ({ id: 'q_1', text: 'Which segment?', stage_id: 'discover', step_id: 'interview', actor: 'engineering:p:default', asked_at: 1, ...over })
const art = (id: string, title: string, created_at: number) => ({ id, title, created_at })

describe('read models', () => {
  describe('run flags', () => {
    it('separates working from finished, so a failed run is neither', () => {
      expect(read.runFlags(run({ state: 'executing' }))).toMatchObject({ active: true, finished: false })
      expect(read.runFlags(run({ state: 'completed' }))).toMatchObject({ active: false, finished: true })
      expect(read.runFlags(run({ state: 'aborted' }))).toMatchObject({ active: false, finished: true })
      expect(read.runFlags(run({ state: 'failed' }))).toMatchObject({ active: false, finished: false })
      expect(read.runFlags(run({ state: 'blocked_budget' }))).toMatchObject({ active: false, finished: false })
    })

    it('reads housekeeping from either shape a spawning process uses', () => {
      expect(read.runFlags(run({ run_context: { source_run_id: 'run_parent' } }))).toMatchObject({ housekeeping: true, parent_run_id: 'run_parent' })
      expect(read.runFlags(run({ run_context: { source: { run_id: 'run_parent' } } }))).toMatchObject({ housekeeping: true, parent_run_id: 'run_parent' })
      expect(read.runFlags(run())).toMatchObject({ housekeeping: false })
    })

    it('never calls a run its own parent', () => {
      expect(read.parentRunId(run({ run_context: { source_run_id: 'run_1' } }))).toBeUndefined()
    })

    it('carries the topic so a heading needs no digging in the context', () => {
      expect(read.runFlags(run({ run_context: { topic: 'a first slice' } })).topic).toBe('a first slice')
      expect(read.runFlags(run()).topic).toBeUndefined()
    })
  })

  describe('question buckets', () => {
    it('puts an escalated, unanswered, unforwarded question in front of the human and nowhere else', () => {
      const b = read.questionBuckets([q({ escalated_at: 5 })])
      expect(b.open).toHaveLength(1)
      expect([b.forwarded, b.triage, b.done].map(x => x.length)).toEqual([0, 0, 0])
    })

    it('leaves a question that is still in triage out of the human’s bucket', () => {
      const b = read.questionBuckets([q()])
      expect(b.triage).toHaveLength(1)
      expect(b.open).toHaveLength(0)
    })

    it('follows a forwarded question, and takes it back when the colleague declined', () => {
      expect(read.questionBuckets([q({ escalated_at: 5, forwarded_to: 'management:p:default' })]).forwarded).toHaveLength(1)
      const back = read.questionBuckets([q({ escalated_at: 5, forwarded_to: 'management:p:default', forward_declined: 'not my call' })])
      expect(back.open).toHaveLength(1)
      expect(back.forwarded).toHaveLength(0)
    })

    it('treats a question written before triage existed as the human’s', () => {
      expect(read.questionBuckets([q({ id: 'legacy_0', asked_at: 0 })]).open).toHaveLength(1)
    })

    it('does not let an empty answer settle a question', () => {
      const b = read.questionBuckets([q({ escalated_at: 5, answer: '' })])
      expect(b.done).toHaveLength(0)
      expect(b.open).toHaveLength(1)
      expect(read.questionBuckets([q({ escalated_at: 5, answer: 'the enterprise segment' })]).done).toHaveLength(1)
    })

    it('settles a dismissed question without an answer', () => {
      const b = read.questionBuckets([q({ escalated_at: 5, dismissed_at: 9 }), q({ id: 'q_2', dismissed_at: 9 })])
      expect(b.done).toHaveLength(2)
      expect([b.open, b.forwarded, b.triage].map(x => x.length)).toEqual([0, 0, 0])
    })
  })

  describe('escalating marked questions', () => {
    it('lets a mark win over an answer a triage seat gave, keeping that answer as the company view', () => {
      const answered = q({ answer: 'the half the company owns', answered_by: 'management:p:default', answered_at: 3 })
      const { questions, escalated } = escalateMarked([answered, q({ id: 'q_2' })], { q_1: 'scientific: only the human can fund this' }, 10)
      expect(escalated).toEqual(['q_1'])
      expect(questions[0]).toMatchObject({ escalated_at: 10, escalation_reason: 'scientific: only the human can fund this', company_answer: 'the half the company owns', company_answered_by: 'management:p:default', company_answered_at: 3 })
      expect(questions[0]!.answer).toBeUndefined()
      expect(read.waitsForHuman(questions[0]!)).toBe(true)
      expect(questions[1]).toEqual(q({ id: 'q_2' }))
    })

    it('leaves alone what the human answered or dismissed and what was escalated before', () => {
      const qs = [q({ answer: 'yes', answered_by: 'human:ruzickal' }), q({ id: 'q_2', dismissed_at: 4 }), q({ id: 'q_3', escalated_at: 2, escalation_reason: 'first' })]
      const { questions, escalated } = escalateMarked(qs, { q_1: 'x', q_2: 'x', q_3: 'again' }, 10)
      expect(escalated).toEqual([])
      expect(questions).toEqual(qs)
    })
  })

  describe('artefact versions', () => {
    it('groups the reworks of one deliverable and names the current version', () => {
      const groups = read.artefactVersions([art('a1', 'Problem canvas', 1), art('a2', 'Problem canvas (rework 2)', 3), art('a3', 'Risk table', 2)])
      expect(groups.map(g => g.current.id)).toEqual(['a2', 'a3'])
      expect(groups[0]!.superseded.map(a => a.id)).toEqual(['a1'])
      expect(groups[0]!.title_key).toBe('problem canvas')
    })

    it('orders deliverables by their newest version', () => {
      const groups = read.artefactVersions([art('a1', 'Older', 1), art('a2', 'Newer', 9)])
      expect(groups.map(g => g.current.id)).toEqual(['a2', 'a1'])
    })

    it('keeps only the current version per deliverable', () => {
      expect(read.latestPerTitle([art('a1', 'Canvas', 1), art('a2', 'Canvas — updated', 5)]).map(a => a.id)).toEqual(['a2'])
    })
  })

  describe('stage views', () => {
    const artefacts = [
      { id: 'art_1', stage_id: 'discover', title: 'Canvas', created_at: 1 },
      { id: 'art_2', stage_id: 'discover', title: 'From a meeting', created_at: 2, meeting_id: 'meet_1' },
      { id: 'art_3', stage_id: 'decide', title: 'Decision memo', created_at: 3 },
    ] as never
    const stageRuns = [{ id: 'stg_1', stage_id: 'discover' }, { id: 'stg_2', stage_id: 'decide' }] as never
    const stepRuns = [{ id: 'stp_1', stage_run_id: 'stg_1' }, { id: 'stp_2', stage_run_id: 'stg_2' }] as never
    const proposals = [{ id: 'prop_1', stage_id: 'decide' }, { id: 'prop_2', stage_id: 'decide' }] as never

    it('slices artefacts and step runs per stage, and keeps a meeting’s artefact out of the stage', () => {
      const v = read.stageViews({ run: run({ current_stage_id: 'discover' }), stageIds: ['discover', 'decide'], artefacts, stageRuns, stepRuns, proposals })
      expect(v.discover!.artefact_ids).toEqual(['art_1'])
      expect(v.discover!.step_run_ids).toEqual(['stp_1'])
      expect(v.decide!.artefact_ids).toEqual(['art_3'])
    })

    it('opens the latest proposal of a stage', () => {
      const v = read.stageViews({ run: run(), stageIds: ['decide'], artefacts, stageRuns, stepRuns, proposals })
      expect(v.decide!.proposal_id).toBe('prop_2')
    })

    it('says where each stage stands in the words the console shows', () => {
      expect(read.stageSummary(run({ current_stage_id: 'discover', state: 'waiting_gate' }), 'discover', 2)).toBe('Waiting for the gate decision.')
      expect(read.stageSummary(run({ current_stage_id: 'discover', state: 'executing' }), 'discover', 0)).toBe('Specialist agents are working on this stage.')
      expect(read.stageSummary(run({ current_stage_id: 'discover' }), 'discover', 0)).toBe('Ready to execute.')
      expect(read.stageSummary(run({ current_stage_id: 'discover' }), 'discover', 2)).toBe('Artefacts are ready; propose the gate when satisfied.')
      expect(read.stageSummary(run({ current_stage_id: 'decide', completed_stages: ['discover'] }), 'discover', 1)).toBe('Completed.')
      expect(read.stageSummary(run({ current_stage_id: 'discover' }), 'decide', 0)).toBe('Not started yet.')
      expect(read.stageSummary(run({ current_stage_id: 'discover', state: 'failed', last_error: 'provider down' }), 'discover', 0)).toBe('provider down')
    })
  })
})

describe('what a stage wrote, and what it spent', () => {
  const step = (over: Record<string, unknown> = {}) => ({
    id: 'stp_1', stage_run_id: 'stg_1', run_id: 'run_1', step_id: 'review', actor: 'engineering:p:default', state: 'done',
    artefact_ids: [], cost_usd: 0, input_tokens: 1000, output_tokens: 500, tool_calls: 0, tools_used: {}, started_at: 1, ...over,
  }) as never

  it('measures the longest answer against the ceiling the turns ran under', () => {
    const t = read.stageTokens([step({ output_tokens: 500, max_tokens: 8192 }), step({ output_tokens: 3000, max_tokens: 8192 })])
    expect(t).toMatchObject({ max_tokens: 8192, peak_output_tokens: 3000, truncated: false })
    expect(t.total_tokens, 'in and out, over every turn of the stage').toBe(5500)
  })

  it('says when a turn was cut off at the ceiling', () => {
    expect(read.stageTokens([step({ output_tokens: 8266, max_tokens: 8192, truncated: true, state: 'failed' })]).truncated).toBe(true)
  })

  it('carries the stage split and what the stage spent against it', () => {
    const t = read.stageTokens([step({ output_tokens: 500, max_tokens: 32_768 })], { used_tokens: 40_000, cap_tokens: 100_000 })
    expect(t).toMatchObject({ max_tokens: 32_768, usage_tokens: 40_000, usage_cap_tokens: 100_000 })
    // No split: the stage draws on the run, and there is no second bar to draw.
    expect(read.stageTokens([step({})], { used_tokens: 1500 })).not.toHaveProperty('usage_cap_tokens')
  })

  it('has nothing to show for a stage that never ran', () => {
    expect(read.stageTokens([step({ max_tokens: 8192 })]).max_tokens).toBe(8192)
    expect(read.stageTokens([]).max_tokens, 'a stage that never ran has nothing to show').toBeNull()
  })
})
