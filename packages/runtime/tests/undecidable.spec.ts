/**
 * "The company gave up on this gate once" is not "forever".
 *
 * `autonomy_undecidable` stops the box retrying a gate every tick (390 identical audit rows in one afternoon), which
 * is right. But on the box a gate marked undecidable under a rule since fixed stayed skipped after the fix, because
 * nothing ever cleared the mark (issue #24). A person acting on the run, or a new jury round, are reasons to try again.
 */
import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'
import { inbox } from '../src/api.ts'
import type { Proposal } from '@companai/domain'

function setup() {
  const { services } = makeServices(async () => ({ text: '' }))
  const { core, engine, decisions, meetings } = services
  const now = Date.now()
  core.store.runs.put({ id: 'run_u', process_id: 'research-to-product', process_version: '1.0', state: 'failed', last_error: 'boom', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, current_stage_id: 'discover', created_at: now, updated_at: now } as never)
  const flagged = (id: string): Proposal => core.store.proposals.put({ id, run_id: 'run_u', process_id: 'research-to-product', stage_id: 'discover', gate_type: 'management', status: 'pending', proposer: 'management', confidence: 0.8, risk: 'medium', payload: { gate: { decided_by: 'jury' }, stage_display: 'Discover', autonomy_undecidable: { at: now - 60_000, why: 'the only authority left wrote this' } }, jury: { votes: [{ role: 'management', vote: 'abstain', rationale: 'no', finding: '', evidence: [], fix: '', accept: [], missing: [], confidence: 0.5 }], synthesis: { recommendation: 'needs_discussion', tallies: { approve: 0, reject: 0, needs_discussion: 0, abstain: 1, block: 0 }, rationale: 'nobody could judge it' }, ran_at: now }, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: now + 10_000, created_at: now, updated_at: now } as never)
  return { core, engine, decisions, meetings, flagged }
}

describe('a gate the company gave up on', () => {
  it('is reconsidered when a person resumes its run', () => {
    const { core, engine, flagged } = setup()
    flagged('prop_u')
    engine.resume('run_u', 'human')
    expect(core.store.proposals.require('prop_u').payload.autonomy_undecidable).toBeUndefined()
    expect(core.store.audit.list({ type: 'autonomy/gate-reconsidered' })).toHaveLength(1)
  })

  it('is reconsidered by name, once, and only while it is pending', () => {
    const { core, decisions, flagged } = setup()
    flagged('prop_v')
    expect(decisions.reconsiderUndecidable({ proposal_id: 'prop_v' }, 'a new jury round')).toEqual(['prop_v'])
    expect(decisions.reconsiderUndecidable({ proposal_id: 'prop_v' }, 'again'), 'nothing left to clear').toEqual([])
    core.store.proposals.put({ ...flagged('prop_w'), status: 'approved' } as never)
    expect(decisions.reconsiderUndecidable({ run_id: 'run_u' }, 'resume'), 'a decided gate is not touched').toEqual([])
  })

  it('tells the person in the inbox why autonomy is not touching the gate', () => {
    const { core, engine, decisions, meetings, flagged } = setup()
    flagged('prop_x')
    const item = inbox(core, engine, decisions, meetings).find(i => i.id === 'decide:prop_x')!
    expect(item.summary).toMatch(/could not decide it itself.*the only authority left wrote this/)
    expect(item.summary).toMatch(/resume|jury round/)
  })
})
