/**
 * A step's wall clock comes from the process: `timeout_seconds` on the step, 0 (no clock) when it says nothing.
 *
 * A stage written without steps runs as one implicit step, `work`, and that step used to carry a hard-coded ten
 * minutes. On the box an experiment-series full-run stage without steps was cancelled at 600 s mid-training.
 */
import { describe, expect, it } from 'vitest'
import { makeServices, type Script } from './harness.ts'

const PROC = `
id: clock-probe
version: 1.0.0
display_name: Clock probe
kind: company
auto_execute: false
human_start: true
reflect: false
stages:
  - id: train
    display_name: Train without declared steps
    owner: engineering
    metadata: { description: Train the model }
    gate: { type: management, decided_by: human, require_artefact: false }
  - id: measure
    display_name: Measure
    owner: engineering
    metadata: { description: Measure it }
    steps:
      - id: quick
        name: A step with a deadline
        agent_role: engineering
        timeout_seconds: 1800
      - id: open
        name: A step without one
        agent_role: engineering
    gate: { type: management, decided_by: human, require_artefact: false }
    ends_line: true
`

const publish: Script = async (call, tools) => {
  const tool = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> } | undefined
  if (tool) await tool.execute({ kind: 'markdown', title: `${call.spec.label} note`, content: 'the work' }, {})
  return { structured: { summary: 'done' } }
}

describe('a step\'s clock', () => {
  it('is none for the implicit step of a stage without steps, and what the process says for a declared step', async () => {
    const { services, calls } = makeServices(publish)
    const { engine, core } = services
    engine.registerProcess(PROC, 'test', 'human')
    const run = engine.createRun({ process_id: 'clock-probe', initiator: 'human', run_context: { topic: 'x' } })

    const trained = await engine.executeStageNow(run.id)
    expect(core.store.stepRuns.list({ stage_run_id: trained.id }).map(s => s.step_id)).toEqual(['work'])
    const work = calls.filter(c => c.attribution.stage_id === 'train')
    expect(work.length).toBeGreaterThan(0)
    expect(work.every(c => !c.timeoutMs), `implicit step clocks: ${work.map(c => c.timeoutMs)}`).toBe(true)

    core.store.runs.put({ ...engine.run(run.id), state: 'running', current_stage_id: 'measure', completed_stages: ['train'] })
    await engine.executeStageNow(run.id)
    const of = (step: string) => calls.filter(c => c.attribution.stage_id === 'measure' && c.spec.label.includes(`/${step}`))
    expect(of('quick').map(c => c.timeoutMs)).toContain(1_800_000)
    expect(of('open').every(c => !c.timeoutMs)).toBe(true)
  })
})
