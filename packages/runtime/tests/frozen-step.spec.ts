/**
 * A step whose whole deliverable the jury already accepted.
 *
 * Freezing and the no-artefact guard used to disagree. The publish tool refuses a frozen type, so a step that owes
 * only that type has nothing it is allowed to publish — and was then failed for publishing nothing, because the
 * guard ran ahead of the type check that knows about freezing.
 */
import { describe, expect, it } from 'vitest'
import { makeServices, type Script } from './harness.ts'

const PROC = `
id: frozen-probe
version: 1.0.0
display_name: Frozen probe
kind: company
auto_execute: false
human_start: true
reflect: false
stages:
  - id: write
    display_name: Write the pair
    owner: management
    metadata: { description: One note each, expected_artefacts: [note] }
    steps:
      - id: author
        name: Author the note
        agent_role: scientific
        expected_artefact_types: [design-doc]
      - id: second
        name: The other half
        agent_role: engineering
        expected_artefact_types: [metrics-table]
    gate: { type: management, decided_by: human, require_artefact: false }
    ends_line: true
`

/** Publishes what the step owes, except where `silent` says the persona publishes nothing at all. */
function script(silent: (label: string) => boolean): Script {
  return async (call, tools) => {
    if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
    if (silent(call.spec.label)) return { structured: { summary: 'nothing left for me to publish' } }
    const publish = tools.get('companai_publish_artefact')
    const type = call.spec.label.includes('/author') ? 'design-doc' : 'metrics-table'
    if (publish) await (publish as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', artefact_type: type, title: `${type} note`, content: 'the work' }, {})
    return { structured: { summary: `done ${call.spec.label}` } }
  }
}

function setup(s: Script) {
  const { services } = makeServices(s)
  services.engine.registerProcess(PROC, 'test', 'human')
  const run = services.engine.createRun({ process_id: 'frozen-probe', initiator: 'human', run_context: { topic: 'x' } })
  return { ...services, run }
}

describe('a step that owes only what the jury froze', () => {
  it('is done when it publishes nothing, because there is nothing it may publish', async () => {
    const { core, engine, run } = setup(script(l => l.includes('/author')))
    // The gate accepted the design-doc and sent the rest back, so `author` owes only a frozen type.
    const proc = core.store.processes.require('frozen-probe')
    const proposal = core.store.proposals.put({ id: 'prop_frozen', run_id: run.id, process_id: proc.id, stage_id: 'write', gate_type: 'management', status: 'pending', proposer: 'management', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    core.publishArtefact({ run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: 'write', kind: 'markdown', artefact_type: 'design-doc', title: 'Design', content: 'the design', created_by: 'scientific:frozen:default' } as never)
    engine.resolveGate(run.id, proposal.id, 'blocked', 'the table is missing', false, 'human', ['add the table'], ['design-doc'])

    const stageRun = await engine.executeStageNow(run.id)
    const steps = core.store.stepRuns.list({ stage_run_id: stageRun.id })
    const author = steps.find(s => s.step_id === 'author')!
    expect(author.state, 'it published nothing because nothing was left to publish').toBe('done')
    expect(author.error ?? 'none').toBe('none')
  })

  it('is still failed when it owes something that is not frozen and publishes nothing', async () => {
    const { core, engine, run } = setup(script(l => l.includes('/second')))
    const stageRun = await engine.executeStageNow(run.id)
    const second = core.store.stepRuns.list({ stage_run_id: stageRun.id }).find(s => s.step_id === 'second')!
    expect(second.state).toBe('failed')
    expect(second.error).toMatch(/produced no artefact/)
  })
})
