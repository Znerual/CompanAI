/**
 * A stage that waits for the clock. A `Hold` delays a stage's first Attempt and needs nobody: the run is held, the
 * timetable tick releases it, and a person may release it early.
 */
import { describe, expect, it, vi } from 'vitest'
import { makeServices, type Script } from './harness.ts'
import { inbox } from '../src/api.ts'

const H = 3600_000

function yaml(opts: { firstHold?: string; secondHold?: string; secondGate?: string } = {}): string {
  return `
id: follow-up
display_name: Follow up
kind: company
auto_execute: true
human_start: false
stages:
  - id: send
    display_name: Send
    owner: research
    metadata: { description: Send the questionnaire. }
    gate: { type: none, require_artefact: false }
${opts.firstHold ? `    hold: ${opts.firstHold}` : ''}
  - id: collect
    display_name: Collect
    owner: research
    metadata: { description: Collect the answers. }
    gate: ${opts.secondGate ?? '{ type: none, require_artefact: false }'}
${opts.secondHold ? `    hold: ${opts.secondHold}` : ''}
    ends_line: true
`
}

const publishing: Script = async (call, tools) => {
  if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
  const publish = tools.get('companai_publish_artefact')
  if (publish) await (publish as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', title: 'Note', content: `work at ${call.spec.label}` }, {})
  return { structured: { summary: 'done' } }
}

function setup(def: string) {
  const { services, calls } = makeServices(publishing)
  services.engine.registerProcess(def, 'test', 'human')
  return { ...services, calls }
}

const stagesRun = (calls: { spec: { label: string } }[]) => calls.map(c => c.spec.label).filter(l => !l.startsWith('jury/'))

describe('a stage with a hold', () => {
  it('waits after the previous gate until its time, then starts by itself', async () => {
    const s = setup(yaml({ secondHold: '{ after: 4h }' }))
    const run = s.engine.createRun({ process_id: 'follow-up', initiator: 'human' })
    await vi.waitFor(() => expect(s.engine.run(run.id).state).toBe('held'))
    const held = s.engine.run(run.id)
    expect(held.current_stage_id).toBe('collect')
    expect(held.run_context.hold).toMatchObject({ stage_id: 'collect' })
    const until = held.run_context.hold!.until
    expect(until - Date.now()).toBeGreaterThan(3.9 * H)
    expect(stagesRun(s.calls).some(l => l.includes('collect')), 'nothing of the held stage ran').toBe(false)
    expect(inbox(s.core, s.engine, s.decisions, s.meetings).filter(i => i.ref_id === run.id), 'a hold needs nobody').toHaveLength(0)

    s.core.timetables.tick(until - 60_000)
    expect(s.engine.run(run.id).state).toBe('held')
    s.core.timetables.tick(until)
    await vi.waitFor(() => expect(s.engine.run(run.id).state).toBe('completed'))
    expect(stagesRun(s.calls).some(l => l.includes('collect'))).toBe(true)
  })

  it('holds a first stage from the moment the run is created', () => {
    const s = setup(yaml({ firstHold: '{ not_before: 2099-01-01T09:00 }' }))
    const run = s.engine.createRun({ process_id: 'follow-up', initiator: 'human' })
    expect(s.engine.run(run.id)).toMatchObject({ state: 'held', current_stage_id: 'send' })
    expect(s.calls).toHaveLength(0)
  })

  it('is released early by a person, and starts at once', async () => {
    const s = setup(yaml({ firstHold: '{ after: 1d }' }))
    const run = s.engine.createRun({ process_id: 'follow-up', initiator: 'human' })
    s.engine.releaseHold(run.id, 'human:alice')
    await vi.waitFor(() => expect(s.engine.run(run.id).state).toBe('completed'))
    const released = s.core.store.audit.list({ ref_id: run.id }).find(e => e.type === 'process/hold-released')
    expect(released?.actor).toBe('human:alice')
  })

  it('releases a run that waits for an idle company to the housekeeping lanes, not straight to work', () => {
    const s = setup(yaml({ firstHold: '{ after: 1h }' }))
    const run = s.engine.createRun({ process_id: 'follow-up', initiator: 'system', deferred: true })
    expect(s.engine.run(run.id).state).toBe('held')
    s.core.timetables.tick(Date.now() + 2 * H)
    const released = s.engine.run(run.id)
    expect(released.state).toBe('running')
    expect(released.run_context.deferred).toBe(true)
    expect(s.calls).toHaveLength(0)
  })

  it('does not hold a rework of the stage', async () => {
    const s = setup(yaml({ secondHold: '{ after: 4h }', secondGate: '{ type: management, decided_by: human, require_artefact: false }' }))
    const run = s.engine.createRun({ process_id: 'follow-up', initiator: 'human' })
    await vi.waitFor(() => expect(s.engine.run(run.id).state).toBe('held'))
    s.core.timetables.tick(s.engine.run(run.id).run_context.hold!.until)
    await vi.waitFor(() => expect(s.engine.run(run.id).waiting_proposal_id).toBeDefined())
    await s.decisions.decide(s.engine.run(run.id).waiting_proposal_id!, 'blocked', 'human:chair', 'ask the late ones again')
    expect(s.engine.run(run.id).state, 'the rework starts at once').not.toBe('held')
  })
})
