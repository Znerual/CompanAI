/**
 * Autonomy: the company keeps working when nobody is watching — it decides the gates its jury left open, puts
 * runs that fell over back to work, and spends its idle time on the project goal.
 */
import { describe, expect, it } from 'vitest'
import { parseProcess } from '@companai/domain'
import { makeServices, type Script } from './harness.ts'
import { CompanaiApi } from '../src/api.ts'
import type { CompanaiServices } from '../src/index.ts'

type Any = Record<string, any>

async function until(pred: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

/** A juror that votes without deciding anything: the gate stays open for the company to settle. */
const abstains = { structured: { vote: 'abstain', rationale: 'I cannot judge this from here', finding: '', evidence: '', fix: '' } }

/** A persona that publishes something and submits, so a stage finishes and reaches its gate. */
const works: Script = async (call, tools) => {
  if (tools.has('companai_publish_artefact')) {
    const t = tools.get('companai_publish_artefact')!
    await (t as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', title: `Result of ${call.spec.label}`, content: 'The measured result, with numbers.' }, {})
  }
  return { structured: { summary: 'done', artefact_ids: [] } }
}

function autonomous(script: Script, overrides: Record<string, unknown> = {}) {
  return makeServices(script, { json: () => ({ action: 'wait' }) }, { autonomy: true, autonomyPolicy: { gateGraceMs: 0, tickSeconds: 30, ...(overrides.autonomyPolicy as object ?? {}) }, ...overrides })
}

/**
 * A project the company may work on unattended: a goal, a staffed team and a decided topology, so its runs start
 * instead of waiting for `project-start`.
 */
function withGoal(services: CompanaiServices, id: string, goal: string, patch: Record<string, unknown> = {}) {
  const { core } = services
  core.specialists.createProject({ id, display_name: id })
  core.store.projects.put({ ...core.store.projects.require(id), goal, ...patch })
  for (const role of ['management', 'scientific', 'engineering', 'business', 'budget', 'chairman']) core.specialists.resolveActor(role, id)
  const members = core.specialists.listInstances({ project_id: id }).map(i => i.id)
  core.collaboration.apply(id, [
    // A working group, not a broadcast: a broadcast channel only routes to and from the human.
    { id: `group-${id}`, kind: 'group', name: 'working group', members, purpose: 'the project team', cross_project: false },
    { id: `all-hands-${id}`, kind: 'broadcast', name: 'all hands', members: [...members, 'human'], purpose: '', cross_project: false },
  ], 'human', 'decided for the test', 'project_start')
}

describe('gates nobody decided', () => {
  it('is decided by the chairman once the grace has passed, and the run moves on', async () => {
    let asked = ''
    const { services } = autonomous(async (call, tools) => {
      if (call.spec.label.startsWith('chairman/')) { asked = call.prompt; return { structured: { outcome: 'approved', reason: 'the evidence holds' } } }
      if (call.spec.label.startsWith('jury/') || call.spec.outputSchema === undefined) return { structured: { vote: 'abstain', rationale: 'not sure', finding: '', evidence: '', fix: '' } }
      return works(call, tools)
    })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline on the fixed split.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    // Autonomy is on: the run executes its stage and proposes the gate by itself; the jury abstains, so it stays pending.
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the run to reach its gate')
    const proposal = core.store.proposals.list({ run_id: run.id })[0]!
    expect(proposal.status, 'the jury could not settle it').toBe('pending')

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('gate-decided')
    expect(core.store.proposals.require(proposal.id).status).toBe('approved')
    expect(asked, 'the chairman is told there is nobody to ask').toContain('no human')
    expect(engine.run(run.id).completed_stages.length).toBeGreaterThan(0)
  })

  it('leaves a gate alone while its grace has not passed', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 3_600_000 } })
    const { engine, autonomy } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the run to reach its gate')
    expect((await autonomy.tick()).filter(a => a.action === 'gate-decided')).toHaveLength(0)
  })
})

describe('a gate whose effects cannot be undone', () => {
  it('is blocked by the grace rather than approved on the company\'s word', async () => {
    let chairmanAsked = false
    const { services } = autonomous(async (call, tools) => {
      if (call.spec.label.startsWith('chairman/')) { chairmanAsked = true; return { structured: { outcome: 'approved', reason: 'looks fine to me' } } }
      if (call.spec.label.startsWith('jury/')) return abstains
      return works(call, tools)
    })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Submit the paper.')
    core.store.processes.put(parseProcess({
      id: 'irreversible', version: '1.0.0', display_name: 'Send it out', kind: 'project',
      stages: [{
        id: 'send', display_name: 'Send', owner: 'scientific', metadata: { description: 'Send the manuscript to the journal.' },
        gate: { type: 'management', reviewers: ['management'], decided_by: 'human', require_artefact: true }, steps: [],
      }],
    }))
    const run = engine.createRun({ process_id: 'irreversible', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => core.store.proposals.list({ run_id: run.id }).length > 0, 'the gate to be proposed')

    const acted = await autonomy.tick()
    expect(chairmanAsked, 'the company never decides a gate it may not decide').toBe(false)
    expect(acted.find(a => a.action === 'gate-blocked')?.detail).toMatch(/cannot be undone/)
    const decision = core.store.decisions.list({ run_id: run.id })[0]!
    expect(decision).toMatchObject({ outcome: 'blocked', decided_by: 'policy:autonomy' })
    // A block normally means rework, but reworking would meet the same rule again: the run stops and says why.
    expect(engine.run(run.id).state).toBe('interrupted')
    expect((await autonomy.tick()).filter(a => a.run_id === run.id)).toHaveLength(0)
  })
})

describe('runs that fell over', () => {
  it('resumes a failed run, bounded by the ceiling', async () => {
    const { services } = autonomous(async () => ({ text: 'I thought about it and published nothing.' }), { autonomyPolicy: { maxRunResumes: 2, gateGraceMs: 0 } })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'failed', 'the run to fail on its own')

    const first = await autonomy.tick()
    expect(first.map(a => a.action)).toContain('run-resumed')
    expect(engine.run(run.id).run_context.autonomy_resumes).toBe(1)
    // The ceiling holds: after maxRunResumes the supervisor leaves it alone.
    core.store.runs.put({ ...engine.run(run.id), state: 'failed', run_context: { ...engine.run(run.id).run_context, autonomy_resumes: 2 } })
    expect((await autonomy.tick()).filter(a => a.action === 'run-resumed')).toHaveLength(0)
  })

  it('waits for the Endpoint before resuming a run the Endpoint failed, longer each time', async () => {
    const { services } = autonomous(async () => ({ text: 'I thought about it and published nothing.' }), { autonomyPolicy: { maxRunResumes: 3, gateGraceMs: 0, endpointResumeBackoffMs: 600_000 } })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'failed', 'the run to fail on its own')
    const failAt = (at: number, resumes: number) => core.store.runs.put({ ...engine.run(run.id), state: 'failed', updated_at: at, last_error: 'draft: SERVER: EngineCore encountered an issue. See stack trace (above) for the root cause.', run_context: { ...engine.run(run.id).run_context, autonomy_resumes: resumes } })
    const resumed = async (now: number) => (await autonomy.tick(now)).some(a => a.action === 'run-resumed' && a.run_id === run.id)

    const t0 = Date.now()
    failAt(t0, 0)
    expect(await resumed(t0 + 120_000), 'the next tick is too soon for a dead model server').toBe(false)
    expect(engine.run(run.id).run_context.autonomy_resumes, 'a skipped tick spends no resume').toBe(0)
    expect(await resumed(t0 + 600_000)).toBe(true)
    await until(() => engine.run(run.id).state === 'failed', 'the resumed run to fail again')

    const t1 = Date.now()
    failAt(t1, 1)
    expect(await resumed(t1 + 600_000), 'the second wait is twice the first').toBe(false)
    expect(await resumed(t1 + 1_200_000)).toBe(true)
  })

  it('raises the cap of a run that ran out of budget, within the project month', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { capStepUsd: 7, maxCapRaises: 1, gateGraceMs: 0 } })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.', { monthly_cap_usd: 100 })
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', budget_cap_usd: 3, run_context: { topic: 'go' } })
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_budget', last_error: 'run cap reached' })

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('cap-raised')
    expect(core.runCap(run.id)).toBe(10)
    // Second time the ceiling stops it, and the stop is on the record rather than silent.
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_budget' })
    const again = await autonomy.tick()
    expect(again.find(a => a.action === 'stopped')?.detail).toContain('cap raises')
  })
})

describe('a stage that cannot propose its gate', () => {
  /** A one-stage process whose gate needs one artefact; which kind decides who is expected to produce it. */
  function withRequirement(services: CompanaiServices, requires: Record<string, unknown>[]) {
    services.core.store.processes.put(parseProcess({
      id: 'needs-evidence', version: '1.0.0', display_name: 'Needs evidence', kind: 'project',
      stages: [{
        id: 'work', display_name: 'Work', owner: 'engineering', metadata: { description: 'Do the work.' },
        gate: { type: 'management', reviewers: ['management'], requires },
        steps: [{ id: 'do', name: 'Do the work', agent_role: 'engineering', expected_artefact_types: ['cost-memo'] }],
      }],
    }))
  }

  it('reworks the stage when the missing evidence is the company\'s own to produce', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { maxRunResumes: 1, gateGraceMs: 0 } })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Publish the number.')
    // The stage owes two cost memos and published one: evidence the company can still produce by working again.
    withRequirement(services, [{ id: 'the-memo', kind: 'artefact', artefact_type: 'cost-memo', min_hits: 2, description: 'Both cost memos exist', scope: 'run' }])
    const run = engine.createRun({ process_id: 'needs-evidence', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'waiting_requirements', `the gate to be held up (${engine.run(run.id).state})`)

    const acted = await autonomy.tick()
    expect(acted.find(a => a.action === 'run-resumed')?.detail).toContain('the-memo')
    expect(engine.run(run.id).run_context.autonomy_requirement_reworks).toMatchObject({ stage_id: 'work', count: 1 })
    // The allowance belongs to the stage that spent it: another stage's reworks do not count against this one.
    core.store.runs.put({ ...engine.run(run.id), state: 'waiting_requirements', run_context: { ...engine.run(run.id).run_context, autonomy_requirement_reworks: { stage_id: 'some-other-stage', count: 9 } } })
    expect((await autonomy.tick()).find(a => a.action === 'run-resumed')).toBeDefined()
    // Rework is bounded like a resume: past the ceiling the company stops and says why.
    core.store.runs.put({ ...engine.run(run.id), state: 'waiting_requirements', run_context: { ...engine.run(run.id).run_context, autonomy_requirement_reworks: { stage_id: 'work', count: 1 } } })
    expect((await autonomy.tick()).find(a => a.action === 'stopped')?.detail).toMatch(/reworked 1 times/)
  })

  it('waits the grace for a document only a person can supply, then stops instead of parking forever', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 0 } })
    const { engine, autonomy } = services
    withGoal(services, 'auto-p', 'Publish the paper.')
    withRequirement(services, [{ id: 'legal-clearance', kind: 'artefact', artefact_type: 'legal-clearance', human_supplied: true, description: 'Legal has cleared it', scope: 'run' }])
    const run = engine.createRun({ process_id: 'needs-evidence', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'waiting_requirements', `the gate to wait for the person (${engine.run(run.id).state})`)

    const acted = await autonomy.tick()
    // No rework: no amount of agent work produces a legal clearance.
    expect(acted.find(a => a.action === 'run-resumed')).toBeUndefined()
    expect(acted.find(a => a.action === 'stopped')?.detail).toMatch(/for a person to supply/)
    expect(engine.run(run.id).state).toBe('interrupted')
    expect(engine.run(run.id).run_context.interrupt_reason).toMatch(/only a person can/)
    // And the company leaves it alone from then on, rather than resuming it as a fallen-over run.
    expect((await autonomy.tick()).filter(a => a.run_id === run.id)).toHaveLength(0)
    // The document turning up late still moves the run: that is what it was interrupted for.
    engine.supplyArtefact(run.id, { artefact_type: 'legal-clearance', title: 'Legal clearance', content: 'Cleared, late.' })
    expect(engine.run(run.id).state).not.toBe('interrupted')
    expect(engine.run(run.id).run_context.autonomy_stopped).toBeUndefined()
  })
})

describe('an idle company with a goal', () => {
  it('asks management what comes next and starts that run', async () => {
    let sawGoal = ''
    const { services } = autonomous(async call => {
      if (call.spec.label.startsWith('autonomy/')) {
        sawGoal = call.prompt + JSON.stringify(call.spec.persona)
        return { structured: { action: 'start', process_id: 'research-to-product', brief: 'Reproduce the baseline first.', budget_cap_usd: 9, reason: 'nothing is measured yet' } }
      }
      return { text: 'ok' }
    })
    const { autonomy, engine } = services
    withGoal(services, 'auto-p', 'Beat the YOLO26-large baseline on the fixed FlyingDrones split.')

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('run-started')
    const run = engine.run(acted.find(a => a.action === 'run-started')!.run_id!)
    expect(run.process_id).toBe('research-to-product')
    expect(sawGoal, 'management is told the goal it is working towards').toContain('FlyingDrones')
    expect(run.budget_cap_usd).toBe(9)
    expect(run.run_context.started_by_autonomy).toBe(true)
  })

  it('starts nothing while the project still has a run going', async () => {
    const { services } = autonomous(async () => ({ structured: { action: 'start', process_id: 'research-to-product', brief: 'more' } }))
    const { autonomy, engine } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'already going' } })
    expect((await autonomy.tick()).filter(a => a.action === 'run-started')).toHaveLength(0)
  })

  it('stops by itself when management says the goal is reached', async () => {
    const { services } = autonomous(async call => call.spec.label.startsWith('autonomy/')
      ? { structured: { action: 'goal_reached', reason: 'the report is published and the baseline is beaten' } }
      : { text: 'ok' })
    const { autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('goal-reached')
    expect(core.store.audit.list({ type: 'autonomy/goal-reached' })).toHaveLength(1)
  })

  it('does nothing at all for a project without a goal', async () => {
    const { services } = autonomous(async () => ({ structured: { action: 'start', process_id: 'research-to-product', brief: 'x' } }))
    const { autonomy, core } = services
    core.specialists.createProject({ id: 'quiet-p', display_name: 'Quiet' })
    expect(await autonomy.tick()).toEqual([])
  })
})

describe('questions nobody is coming to answer', () => {
  it('is answered by the company once the grace has passed, and the asker is told', async () => {
    let asked = ''
    const { services } = autonomous(async call => {
      if (call.spec.label.startsWith('question/')) { asked = call.prompt; return { structured: { answer: 'Use the fixed FlyingDrones split; mAP@0.5 is the metric.', assumption: 'that the split has not changed since March' } } }
      return { text: 'ok' }
    })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: {
      topic: 'go',
      open_questions: [{ id: 'q1', text: 'Which test split counts as the baseline?', stage_id: 'ideation', step_id: 'frame', actor: 'engineering:auto-p:default', asked_at: Date.now() - 5 * 86_400_000, escalated_at: Date.now() - 4 * 86_400_000, escalation_reason: 'engineering: nobody in the company knows which split was agreed' }],
    } })

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('question-answered')
    const q = (engine.run(run.id).run_context.open_questions as Any[])[0]!
    expect(q.answer).toContain('FlyingDrones')
    expect(q.answer, 'the asker is told where the answer came from').toContain('Answered by the company')
    expect(q.answered_by).toContain('management:')
    expect(asked).toContain('escalated to the human')
    // The asker hears about it through the ordinary message path.
    const msgs = core.store.messages.list({ project_id: 'auto-p' })
    expect(msgs.some(m => m.kind === 'answer' && m.to === 'engineering:auto-p:default')).toBe(true)
  })

  it('gives the human days, not the gate grace, before answering in their place', async () => {
    const { services } = autonomous(async () => ({ structured: { answer: 'no' } }))
    const { engine, autonomy } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: {
      topic: 'go',
      open_questions: [
        { id: 'q_day', text: 'Fund the next leg?', stage_id: 'ideation', step_id: 'frame', actor: 'engineering:auto-p:default', asked_at: Date.now() - 86_400_000, escalated_at: Date.now() - 86_400_000, escalation_reason: 'scientific: only the human can fund it' },
        { id: 'q_old', text: 'Which split?', stage_id: 'ideation', step_id: 'frame', actor: 'engineering:auto-p:default', asked_at: Date.now() - 5 * 86_400_000, escalated_at: Date.now() - 4 * 86_400_000, dismissed_at: Date.now(), dismissed_by: 'human' },
      ],
    } })
    expect((await autonomy.tick()).filter(a => a.action === 'question-answered')).toHaveLength(0)
    expect((engine.run(run.id).run_context.open_questions as Any[]).every(q => !q.answer)).toBe(true)
  })

  it('leaves a question that was never escalated to the run itself', async () => {
    const { services } = autonomous(async () => ({ structured: { answer: 'no' } }))
    const { engine, autonomy } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: {
      topic: 'go',
      open_questions: [{ id: 'q2', text: 'Which split?', stage_id: 'ideation', step_id: 'frame', actor: 'engineering:auto-p:default', asked_at: Date.now() }],
    } })
    expect((await autonomy.tick()).filter(a => a.action === 'question-answered')).toHaveLength(0)
  })
})

describe('the whole loop, with nobody watching', () => {
  it('blocks a gate, reworks the stage with the feedback in the prompt, passes it, and moves on', async () => {
    const prompts: string[] = []
    let blocked = false
    const { services } = autonomous(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return abstains
      // The chairman blocks the first gate it sees and approves what comes back.
      if (call.spec.label.startsWith('chairman/')) {
        if (!blocked) { blocked = true; return { structured: { outcome: 'blocked', reason: 'no negative control: name the split you did NOT train on' } } }
        return { structured: { outcome: 'approved', reason: 'the negative control is there now' } }
      }
      if (call.spec.label.includes('/ideation/')) prompts.push(call.prompt)
      return works(call, tools)
    })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the first gate')

    // 1. The company decides its own gate — and blocks it.
    await autonomy.tick()
    expect(core.store.audit.list({ type: 'decision/blocked' }).length).toBe(1)

    // 2. The block is an instruction: the stage runs again with the feedback in the prompt, without anyone asking.
    await until(() => prompts.some(x => x.includes('Gate feedback to work in')), 'the stage to be reworked with the feedback')
    expect(prompts.find(x => x.includes('Gate feedback to work in'))).toContain('negative control')

    // 3. The reworked stage proposes again and the company approves it; the run moves to the next stage.
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the reworked gate')
    await autonomy.tick()
    await until(() => engine.run(run.id).completed_stages.includes('ideation'), 'the stage to be behind it')
    expect(engine.run(run.id).current_stage_id, 'the run went on by itself').not.toBe('ideation')
    // Nobody human decided anything along the way.
    expect(core.store.decisions.list({}).every(d => !d.decided_by.startsWith('human'))).toBe(true)
  })
})

describe('one run finished is the next one started', () => {
  it('asks management again the moment a run is done, and stops when the goal is reached', async () => {
    const asked: string[] = []
    const { services } = autonomous(async (call, tools) => {
      if (call.spec.label.startsWith('autonomy/')) {
        asked.push(call.prompt)
        return asked.length > 1
          ? { structured: { action: 'goal_reached', reason: 'the measurement is published' } }
          : { structured: { action: 'start', process_id: 'one-shot', brief: 'measure it', budget_cap_usd: 5, reason: 'nothing is measured yet' } }
      }
      return works(call, tools)
    })
    const { autonomy, engine, core } = services
    // One stage, no gate: the run finishes by itself, which is what the nudge is about.
    core.store.processes.put(parseProcess({
      id: 'one-shot', version: '1.0.0', display_name: 'Measure it once', kind: 'project',
      stages: [{ id: 'measure', display_name: 'Measure', owner: 'engineering', metadata: { description: 'Measure the baseline and publish the number.' }, gate: { type: 'none' }, steps: [] }],
    }))
    withGoal(services, 'auto-p', 'Measure the baseline and write it up.')

    await autonomy.tick()
    const run = engine.listRuns({ project_id: 'auto-p' }).find(r => r.process_id === 'one-shot')!
    await until(() => engine.run(run.id).state === 'completed', `the run to finish (${engine.run(run.id).state})`)

    // Finishing is what makes the company look again: management is asked a second time, and says the goal is met.
    for (let i = 0; i < 10 && !core.store.audit.list({ type: 'autonomy/goal-reached' }).length; i++) { await autonomy.tick(); await new Promise(r => setTimeout(r, 20)) }
    expect(asked.length, 'management was asked again after the run finished').toBeGreaterThan(1)
    expect(core.store.audit.list({ type: 'autonomy/goal-reached' })).toHaveLength(1)
    expect(core.store.decisions.list({}).every(d => !d.decided_by.startsWith('human'))).toBe(true)
  })
})

describe('a company with nothing to do', () => {
  it('is not asked again every tick when management says there is nothing sensible to start', async () => {
    let asks = 0
    const { services } = autonomous(async call => {
      if (call.spec.label.startsWith('autonomy/')) { asks++; return { structured: { action: 'wait', reason: 'the last run is still being reviewed elsewhere' } } }
      return { text: 'ok' }
    }, { autonomyPolicy: { nextStepBackoffMs: 3_600_000, gateGraceMs: 0 } })
    const { autonomy } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')

    await autonomy.tick()
    await autonomy.tick()
    await autonomy.tick()
    expect(asks, 'asked once, then held off').toBe(1)
  })

  it('asks again as soon as a run finishes, whatever it said before', async () => {
    let asks = 0
    const { services } = autonomous(async call => {
      if (call.spec.label.startsWith('autonomy/')) { asks++; return { structured: { action: 'wait', reason: 'nothing yet' } } }
      return { text: 'ok' }
    }, { autonomyPolicy: { nextStepBackoffMs: 3_600_000, gateGraceMs: 0 } })
    const { autonomy } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    await autonomy.tick()
    expect(asks).toBe(1)
    autonomy.nudge(5)
    await new Promise(r => setTimeout(r, 60))
    expect(asks, 'a finished run is new information').toBe(2)
  })
})

describe('one bad decision does not stop the company', () => {
  it('records a gate it may not decide and carries on with the rest of the tick', async () => {
    const { services } = autonomous(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return abstains
      if (call.spec.label.startsWith('chairman/')) return { structured: { outcome: 'approved', reason: 'fine' } }
      return works(call, tools)
    })
    const { engine, autonomy, core, decisions } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the gate')
    const p = core.store.proposals.list({ run_id: run.id, status: 'pending' })[0]!
    // The gate's own rules refuse the decider the supervisor picked (author ≠ reviewer, or a gate type it may not decide).
    decisions.decide = (async () => { throw new Error('Author≠Reviewer: the only authority left wrote this') }) as never

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('gate-undecidable')
    expect(core.store.proposals.require(p.id).status, 'the gate is still open for the human').toBe('pending')
    expect(core.store.audit.list({ type: 'autonomy/gate-undecidable' })).toHaveLength(1)
  })
})

describe('what happened in a project', () => {
  it('reads back who did what, newest first, each row pointing at the work', async () => {
    const { services, ctx } = autonomous(async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) return abstains
      if (call.spec.label.startsWith('chairman/')) return { structured: { outcome: 'approved', reason: 'good' } }
      return works(call, tools)
    })
    const { engine, autonomy, core, decisions, meetings } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => engine.run(run.id).state === 'waiting_gate', 'the gate')
    await autonomy.tick()

    const api = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
    const { rows } = await api.ops.get('projects.activity')!({ id: 'auto-p' }) as { rows: Any[] }
    expect(rows.length).toBeGreaterThan(3)
    expect(rows.map(r => r.at)).toEqual([...rows.map(r => r.at)].sort((a, b) => b - a))
    // The work itself: a step with the persona that ran it, an artefact it published, and the gate the company decided.
    const step = rows.find(r => r.kind.startsWith('step-'))!
    expect(step.actor).toContain(':auto-p:')
    expect(step.run_id).toBe(run.id)
    expect(rows.some(r => r.kind === 'artefact' && r.artefact_id)).toBe(true)
    const gate = rows.find(r => r.kind.startsWith('gate-'))!
    expect(gate.proposal_id).toBeDefined()
    expect(gate.actor, 'the gate was decided by the company, not a human').not.toContain('human')
  })
})

describe('a run that spent its tokens', () => {
  it('has the bound that stopped it doubled instead of being resumed into the same wall', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 0, maxUsageRaises: 1 } })
    const { engine, autonomy, core, decisions } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => ['waiting_gate', 'failed'].includes(engine.run(run.id).state), 'the stage to finish')
    for (const p of decisions.pending()) decisions.withdraw(p.id, 'human', 'not what this test is about')
    engine.setUsageCap(run.id, 100_000, 'human')
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_usage', last_error: 'run spent its Usage cap', waiting_proposal_id: undefined as never, run_context: { ...engine.run(run.id).run_context, usage_block: { scope: 'run', used_tokens: 100_000, cap_tokens: 100_000 } } })

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action)).toContain('usage-raised')
    expect(core.runUsageCap(run.id)).toBe(200_000)
    expect(engine.run(run.id).run_context.autonomy_resumes, 'a raise is not one of the plain resumes').toBeUndefined()

    // The bound on the raises holds.
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_usage', last_error: 'run spent its Usage cap' })
    expect((await autonomy.tick()).filter(a => a.action === 'usage-raised')).toHaveLength(0)
  })

  it('is simply resumed when the bound that stopped it is gone: there is nothing left to double', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 0, maxUsageRaises: 1 } })
    const { engine, autonomy, core, decisions } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => ['waiting_gate', 'failed'].includes(engine.run(run.id).state), 'the stage to finish')
    for (const p of decisions.pending()) decisions.withdraw(p.id, 'human', 'not what this test is about')
    // Stopped by a cap somebody has since cleared — what every run parked in `blocked_usage` looks like after the
    // company default went unlimited (ADR 0025). Doubling zero is no raise, so the run would sit there for good.
    engine.setUsageCap(run.id, 0, 'human')
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_usage', last_error: 'run spent its Usage cap', waiting_proposal_id: undefined as never, run_context: { ...engine.run(run.id).run_context, usage_block: { scope: 'run', used_tokens: 100_000, cap_tokens: 100_000 } } })

    const acted = await autonomy.tick()
    expect(acted.map(a => a.action), 'a plain resume is not reported as a raise that never happened').toContain('run-resumed')
    expect(acted.map(a => a.action)).not.toContain('usage-raised')
    expect(engine.run(run.id).state, 'a run nothing bounds is executing, not blocked').not.toBe('blocked_usage')
    expect(engine.run(run.id).run_context.usage_block, 'the bound it is no longer stopped by is cleared').toBeUndefined()
    expect(core.runUsageCap(run.id), 'nothing was invented to raise').toBe(0)
    expect(engine.run(run.id).run_context.autonomy_usage_raises, 'a resume over a dead bound spends no raise').toBeUndefined()
  })

  it('is resumed over a dead bound even after it spent its raises: the raises bounded a wall that is gone', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 0, maxUsageRaises: 1 } })
    const { engine, autonomy, core, decisions } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => ['waiting_gate', 'failed'].includes(engine.run(run.id).state), 'the stage to finish')
    for (const p of decisions.pending()) decisions.withdraw(p.id, 'human', 'not what this test is about')
    engine.setUsageCap(run.id, 0, 'human')
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_usage', last_error: 'run spent its Usage cap', waiting_proposal_id: undefined as never, run_context: { ...engine.run(run.id).run_context, autonomy_usage_raises: 1, usage_block: { scope: 'run', used_tokens: 100_000, cap_tokens: 100_000 } } })

    expect((await autonomy.tick()).map(a => a.action)).toContain('run-resumed')
    expect(engine.run(run.id).state).not.toBe('blocked_usage')
  })

  it('has the stage split raised when that is what bit, and the run cap left alone', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 0, maxUsageRaises: 1 } })
    const { engine, autonomy, core } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    engine.setUsageCap(run.id, 1_000_000, 'human')
    engine.setStageUsageCap(run.id, 'ideation', 50_000, 'human')
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_usage', last_error: 'stage spent its split', waiting_proposal_id: undefined as never, run_context: { ...engine.run(run.id).run_context, usage_block: { scope: 'stage', stage_id: 'ideation', used_tokens: 50_000, cap_tokens: 50_000 } } })

    expect((await autonomy.tick()).map(a => a.action)).toContain('usage-raised')
    expect(engine.run(run.id).run_context.stage_usage_caps).toEqual({ ideation: 100_000 })
    expect(core.runUsageCap(run.id), 'the run never lacked tokens, so its cap is untouched').toBe(1_000_000)
  })

  it('forgets nothing when the resume is refused: the bound that stopped the run is still named, and no raise is spent', async () => {
    const { services } = autonomous(works, { autonomyPolicy: { gateGraceMs: 0, maxUsageRaises: 3 } })
    const { engine, autonomy, core, decisions } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    await until(() => ['waiting_gate', 'failed'].includes(engine.run(run.id).state), 'the stage to finish')
    for (const p of decisions.pending()) decisions.withdraw(p.id, 'human', 'not what this test is about')
    engine.setUsageCap(run.id, 100_000, 'human')
    const block = { scope: 'run', used_tokens: 100_000, cap_tokens: 100_000 }
    core.store.runs.put({ ...engine.run(run.id), state: 'blocked_usage', last_error: 'run spent its Usage cap', waiting_proposal_id: undefined as never, run_context: { ...engine.run(run.id).run_context, usage_block: block } })
    // The engine refuses this run's state — the one case the old order lost the block over.
    const refuse = () => { throw new Error('Run is in a state this test refuses to resume') }
    const original = engine.resume.bind(engine)
    ;(engine as unknown as { resume: typeof engine.resume }).resume = refuse as unknown as typeof engine.resume

    expect((await autonomy.tick()).map(a => a.action), 'a refused resume is not an action').not.toContain('usage-raised')
    expect(engine.run(run.id).run_context.usage_block, 'the console can still say which bound stopped it').toEqual(block)
    expect(engine.run(run.id).run_context.autonomy_usage_raises, 'a raise nobody got the benefit of is not counted').toBeUndefined()
    ;(engine as unknown as { resume: typeof engine.resume }).resume = original
  })

  it('sets and clears a stage split for one run only', async () => {
    const { services } = autonomous(works)
    const { engine } = services
    withGoal(services, 'auto-p', 'Beat the baseline.')
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'auto-p', run_context: { topic: 'go' } })
    engine.setStageUsageCap(run.id, 'ideation', 32_000, 'human')
    expect(engine.run(run.id).run_context.stage_usage_caps).toEqual({ ideation: 32_000 })
    expect(engine.runDetail(run.id).by_stage.ideation!.tokens).toMatchObject({ usage_cap_tokens: 32_000 })
    engine.setStageUsageCap(run.id, 'ideation', undefined, 'human')
    expect(engine.run(run.id).run_context.stage_usage_caps).toBeUndefined()
    expect(engine.runDetail(run.id).by_stage.ideation!.tokens).not.toHaveProperty('usage_cap_tokens')
  })
})
