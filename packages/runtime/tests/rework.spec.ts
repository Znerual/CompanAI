/**
 * What a stage does when part of it fails, and what a gate does when a rework changes nothing.
 *
 * These are the two loops that stopped the company on 2026-09-14: a fan-out where one persona's timeout threw away
 * the other personas' answers, and a gate that blocked the same deliverables over and over because the only bound on
 * the rework loop was a Usage cap that no longer exists.
 */
import { describe, expect, it } from 'vitest'
import { makeServices, type Script } from './harness.ts'

async function until(pred: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now()
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 25)) }
}

const PROC = `
id: rework-probe
version: 1.0.0
display_name: Rework probe
kind: company
auto_execute: false
human_start: true
reflect: false
stages:
  - id: poll
    display_name: Poll everyone
    owner: management
    metadata: { description: Ask every participant, expected_artefacts: [note] }
    steps:
      - id: look_back
        name: Look back
        for_each: participants
        expected_artefact_kinds: [markdown]
    gate: { type: none }
  - id: pair
    display_name: Two steps in order
    owner: management
    metadata: { description: One after the other, expected_artefacts: [note] }
    steps:
      - id: first
        name: First
        agent_role: scientific
        expected_artefact_kinds: [markdown]
      - id: second
        name: Second
        agent_role: engineering
        expected_artefact_kinds: [markdown]
    gate: { type: management, decided_by: human, require_artefact: false }
    ends_line: true
`

/** Publishes one artefact per step, except where `failing` says the turn fails. `content` fixes what it publishes. */
function script(failing: (label: string) => boolean, content: (label: string) => string = () => 'the same note every time', error = 'TIMEOUT: Request timed out.'): Script {
  return async (call, tools) => {
    if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
    if (failing(call.spec.label)) return { error }
    const publish = tools.get('companai_publish_artefact')
    if (publish) await (publish as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', title: `Note ${call.spec.label.split('/').pop()}`, content: content(call.spec.label) }, {})
    return { structured: { summary: `done ${call.spec.label}` } }
  }
}

const PARTICIPANTS = ['scientific:probe-p:default', 'engineering:probe-p:default', 'business:probe-p:default']

function setup(s: Script) {
  const { services, calls } = makeServices(s)
  services.engine.registerProcess(PROC, 'test', 'human')
  const run = services.engine.createRun({ process_id: 'rework-probe', initiator: 'human', run_context: { topic: 'x', participants: PARTICIPANTS } })
  return { ...services, calls, run }
}

describe('a fan-out that lost one branch', () => {
  it('keeps the answers it got when one participant fails', async () => {
    const { engine, core, run } = setup(script(l => l.includes('look_back') && l.includes('business')))
    const stage = await engine.executeStageNow(run.id)
    expect(stage.state, 'two of three answered, so the stage has its poll').toBe('done')
    expect(engine.run(run.id).state).not.toBe('failed')
    const partial = core.store.audit.list({ ref_id: run.id }).filter(e => e.type === 'process/stage-partial')
    expect(partial.length, 'the branch that fell over is recorded, not silent').toBe(1)
    expect((partial[0]!.payload as { tolerated: string[] }).tolerated.join(' ')).toContain('business')
  })

  it('fails the stage when every branch of the fan-out fails', async () => {
    const { engine, run } = setup(script(l => l.includes('look_back')))
    const stage = await engine.executeStageNow(run.id)
    expect(stage.state, 'nobody answered, so there is no poll').toBe('failed')
    expect(engine.run(run.id).state).toBe('failed')
  })

  it('writes down what the stage learned before it stopped', async () => {
    const { engine, core, run } = setup(script(l => l.includes('look_back') && l.includes('business')))
    await engine.executeStageNow(run.id)
    const salvage = core.store.artefacts.list({ run_id: run.id }).find(a => a.step_id === 'salvage')
    expect(salvage, 'a failure leaves a starting point, not just an error string').toBeDefined()
    expect(salvage!.content).toContain('Missing from the fan-out')
    expect(salvage!.content).toContain('business')
  })
})

describe('a stage that runs again', () => {
  it('keeps the steps that already succeeded when it is resumed after a failure', async () => {
    let failSecond = true
    // A failure the step policy does not retry, so the count below is about re-execution and not about retries.
    const { engine, calls, run } = setup(script(l => failSecond && l.includes('/second'), () => 'a note', 'the artefact contradicts the template'))
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id) // the poll's gate is `none`: proposing it advances the run
    expect(engine.run(run.id).current_stage_id).toBe('pair')
    expect((await engine.executeStageNow(run.id)).state).toBe('failed')
    const firstRuns = () => calls.filter(c => c.spec.label.endsWith('/first')).length
    const before = firstRuns()
    expect(before).toBe(1)
    failSecond = false
    engine.resume(run.id)
    expect((await engine.executeStageNow(run.id)).state).toBe('done')
    expect(firstRuns(), 'the step that succeeded is not run a second time').toBe(before)
    expect(calls.filter(c => c.spec.label.endsWith('/second')).length, 'and the one that failed is').toBe(2)
  })

  it('records which Attempt each gate judged, so the label is joined by key and not by clock', async () => {
    let n = 0
    const { engine, decisions, core, run } = setup(script(() => false, () => `note ${++n}`))
    // `poll` has no gate; `pair` is the stage with one.
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    const first = await engine.executeStageNow(run.id)
    const p1 = await engine.proposeGate(run.id)
    await decisions.decide(p1!.id, 'blocked', 'human:chair', 'the method section is missing')
    const second = await engine.executeStageNow(run.id)
    const p2 = await engine.proposeGate(run.id)
    await decisions.decide(p2!.id, 'approved', 'human:chair', 'that is the method')

    const records = core.store.decisions.list({ run_id: run.id }).filter(d => d.stage_id === 'pair').sort((a, b) => a.created_at - b.created_at)
    expect(records.map(d => d.stage_run_id)).toEqual([first.id, second.id])
    expect(records.map(d => d.outcome)).toEqual(['blocked', 'approved'])
    // The chain still verifies: a new field changes the hash of new records, never of the ones already in it.
    expect(core.store.decisions.verify()).toMatchObject({ ok: true })
  })

  it('runs the whole stage again when a gate blocked it, because the feedback is binding on all of it', async () => {
    let n = 0
    const { engine, decisions, calls, run } = setup(script(() => false, () => `note ${++n}`))
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const p = await engine.proposeGate(run.id)
    await decisions.decide(p!.id, 'blocked', 'human:chair', 'the method section is missing')
    expect(engine.run(run.id).run_context.rework_stage).toBe('pair')
    const before = calls.filter(c => c.spec.label.endsWith('/first')).length
    await engine.executeStageNow(run.id)
    expect(calls.filter(c => c.spec.label.endsWith('/first')).length, 'a rework redoes the stage, not only what failed').toBe(before + 1)
    expect(engine.run(run.id).run_context.rework_stage, 'the marker is spent by the execution it asked for').toBeUndefined()
  })
})

describe('a rework interrupted before its first turn', () => {
  it('does not keep the blocked attempt\'s steps when it is resumed', async () => {
    // The shape seen on the box: the gate blocks, the rework starts (spending the marker), a deploy parks the run
    // before any persona has taken a turn, and the resume treats the blocked attempt's step as already done.
    let n = 0
    let park = false
    const { engine, decisions, calls, core, run } = setup(async (call, tools) => {
      if (park) { engine.interrupt(run.id, 'paused for deploy', 'policy:deploy'); return { error: 'aborted' } }
      return script(() => false, () => `note ${++n}`)(call, tools)
    })
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const p = await engine.proposeGate(run.id)
    await decisions.decide(p!.id, 'blocked', 'human:chair', 'the method section is missing')
    park = true
    await engine.executeStageNow(run.id)
    expect(engine.run(run.id).state).toBe('interrupted')
    expect(engine.run(run.id).run_context.rework_stage, 'the marker was spent by the attempt the deploy killed').toBeUndefined()
    park = false
    const before = calls.filter(c => c.spec.label.endsWith('/first')).length
    engine.resume(run.id, 'system')
    const stage = await engine.executeStageNow(run.id)
    expect(stage.state).toBe('done')
    expect(calls.filter(c => c.spec.label.endsWith('/first')).length, 'the blocked attempt\'s work is not reused as settled').toBe(before + 1)
    const kept = core.store.audit.list({ ref_id: run.id }).filter(e => e.type === 'process/steps-kept' && (e.payload as { kept: string[] }).kept.includes('first'))
    expect(kept.length, 'nothing from before the block is kept').toBe(0)
  })
})

describe('a gate blocked while the company was draining', () => {
  it('runs the rework at the next boot instead of proposing the blocked work again', async () => {
    // The rework's auto-execute is skipped while draining; the run sits in `running` with the rework marker set.
    // Recovery must read that marker: the stage has artefacts and a done attempt, but they are what the gate refused.
    let n = 0
    const { engine, decisions, calls, core, run } = setup(script(() => false, () => `note ${++n}`))
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const p = await engine.proposeGate(run.id)
    // Autonomous from here on, as memory-review is: the block would auto-execute the rework, were it not draining.
    const proc = core.store.processes.require('rework-probe')
    core.store.processes.put({ ...proc, auto_execute: true })
    const drain = core.drain({ timeoutMs: 50 })
    await decisions.decide(p!.id, 'blocked', 'human:chair', 'the method section is missing')
    await drain
    await new Promise(r => setTimeout(r, 20))
    const before = calls.filter(c => c.spec.label.endsWith('/first')).length
    expect(engine.run(run.id).state).toBe('running')
    expect(engine.run(run.id).run_context.rework_stage, 'the block left its marker, nothing spent it').toBe('pair')
    core.undrain()
    engine.resumeAutonomous({ recover: true })
    await until(() => calls.filter(c => c.spec.label.endsWith('/first')).length > before, 'the rework to run')
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the reworked gate')
    const proposals = core.store.audit.list({ ref_id: run.id }).filter(e => e.type === 'process/waiting-gate')
    expect(proposals.length, 'one gate for the first attempt, one for the rework; none for the blocked bytes').toBe(2)
  })
})

describe('a rework whose step had one deliverable accepted and one blocked', () => {
  it('runs the step again for the blocked one', async () => {
    // The step `second` declares one kind and no type, so its untyped artefacts take the key `second`. It publishes
    // two: one the jury accepts and one, typed by the persona, that it blocks. The step is not settled by the freeze.
    let extra = false
    const { engine, calls, core, run } = setup(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      const publish = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }
      await publish.execute({ kind: 'markdown', title: `Note ${call.spec.label.split('/').pop()}`, content: 'a note' }, {})
      if (extra && call.spec.label.endsWith('/second')) await publish.execute({ kind: 'markdown', artefact_type: 'deliverable-draft', title: 'The draft', content: 'draft v1' }, {})
      return { structured: { summary: `done ${call.spec.label}` } }
    })
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    extra = true
    await engine.executeStageNow(run.id)
    const p = await engine.proposeGate(run.id)
    engine.resolveGate(run.id, p!.id, 'blocked', 'the draft is wrong', false, 'human:chair', ['fix the draft'], ['second'])
    const frozen = engine.run(run.id).run_context.accepted_deliverables?.pair ?? {}
    expect(Object.keys(frozen), 'the note under the step\'s own key is frozen').toEqual(['second'])
    const before = calls.filter(c => c.spec.label.endsWith('/second')).length
    await engine.executeStageNow(run.id)
    expect(calls.filter(c => c.spec.label.endsWith('/second')).length, 'the step still owes the blocked draft, so it runs').toBe(before + 1)
    const kept = core.store.audit.list({ ref_id: run.id }).filter(e => e.type === 'process/steps-kept').map(e => (e.payload as { kept: string[] }).kept)
    expect(kept.flat()).not.toContain('second')
  })
})

describe('a step refused on its deliverable contract', () => {
  it('is told what it published and what was missing when it runs again', async () => {
    let wrong = true
    const { engine, core, calls, run } = setup(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      const publish = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }
      const type = call.spec.label.endsWith('/second') && wrong ? 'status-note' : undefined
      // The wrong type on purpose, and confirmed: the tool asks once about a type the step was not asked for.
      await publish.execute({ kind: 'markdown', ...(type ? { artefact_type: type, confirm_new_type: true } : {}), title: `Note ${call.spec.label.split('/').pop()}`, content: 'a note' }, {})
      return { structured: { summary: `done ${call.spec.label}` } }
    })
    const proc = core.store.processes.require('rework-probe')
    core.store.processes.put({ ...proc, stages: proc.stages.map(s => s.id === 'pair' ? { ...s, steps: s.steps.map(st => st.id === 'second' ? { ...st, expected_artefact_types: ['impl-note'] } : st) } : s) })
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    const failed = await engine.executeStageNow(run.id)
    expect(failed.state).toBe('failed')
    expect(engine.run(run.id).last_error).toMatch(/missing expected artefact types: impl-note/)
    wrong = false
    engine.resume(run.id)
    const again = await engine.executeStageNow(run.id)
    expect(again.state).toBe('done')
    const prompt = calls.filter(c => c.spec.label.endsWith('/second')).at(-1)!.prompt
    expect(prompt).toContain('Your last attempt at this step was refused')
    expect(prompt).toContain('missing expected artefact types: impl-note')
    expect(prompt).toContain('artefact_type status-note')
    // The first attempt was not told about a refusal there had not been.
    expect(calls.filter(c => c.spec.label.endsWith('/second'))[0]!.prompt).not.toContain('was refused')
  })
})

describe('a step whose owed type the jury already froze', () => {
  it('is not failed for leaving the frozen deliverable alone', async () => {
    // The step owes `impl-note` and also published a status note. The jury accepts the note and blocks the status.
    // On rework the step may not republish the note (frozen, refused) and must not be failed for not doing so.
    let round = 0
    const { engine, core, run } = setup(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      const publish = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<{ refused?: string } | string> }
      if (call.spec.label.endsWith('/second')) {
        if (round === 0) await publish.execute({ kind: 'markdown', artefact_type: 'impl-note', title: 'Implementation note', content: 'how it was built' }, {})
        await publish.execute({ kind: 'markdown', artefact_type: 'status-note', title: 'Status', content: `status ${round}`, confirm_new_type: true }, {})
      } else await publish.execute({ kind: 'markdown', title: `Note ${call.spec.label.split('/').pop()}`, content: 'a note' }, {})
      return { structured: { summary: `done ${call.spec.label}` } }
    })
    const proc = core.store.processes.require('rework-probe')
    core.store.processes.put({ ...proc, stages: proc.stages.map(s => s.id === 'pair' ? { ...s, steps: s.steps.map(st => st.id === 'second' ? { ...st, expected_artefact_types: ['impl-note'] } : st) } : s) })
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    expect((await engine.executeStageNow(run.id)).state).toBe('done')
    const p = await engine.proposeGate(run.id)
    engine.resolveGate(run.id, p!.id, 'blocked', 'the status is thin', false, 'human:chair', ['say more'], ['impl-note'])
    expect(Object.keys(engine.run(run.id).run_context.accepted_deliverables?.pair ?? {})).toEqual(['impl-note'])
    round = 1
    const rework = await engine.executeStageNow(run.id)
    expect(rework.state, 'the frozen type counts as delivered').toBe('done')
    expect(engine.run(run.id).last_error ?? '').not.toMatch(/missing expected artefact types/)
  })
})

describe('a worker brief that names a tool nobody has', () => {
  it('is refused before the worker is spawned, with the real tool names', async () => {
    let reply = ''
    const { engine, run } = setup(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      const publish = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }
      if (call.spec.label.endsWith('/first')) {
        const spawn = tools.get('companai_spawn_worker') as unknown as { execute: (a: unknown, e: unknown) => Promise<string> }
        reply = await spawn.execute({ title: 'nested', brief: 'Call companai_spawn_worker for each artefact and companai_send_message the results.', expected: 'a table' }, {})
      }
      await publish.execute({ kind: 'markdown', title: `Note ${call.spec.label.split('/').pop()}`, content: 'a note' }, {})
      return { structured: { summary: `done ${call.spec.label}` } }
    })
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    expect(reply).toMatch(/^not spawned: the brief names companai_spawn_worker, companai_send_message/)
    expect(reply).toContain('companai_digest')
    expect(engine.run(run.id).state).not.toBe('failed')
  })
})

describe('a process-change draft that never proposed the version', () => {
  it('is sent back by the tool set\'s check instead of reaching the chairman empty-handed', async () => {
    let proposeOnSecondTurn = false
    const { services, calls } = makeServices(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      const publish = tools.get('companai_publish_artefact') as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }
      await publish.execute({ kind: 'markdown', title: 'Change memo', content: 'what changed' }, {})
      if (proposeOnSecondTurn && call.prompt.includes('Continuation')) {
        const propose = tools.get('companai_propose_process_version') as unknown as { execute: (a: unknown, e: unknown) => Promise<string> }
        const read = tools.get('companai_read_process') as unknown as { execute: (a: unknown, e: unknown) => Promise<string> }
        const yaml = (await read.execute({ process_id: 'rework-probe' }, {})).replace(/version: ['"]?1\.0\.0['"]?/, 'version: 1.0.1')
        const accepted = await propose.execute({ yaml, summary: 'bumped' }, {})
        if (!/recorded/.test(accepted)) throw new Error(`propose refused: ${accepted}`)
      }
      proposeOnSecondTurn = true
      return { structured: { summary: 'memo published' } }
    })
    const { engine, core } = services
    engine.registerProcess(PROC, 'test', 'human')
    const run = engine.createRun({ process_id: 'process-change', initiator: 'chairman:company:default', run_context: { topic: 'bump it', target_process_id: 'rework-probe', base_version: '1.0.0' } })
    await until(() => ['waiting_gate', 'completed', 'failed'].includes(engine.run(run.id).state), 'the draft stage to finish')
    expect(engine.run(run.id).state).not.toBe('failed')
    const continued = core.store.audit.list({ ref_id: run.id }).filter(e => e.type === 'process/step-continued')
    expect(continued.length, 'the first turn published the memo and no version: the check sends it back once, and sees the version the second turn proposed').toBe(1)
    expect((continued[0]!.payload as { reason: string }).reason).toContain('companai_propose_process_version')
    expect(engine.run(run.id).run_context.proposed_process).toMatchObject({ process_id: 'rework-probe', version: '1.0.1' })
    expect(calls.filter(c => c.spec.label.includes('/draft/')).length).toBe(2)
  })
})

describe('a rework that changed nothing', () => {
  it('goes to the human instead of round again', async () => {
    const { engine, decisions, core, run } = setup(script(() => false))
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const first = await engine.proposeGate(run.id)
    await decisions.decide(first!.id, 'blocked', 'human:chair', 'not concrete enough')
    expect(engine.run(run.id).state, 'the first block is an ordinary rework').toBe('running')
    await engine.executeStageNow(run.id)
    const second = await engine.proposeGate(run.id)
    await decisions.decide(second!.id, 'blocked', 'human:chair', 'still not concrete enough')
    const after = engine.run(run.id)
    expect(after.state, 'byte-identical deliverables twice means the loop is not converging').toBe('failed')
    expect(after.last_error).toMatch(/changed nothing/)
    expect(after.run_context.autonomy_stopped, 'and autonomy may not simply resume it into the same loop').toBe(true)
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/rework-stalled')).toBe(true)
  })

  it('carries on when the rework changed something', async () => {
    let n = 0
    const { engine, decisions, run } = setup(script(() => false, () => `note ${++n}`))
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const first = await engine.proposeGate(run.id)
    await decisions.decide(first!.id, 'blocked', 'human:chair', 'not concrete enough')
    await engine.executeStageNow(run.id)
    const second = await engine.proposeGate(run.id)
    await decisions.decide(second!.id, 'blocked', 'human:chair', 'better, still not there')
    expect(engine.run(run.id).state, 'a rework that moved is the ordinary case').toBe('running')
  })
})

describe('a run that reached the end of its process', () => {
  it('completes quietly when the last stage says the line ends there', async () => {
    const { engine, decisions, core, run } = setup(script(() => false))
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const p = await engine.proposeGate(run.id)
    await decisions.decide(p!.id, 'approved', 'human:chair', 'good')
    const done = engine.run(run.id)
    expect(done.state).toBe('completed')
    expect(done.run_context.continuation_gap).toBeUndefined()
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/continuation-missing')).toBe(false)
  })

  it('reports a continuation gap when the last stage never said so', async () => {
    const { engine, decisions, core, run } = setup(script(() => false))
    const proc = core.store.processes.require('rework-probe')
    core.store.processes.put({ ...proc, stages: proc.stages.map(s => s.id === 'pair' ? { ...s, ends_line: false } : s) })
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id)
    await engine.executeStageNow(run.id)
    const p = await engine.proposeGate(run.id)
    await decisions.decide(p!.id, 'approved', 'human:chair', 'good')
    const done = engine.run(run.id)
    expect(done.state, 'the work is approved, so the run still finishes').toBe('completed')
    expect(done.run_context.continuation_gap, 'but it is not a quiet finish').toBe('pair')
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/continuation-missing')).toBe(true)
  })
})

describe('a stage execution that outlived its gate', () => {
  it('does not write a run that has moved on back to its old stage', async () => {
    // The shape seen on the box: an attempt at a stage is still in flight when that stage's gate is settled and the
    // run advances. The straggler lands afterwards. It must not resurrect the stage the run has finished with —
    // doing so wrote a completed run back to `running`, and the auto-advance that followed failed it for having no
    // current stage, so a run that was approved read as broken.
    let release = () => {}
    const held = new Promise<void>(r => { release = r })
    let first = true
    const blocking: Script = async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      const publish = tools.get('companai_publish_artefact')
      if (publish) await (publish as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', title: `Note ${call.spec.label.split('/').pop()}`, content: 'a note' }, {})
      if (first && call.spec.label.includes('look_back')) { first = false; await held }
      return { structured: { summary: 'done' } }
    }
    const { engine, core, run } = setup(blocking)
    const inFlight = engine.executeStageNow(run.id)
    await new Promise(r => setTimeout(r, 20))
    // The gate settled and advanced the run while this execution was held.
    const moved = core.store.runs.require(run.id)
    core.store.runs.put({ ...moved, state: 'completed', current_stage_id: undefined as never, completed_stages: ['poll', 'pair'] })
    release()
    const stageRun = await inFlight
    expect(stageRun.state, 'the straggler is cancelled, not done: this stage was judged already').toBe('cancelled')
    expect(stageRun.error).toMatch(/already moved on/)
    const after = engine.run(run.id)
    expect(after.state, 'a run that was approved is not broken by a late execution').toBe('completed')
    expect(after.last_error ?? 'none').toBe('none')
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/stage-late')).toBe(true)
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/auto-advance-failed'), 'the end of a process is not an auto-advance failure').toBe(false)
  })
})

describe('the reason a run stopped', () => {
  it('goes with the attempt that answers it, not only with a resume', async () => {
    let failFirst = true
    const { engine, run } = setup(script(l => failFirst && l.includes('look_back'), () => 'a note', 'the artefact contradicts the template'))
    expect((await engine.executeStageNow(run.id)).state).toBe('failed')
    expect(engine.run(run.id).last_error, 'the failure says why').toBeTruthy()
    failFirst = false
    engine.resume(run.id)
    const again = engine.executeStageNow(run.id)
    // Read while the attempt is in flight: the stale reason is gone the moment the stage runs again, not once it ends.
    expect(engine.run(run.id).last_error ?? 'none', 'a run being worked on does not display the reason it stopped').toBe('none')
    await again
  })
})

describe('a stage caught by the company shutting down', () => {
  it('is stopped, not failed, so the next boot picks it up', async () => {
    const down: Script = async call => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      throw new Error('no agent factory registered (load an agent-loop plugin)')
    }
    const { engine, core, run } = setup(down)
    const stageRun = await engine.executeStageNow(run.id)
    expect(stageRun.state, 'the stage run records the stop').toBe('cancelled')
    expect(stageRun.error).toMatch(/shutting down/)
    const after = engine.run(run.id)
    expect(after.state, 'the run is left where recovery looks for it on the next boot').toBe('executing')
    expect(after.last_error ?? 'none', 'a stop of the box is not the run going wrong').toBe('none')
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/stage-stopped')).toBe(true)
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/stage-failed')).toBe(false)
  })

  it('is stopped when the turn reports the teardown rather than throwing it', async () => {
    // What the box actually does: the agent is disposed under a running turn and the turn comes back with its
    // error as a result. The stage then finishes normally with a failed step, which is a different path from the
    // one above — and it used to write `failed` onto the run, so a deploy left live projects reading as broken.
    const disposed: Script = async call => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      return { error: 'aborted ({"kind":"disposed"})' }
    }
    const { engine, core, run } = setup(disposed)
    const stageRun = await engine.executeStageNow(run.id)
    expect(stageRun.state).toBe('cancelled')
    expect(stageRun.error).toMatch(/shutting down/)
    const after = engine.run(run.id)
    expect(after.state, 'recovery looks for `executing` on the next boot').toBe('executing')
    expect(after.last_error ?? 'none').toBe('none')
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/stage-stopped')).toBe(true)
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/stage-failed')).toBe(false)
  })

  it('is failed, not stopped, when a real failure lands beside the teardown', async () => {
    // One step cut off by the teardown and one that genuinely broke is a stage that failed. Reading the whole
    // stage as a shutdown because part of it was would hide the failure until someone read the step rows.
    const mixed: Script = async call => {
      if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.9, missing: [] } }
      return { error: call.spec.label.includes('business') ? 'TIMEOUT: Request timed out.' : 'aborted ({"kind":"disposed"})' }
    }
    const { engine, core, run } = setup(mixed)
    const stageRun = await engine.executeStageNow(run.id)
    expect(stageRun.state).toBe('failed')
    expect(engine.run(run.id).state).toBe('failed')
    expect(core.store.audit.list({ ref_id: run.id }).some(e => e.type === 'process/stage-failed')).toBe(true)
  })
})
