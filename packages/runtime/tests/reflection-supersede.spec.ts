/**
 * One reflection per stage: a newer gate decision replaces the reflection still queued for an older one.
 *
 * A stage that was blocked, reworked and decided again queued a reflection at every decision, and the idle scheduler
 * starts the oldest first. On the box 21 of 97 reflections in a week reflected on a decision a newer one had already
 * replaced, with a brief written before the newer artefacts existed.
 */
import { describe, expect, it } from 'vitest'
import { newId, type DecisionRecord, type ProcessRun, type Proposal } from '@companai/domain'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'

function setup(): { core: Companai; services: ReturnType<typeof makeServices>['services']; run: ProcessRun } {
  const { services } = makeServices(async () => ({ text: 'ok' }))
  const core = services.core
  const now = Date.now()
  const run = core.store.runs.put({ id: newId('run'), process_id: 'experiment-series', process_version: '1.1.0', state: 'running', current_stage_id: 'pilot', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: 'drones', created_at: now, updated_at: now } as never)
  const stageRun = core.store.stageRuns.put({ id: newId('stg'), run_id: run.id, stage_id: 'pilot', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 1.5, started_at: now - 600_000, ended_at: now } as never)
  core.store.stepRuns.put({ id: newId('stp'), stage_run_id: stageRun.id, run_id: run.id, step_id: 'train', actor: 'engineering:drones:default', state: 'done', artefact_ids: [], cost_usd: 1.5, input_tokens: 10, output_tokens: 10, tool_calls: 2, tools_used: {}, tool_errors: 0, tools_failed: {}, tool_refusals: 0, started_at: now - 600_000, summary: 'trained the candidates' } as never)
  return { core, services, run }
}

function gate(core: Companai, run: ProcessRun, stageId: string, outcome: 'blocked' | 'approved', reason: string): { proposal: Proposal; record: DecisionRecord } {
  const now = Date.now()
  const proposal = core.store.proposals.put({ id: newId('prop'), run_id: run.id, process_id: run.process_id, stage_id: stageId, gate_type: 'peer_review', status: outcome, proposer: 'engineering:drones:default', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: now + 10_000, created_at: now, updated_at: now, jury: { votes: [{ role: 'secretary', vote: outcome === 'blocked' ? 'block' : 'approve', rationale: `secretary says ${reason}`, confidence: 0.9, missing: [] }], synthesis: { recommendation: outcome === 'blocked' ? 'block' : 'approve', tallies: { approve: 0, reject: 0, needs_discussion: 0, abstain: 0, block: 0 }, rationale: reason }, ran_at: now } } as never)
  const record = core.store.decisions.append({ proposal_id: proposal.id, run_id: run.id, process_id: run.process_id, stage_id: stageId, outcome, decided_by: 'management:drones:default', reason, delta: [] })
  return { proposal, record }
}

const reflect = (core: Companai, run: ProcessRun, stageId: string, outcome: 'blocked' | 'approved', reason: string) => { const g = gate(core, run, stageId, outcome, reason); return core.memory.reflectOnGate(g.proposal, g.record)! }
const topic = (r: ProcessRun) => String((r.run_context as { topic?: string }).topic)

describe('a newer gate decision on the same stage', () => {
  it('withdraws the reflection still queued for the older one and carries its decision into the new brief', () => {
    const { core, services, run } = setup()
    const first = reflect(core, run, 'pilot', 'blocked', 'the floor is not met')
    const second = reflect(core, run, 'pilot', 'blocked', 'the chart omits the carrier')
    const third = reflect(core, run, 'pilot', 'approved', 'the numbers hold')

    expect(core.store.runs.require(first.id).state).toBe('aborted')
    expect(core.store.runs.require(second.id).state).toBe('aborted')
    expect(core.store.runs.require(first.id).last_error).toMatch(new RegExp(`superseded by ${second.id}`))
    expect(services.engine.deferredRuns().map(r => r.id)).toEqual([third.id])

    const text = topic(core.store.runs.require(third.id))
    expect(text).toContain('## Earlier decisions on this stage')
    // Both earlier decisions, oldest first, with their reasons and jury: the second carried the first forward.
    expect(text.indexOf('the floor is not met')).toBeGreaterThan(-1)
    expect(text.indexOf('the floor is not met')).toBeLessThan(text.indexOf('the chart omits the carrier'))
    expect(text).toContain('secretary: block — secretary says the floor is not met')
    expect((core.store.runs.require(third.id).run_context as { mode?: string }).mode).toBe('full')
  })

  it('leaves a reflection that already started, and one about another stage', () => {
    const { core, services, run } = setup()
    const other = reflect(core, run, 'full-run', 'blocked', 'another stage')
    const started = reflect(core, run, 'pilot', 'blocked', 'the floor is not met')
    services.engine.startDeferred(started.id, 'test')
    const newest = reflect(core, run, 'pilot', 'approved', 'the numbers hold')

    expect(core.store.runs.require(other.id).state).toBe('running')
    expect(core.store.runs.require(started.id).state).not.toBe('aborted')
    expect(topic(core.store.runs.require(newest.id))).not.toContain('Earlier decisions')
    expect(services.engine.deferredRuns().map(r => r.id).sort()).toEqual([other.id, newest.id].sort())
  })
})
