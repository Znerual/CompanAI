/**
 * What a reflection is shown about the search its stage ran.
 *
 * A reflection used to see the steps, the artefacts and the jury — what happened — and nothing about what else was
 * on the table, so a persona wrote down impressions because impressions were all it had. The tree holds the rest,
 * losers included, which is the difference between "we should try smaller inputs" and a number.
 */
import { describe, expect, it } from 'vitest'
import { newId, type DecisionRecord, type ProcessRun, type Proposal } from '@companai/domain'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'

function setup(): { core: Companai; run: ProcessRun; stageRunId: string } {
  const { services } = makeServices(async () => ({ text: 'ok' }))
  const core = services.core
  const now = Date.now()
  const run = core.store.runs.put({ id: newId('run'), process_id: 'experiment-series', process_version: '1.1.0', state: 'running', current_stage_id: 'pilot', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: 'drones', created_at: now, updated_at: now } as never)
  const stageRun = core.store.stageRuns.put({ id: newId('stg'), run_id: run.id, stage_id: 'pilot', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 1.5, started_at: now - 600_000, ended_at: now } as never)
  core.store.stepRuns.put({ id: newId('stp'), stage_run_id: stageRun.id, run_id: run.id, step_id: 'train', actor: 'engineering:drones:default', state: 'done', artefact_ids: [], cost_usd: 1.5, input_tokens: 10, output_tokens: 10, tool_calls: 2, tools_used: {}, tool_errors: 0, tools_failed: {}, tool_refusals: 0, started_at: now - 600_000, summary: 'trained the candidates' } as never)
  return { core, run, stageRunId: stageRun.id }
}

function gate(core: Companai, run: ProcessRun): { proposal: Proposal; record: DecisionRecord } {
  const now = Date.now()
  const proposal = core.store.proposals.put({ id: newId('prop'), run_id: run.id, process_id: run.process_id, stage_id: 'pilot', gate_type: 'peer_review', status: 'approved', proposer: 'engineering:drones:default', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: now + 10_000, created_at: now, updated_at: now } as never)
  const record = core.store.decisions.append({ proposal_id: proposal.id, run_id: run.id, process_id: run.process_id, stage_id: 'pilot', outcome: 'approved', decided_by: 'scientific:drones:default', reason: 'the numbers hold', delta: [] })
  return { proposal, record }
}

/** The brief the reflection run was created with. */
function brief(core: Companai, run: ProcessRun): string {
  const reflections = core.store.runs.list({}).filter(r => (r.run_context as { source?: { run_id?: string } }).source?.run_id === run.id)
  return String((reflections[0]!.run_context as { topic?: string }).topic ?? '')
}

describe('a reflection on a stage that searched', () => {
  it('is shown every candidate, including the ones nobody kept', () => {
    const { core, run, stageRunId } = setup()
    const tree = core.search.open({ question: 'detector config at 120 m', metric: 'map50_95', direction: 'max', project_id: 'drones', run_id: run.id })
    const [root] = core.search.propose(tree.id, undefined, [{ move: 'baseline yolov8s @ 640' }], { run, actor: 'engineering' })
    const kids = core.search.propose(tree.id, root!.id, [{ move: 'resolution 640 -> 1280' }, { move: 'swap assigner to simota' }], { run, actor: 'engineering' })
    core.search.start(root!.id); core.search.settle(root!.id, 'scored', { score: 0.41, cost: { gpu_ms: 3_600_000, evaluations: 1 }, actor: 'engineering' })
    core.search.start(kids[0]!.id); core.search.settle(kids[0]!.id, 'abandoned', { reason: 'below its sibling by generation 2', cost: { gpu_ms: 7_200_000, evaluations: 1 }, actor: 'engineering' })
    core.search.start(kids[1]!.id); core.search.settle(kids[1]!.id, 'scored', { score: 0.47, cost: { gpu_ms: 3_600_000, evaluations: 1 }, actor: 'engineering' })

    const { proposal, record } = gate(core, run)
    expect(core.memory.reflectOnGate(proposal, record)).toBeDefined()
    const text = brief(core, run)

    expect(text, 'the question the search was asking').toContain('detector config at 120 m')
    expect(text).toContain('map50_95')
    // The winner, and — the point of recording a tree at all — the branch that lost and what it cost.
    expect(text).toContain('swap assigner to simota')
    expect(text).toContain('resolution 640 -> 1280')
    expect(text).toContain('below its sibling by generation 2')
    expect(text, 'an abandoned branch is only judgeable against what it spent').toMatch(/120 GPU-min/)
    expect(text).toContain('2 scored, 1 abandoned, 0 failed')
  })

  it('carries what a candidate reported before it had a score', () => {
    const { core, run, stageRunId } = setup()
    const tree = core.search.open({ question: 'q', metric: 'map50_95', direction: 'max', run_id: run.id })
    const [node] = core.search.propose(tree.id, undefined, [{ move: 'batch 64' }], { run, actor: 'engineering' })
    core.search.start(node!.id)
    core.search.signal(node!.id, { kind: 'diagnostic', text: 'CUDA out of memory at batch 64' })
    core.search.settle(node!.id, 'failed', { cost: { gpu_ms: 600_000, evaluations: 1 }, actor: 'engineering' })

    const { proposal, record } = gate(core, run)
    core.memory.reflectOnGate(proposal, record)
    expect(brief(core, run), 'gone once the score exists, so the reflection is where it is read').toContain('CUDA out of memory at batch 64')
  })

  it('says nothing about searching when the stage searched nothing', () => {
    const { core, run } = setup()
    const { proposal, record } = gate(core, run)
    core.memory.reflectOnGate(proposal, record)
    expect(brief(core, run)).not.toContain('What the search tried')
  })
})
