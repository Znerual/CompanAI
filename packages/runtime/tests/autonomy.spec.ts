/**
 * Autonomy: the company keeps working when nobody is watching — it decides the gates its jury left open, puts
 * runs that fell over back to work, and spends its idle time on the project goal.
 */
import { describe, expect, it } from 'vitest'
import { makeServices, type Script } from './harness.ts'
import type { CompanaiServices } from '../src/index.ts'

async function until(pred: () => boolean, what: string, ms = 8000): Promise<void> {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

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
  core.collaboration.apply(id, [{ id: `all-hands-${id}`, kind: 'broadcast', name: 'all hands', members: [...members, 'human'] }], 'human', 'decided for the test', 'project_start')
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
