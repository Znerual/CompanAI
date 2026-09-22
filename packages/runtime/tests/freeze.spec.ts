/**
 * The freeze end to end: a blocked gate that accepted part of the stage, and what the next rework may do.
 */
import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'

function setup() {
  const { services } = makeServices(async () => ({ text: 'ok' }))
  return services
}

describe('a gate that accepts part of a stage', () => {
  it('freezes what the jury finished with and leaves the rest open', () => {
    const { core, engine } = setup()
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    const stage = core.store.runs.require(run.id).current_stage_id!
    const proc = core.store.processes.require('research-to-product')
    const art = (artefact_type: string, title: string, content: string) => core.publishArtefact({
      run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: stage, kind: 'markdown',
      artefact_type, title, content, created_by: 'scientific',
    } as never)
    const doc = art('design-doc', 'Design (rework 1): claim surface', 'the design')
    art('metrics-table', 'Closing table (rework 1)', 'the numbers')

    const proposal = core.store.proposals.put({ id: 'prop_freeze', run_id: run.id, process_id: proc.id, stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'scientific', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    engine.resolveGate(run.id, proposal.id, 'blocked', 'the table cites a digest that is not there', false, 'scientific', ['fix the table'], ['design-doc'])

    const frozen = core.store.runs.require(run.id).run_context.accepted_deliverables?.[stage] ?? {}
    expect(Object.keys(frozen)).toEqual(['design-doc'])
    expect(frozen['design-doc']).toMatchObject({ artefact_id: doc.id, content_hash: doc.content_hash })
  })

  it('keeps a stage moving when only the frozen half is unchanged', () => {
    const { core, engine } = setup()
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    const stage = core.store.runs.require(run.id).current_stage_id!
    const proc = core.store.processes.require('research-to-product')
    const publish = (artefact_type: string, title: string, content: string) => core.publishArtefact({
      run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: stage, kind: 'markdown',
      artefact_type, title, content, created_by: 'scientific',
    } as never)
    publish('design-doc', 'Design', 'the design')
    publish('metrics-table', 'Table', 'first numbers')

    const propose = (id: string) => core.store.proposals.put({ id, run_id: run.id, process_id: proc.id, stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'scientific', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)

    engine.resolveGate(run.id, propose('prop_a').id, 'blocked', 'table wrong', false, 'scientific', [], ['design-doc'])
    // The rework changes only the open deliverable; the frozen one is untouched, as instructed.
    publish('metrics-table', 'Table (rework 1)', 'second numbers')
    const after = engine.resolveGate(run.id, propose('prop_b').id, 'blocked', 'table still wrong', false, 'scientific', [], ['design-doc'])

    // Not stalled: the fingerprint is taken over what is still in question, and that changed.
    expect(after.state).not.toBe('failed')
    expect(after.run_context.gate_feedback?.[stage]?.length).toBe(2)
  })

  it('stalls when the open deliverable itself did not change', () => {
    const { core, engine } = setup()
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    const stage = core.store.runs.require(run.id).current_stage_id!
    const proc = core.store.processes.require('research-to-product')
    core.publishArtefact({ run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: stage, kind: 'markdown', artefact_type: 'metrics-table', title: 'Table', content: 'same numbers', created_by: 'scientific' } as never)
    const propose = (id: string) => core.store.proposals.put({ id, run_id: run.id, process_id: proc.id, stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'scientific', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    engine.resolveGate(run.id, propose('prop_a').id, 'blocked', 'wrong', false, 'scientific', [], [])
    const after = engine.resolveGate(run.id, propose('prop_b').id, 'blocked', 'still wrong', false, 'scientific', [], [])
    expect(after.state).toBe('failed')
    expect(after.last_error).toContain('the last rework changed nothing')
  })
})

describe('who counts as the author of a gate\'s work', () => {
  it('is whoever did the stage\'s work, not whoever started the run', async () => {
    const { core, engine, decisions } = setup()
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'chairman:company:default' })
    const stage = core.store.runs.require(run.id).current_stage_id!
    const proc = core.store.processes.require('research-to-product')
    core.publishArtefact({ run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: stage, kind: 'markdown', artefact_type: 'design-doc', title: 'Design', content: 'by management', created_by: 'management:p:default' } as never)
    const propose = (id: string) => core.store.proposals.put({ id, run_id: run.id, process_id: proc.id, stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'chairman:company:default', confidence: 0.8, risk: 'medium', payload: { gate: { ...proc.stages[0]!.gate, reviewers: ['chairman'], decided_by: 'jury' } }, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    expect(decisions.authorsOf(propose('prop_who'))).toEqual(['management:p:default'])
    // The one who only filed the run is no author of it; the filer may decide.
    expect(decisions.isAuthor(core.store.proposals.require('prop_who'), 'chairman:company:default')).toBe(false)
    const rec = await decisions.decide('prop_who', 'approved', 'chairman:company:default', 'good')
    expect(rec.outcome).toBe('approved')
  })

  it('still refuses a proposer who did the work', async () => {
    const { core, engine, decisions } = setup()
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'scientific:p:default' })
    const stage = core.store.runs.require(run.id).current_stage_id!
    const proc = core.store.processes.require('research-to-product')
    core.publishArtefact({ run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: stage, kind: 'markdown', artefact_type: 'design-doc', title: 'Design', content: 'by scientific', created_by: 'scientific:p:default' } as never)
    core.store.proposals.put({ id: 'prop_self', run_id: run.id, process_id: proc.id, stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'scientific:p:default', confidence: 0.8, risk: 'medium', payload: { gate: { ...proc.stages[0]!.gate, reviewers: ['scientific'], decided_by: 'jury' } }, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    await expect(decisions.decide('prop_self', 'approved', 'scientific:p:default', 'mine')).rejects.toThrow(/Author≠Reviewer/)
  })
})
