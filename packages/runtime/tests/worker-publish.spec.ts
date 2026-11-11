/**
 * A worker spawned from a step can type what it publishes, under the step's own rules.
 *
 * On the box the worker publish tool took only kind, title, content and lineage. A delegate's deliverable therefore
 * carried no `artefact_type`, could never satisfy the step's expected types, and 103 step runs failed `missing
 * expected artefact types` (Znerual/CompanAI#27).
 */
import { describe, expect, it } from 'vitest'
import { publishArtefactTool } from '../src/worker.ts'
import { makeServices, type Script } from './harness.ts'

const PROC = `
id: worker-probe
version: 1.0.0
display_name: Worker probe
kind: company
auto_execute: false
human_start: true
reflect: false
stages:
  - id: write
    display_name: Write the memo
    owner: management
    metadata: { description: One memo, expected_artefacts: [memo] }
    steps:
      - id: author
        name: Author the memo
        agent_role: scientific
        expected_artefact_types: [design-doc]
    gate: { type: management, decided_by: human, require_artefact: false }
    ends_line: true
`

type Answer = Record<string, unknown>

/**
 * The author step hands each publish in `attempts` to a worker's publish tool, as a delegate would, and submits the
 * ids the worker published. Every tool answer is kept.
 */
function setup(attempts: Record<string, unknown>[]) {
  const answers: Answer[] = []
  const box: { services?: ReturnType<typeof makeServices>['services']; runId?: string } = {}
  const script: Script = async call => {
    if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
    if (!call.spec.label.includes('author')) return { structured: { summary: 'done' } }
    const core = box.services!.core
    const proc = core.store.processes.require('worker-probe')
    const published: string[] = []
    const tool = publishArtefactTool(core, 'scientific:worker:default', { kind: 'run', process_id: proc.id, process_version: proc.version, stage_id: 'write', step_id: 'author', run_id: box.runId! }, published) as unknown as { execute: (a: unknown, e: unknown) => Promise<Answer> }
    for (const a of attempts) answers.push(await tool.execute({ kind: 'markdown', content: 'the work', ...a }, {}))
    return { structured: { summary: 'done', artefact_ids: published } }
  }
  const { services } = makeServices(script)
  box.services = services
  services.engine.registerProcess(PROC, 'test', 'human')
  const run = services.engine.createRun({ process_id: 'worker-probe', initiator: 'human', run_context: { topic: 'x' } })
  box.runId = run.id
  return { ...services, run, answers }
}

const stepRuns = (s: ReturnType<typeof setup>) => s.core.store.stepRuns.list({ run_id: s.run.id }).filter(r => r.step_id === 'author')

describe('a step worker types what it publishes', () => {
  it('a typed delegate deliverable satisfies the step', async () => {
    const s = setup([{ artefact_type: 'design-doc', title: 'Design', template_id: 'none', deviation: 'no template fits' }])
    await s.engine.executeStageNow(s.run.id)
    expect(s.answers[0]!.artefact_type).toBe('design-doc')
    const art = s.core.store.artefacts.require(String(s.answers[0]!.artefact_id))
    expect(art.artefact_type).toBe('design-doc')
    expect(art.tags).toEqual(expect.arrayContaining(['template:none', 'deviation:no template fits']))
    expect(stepRuns(s).map(r => r.error ?? '')).not.toContainEqual(expect.stringMatching(/missing expected artefact types/))
  })

  it('an untyped delegate deliverable still fails the step, as before: a worker claims no type by default', async () => {
    const s = setup([{ title: 'Design' }])
    await s.engine.executeStageNow(s.run.id)
    expect(s.answers[0]!.artefact_type).toBeUndefined()
    expect(stepRuns(s).map(r => r.error ?? '')).toContainEqual(expect.stringMatching(/missing expected artefact types/))
  })

  it('refuses a type the step was not asked for until the worker confirms it', async () => {
    const s = setup([{ artefact_type: 'benchmark-plot', title: 'Plot' }, { artefact_type: 'benchmark-plot', title: 'Plot', confirm_new_type: true }, { artefact_type: 'design-doc', title: 'Design' }])
    await s.engine.executeStageNow(s.run.id)
    expect(String(s.answers[0]!.refused)).toMatch(/benchmark-plot.*not a type this step was asked for/)
    expect(s.answers[1]!.artefact_id).toBeDefined()
    expect(s.answers[2]!.artefact_id).toBeDefined()
  })

  it('cannot publish around a frozen deliverable', async () => {
    const s = setup([{ artefact_type: 'design-doc-rework', title: 'Design, reworked' }])
    const proc = s.core.store.processes.require('worker-probe')
    const proposal = s.core.store.proposals.put({ id: 'prop_frozen', run_id: s.run.id, process_id: proc.id, stage_id: 'write', gate_type: 'management', status: 'pending', proposer: 'management', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    s.core.publishArtefact({ run_id: s.run.id, process_id: proc.id, process_version: proc.version, stage_id: 'write', kind: 'markdown', artefact_type: 'design-doc', title: 'Design', content: 'the design', created_by: 'scientific:worker:default' } as never)
    s.engine.resolveGate(s.run.id, proposal.id, 'blocked', 'say more', false, 'human', ['say more'], ['design-doc'])
    await s.engine.executeStageNow(s.run.id)
    expect(String(s.answers[0]!.refused)).toMatch(/design-doc.*frozen/)
    expect(s.answers[0]!.artefact_id).toBeUndefined()
  })
})
