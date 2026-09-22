/**
 * The freeze holds against a renamed type, and a type nobody declared is published only on purpose.
 *
 * On the box the jury froze `implementation-note`, the publish tool refused that type, and the persona published an
 * `implementation-note-rework` instead — accepted, and the jury was shown a second copy of what it had already
 * accepted (issue #25).
 */
import { describe, expect, it } from 'vitest'
import { makeServices, type Script } from './harness.ts'

const PROC = `
id: freeze-probe
version: 1.0.0
display_name: Freeze probe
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
    gate: { type: management, decided_by: human, require_artefact: false }
    ends_line: true
`

type Publish = (a: Record<string, unknown>) => Promise<Record<string, unknown>>

/** The author publishes whatever `attempts` says, in order, and hands back every tool answer. */
function setup(attempts: Record<string, unknown>[]) {
  const answers: Record<string, unknown>[] = []
  const script: Script = async (call, tools) => {
    if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
    const publish = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<Record<string, unknown>> } | undefined
    if (publish) for (const a of attempts) answers.push(await publish.execute({ kind: 'markdown', content: 'the work', ...a }, {}))
    return { structured: { summary: 'done' } }
  }
  const { services } = makeServices(script)
  services.engine.registerProcess(PROC, 'test', 'human')
  const run = services.engine.createRun({ process_id: 'freeze-probe', initiator: 'human', run_context: { topic: 'x' } })
  return { ...services, run, answers }
}

function freezeDesignDoc(s: ReturnType<typeof setup>) {
  const proc = s.core.store.processes.require('freeze-probe')
  const proposal = s.core.store.proposals.put({ id: 'prop_frozen', run_id: s.run.id, process_id: proc.id, stage_id: 'write', gate_type: 'management', status: 'pending', proposer: 'management', confidence: 0.8, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
  s.core.publishArtefact({ run_id: s.run.id, process_id: proc.id, process_version: proc.version, stage_id: 'write', kind: 'markdown', artefact_type: 'design-doc', title: 'Design', content: 'the design', created_by: 'scientific:frozen:default' } as never)
  s.engine.resolveGate(s.run.id, proposal.id, 'blocked', 'say more', false, 'human', ['say more'], ['design-doc'])
}

describe('the freeze holds against a renamed type', () => {
  it('refuses a variant of the frozen type as the frozen type', async () => {
    const s = setup([{ artefact_type: 'design-doc-rework', title: 'Design, reworked' }, { artefact_type: 'Design Doc v2', title: 'Design again' }])
    freezeDesignDoc(s)
    await s.engine.executeStageNow(s.run.id)
    expect(s.answers).toHaveLength(2)
    for (const a of s.answers) {
      expect(String(a.refused)).toMatch(/design-doc.*frozen/)
      expect(a.artefact_id).toBeUndefined()
    }
    expect(s.core.store.artefacts.list({ run_id: s.run.id }).filter(a => !a.tags.includes('salvage') && a.step_id !== 'reflection')).toHaveLength(1)
  })
})

describe('a type nobody declared', () => {
  it('is refused once with the reason, and published when the persona confirms it', async () => {
    const s = setup([{ artefact_type: 'benchmark-plot', title: 'Plot' }, { artefact_type: 'benchmark-plot', title: 'Plot', confirm_new_type: true }, { artefact_type: 'design-doc', title: 'Design' }])
    await s.engine.executeStageNow(s.run.id)
    expect(s.answers).toHaveLength(3)
    expect(String(s.answers[0]!.refused)).toMatch(/benchmark-plot.*not a type this step was asked for/)
    expect(String(s.answers[0]!.refused)).toMatch(/confirm_new_type/)
    expect(s.answers[1]!.artefact_id).toBeDefined()
    expect(s.answers[2]!.artefact_id, 'the declared type needs no confirmation').toBeDefined()
  })

  it('is not asked about twice: a type the stage has already seen is known', async () => {
    const s = setup([{ artefact_type: 'benchmark-plot', title: 'Plot' }])
    const proc = s.core.store.processes.require('freeze-probe')
    s.core.publishArtefact({ run_id: s.run.id, process_id: proc.id, process_version: proc.version, stage_id: 'write', kind: 'markdown', artefact_type: 'benchmark-plot', title: 'Earlier plot', content: 'x', created_by: 'scientific:frozen:default' } as never)
    await s.engine.executeStageNow(s.run.id)
    expect(s.answers[0]!.artefact_id).toBeDefined()
  })
})
