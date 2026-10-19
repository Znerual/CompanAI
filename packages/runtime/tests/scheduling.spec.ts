/** Scheduling: the drain cap on a persona inside a stage, and the Priority a run's work carries. */
import { describe, expect, it } from 'vitest'
import { runPriority } from '@companai/domain'
import { makeServices, type Script } from './harness.ts'

const script: Script = async () => ({ structured: { action: 'decline', reason: 'not now' } })

const request = (id: string, to: string) => ({
  id, project_id: 'drain-p', channel_id: 'test-channel', from: 'management:drain-p:default', to,
  kind: 'request' as const, text: `question ${id}`, artefact_ids: [], read_by: [], created_at: Date.now(),
})

/** A project whose personas exist and can reach each other: replies need a topology. */
function wire(core: { specialists: { resolveActor: (r: string, p: string) => unknown }; collaboration: { ensureTopology: (p: string) => unknown } }): void {
  for (const role of ['management', 'scientific', 'engineering']) core.specialists.resolveActor(role, 'drain-p')
  core.collaboration.ensureTopology('drain-p')
}

async function settle(check: () => boolean, what: string): Promise<void> {
  const t0 = Date.now()
  while (!check()) {
    if (Date.now() - t0 > 8000) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 15))
  }
}

describe('the drain cap', () => {
  it('lets a persona inside a stage answer its share of a gap and parks the rest until the next one', async () => {
    const { services } = makeServices(script, {}, { agents: { replyDrainPerGap: 2 } })
    const { core } = services
    wire(core as never)
    const actor = 'scientific:drain-p:default'
    const answered = () => core.store.messages.list({ project_id: 'drain-p', kind: 'answer' }).length
    const parked = () => core.store.audit.list({ type: 'schedule/reply-parked' }).length

    const leave = core.scheduler.enterStage([actor])
    for (const id of ['m1', 'm2', 'm3']) core.scheduler.onMessage(core.store.messages.put(request(id, actor)))
    await settle(() => answered() === 2 && parked() === 1, 'two answers and one parked message')

    // A step of that persona ends: a new gap, so the parked message is scheduled again.
    core.scheduler.beginStep(actor, 'step work of run r1')
    core.scheduler.endStep(actor)
    await settle(() => answered() === 3, 'the parked message answered in the next gap')
    leave()
  })

  it('leaves personas outside a stage uncapped', async () => {
    const { services } = makeServices(script, {}, { agents: { replyDrainPerGap: 1 } })
    const { core } = services
    wire(core as never)
    const actor = 'scientific:drain-p:default'
    for (const id of ['n1', 'n2', 'n3']) core.scheduler.onMessage(core.store.messages.put(request(id, actor)))
    await settle(() => core.store.messages.list({ project_id: 'drain-p', kind: 'answer' }).length === 3, 'every message answered')
    expect(core.store.audit.list({ type: 'schedule/reply-parked' })).toHaveLength(0)
  })

  it('releases what the cap parked when the stage is over', async () => {
    const { services } = makeServices(script, {}, { agents: { replyDrainPerGap: 0 } })
    const { core } = services
    wire(core as never)
    const actor = 'engineering:drain-p:default'
    const leave = core.scheduler.enterStage([actor])
    core.scheduler.onMessage(core.store.messages.put(request('k1', actor)))
    await settle(() => core.store.audit.list({ type: 'schedule/reply-parked' }).length === 1, 'the message parked')
    leave()
    await settle(() => core.store.messages.list({ project_id: 'drain-p', kind: 'answer' }).length === 1, 'the message answered once the stage is over')
  })
})

describe('a request to a person', () => {
  it('starts no reply job: the person answers in the console', () => {
    const { services } = makeServices(script)
    const { core } = services
    wire(core as never)
    for (const to of ['human', 'human:ruzickal']) {
      const m = core.store.messages.put(request(`h-${to}`, to))
      expect(core.scheduler.needsReply(m)).toBe(false)
      expect(core.scheduler.onMessage(m)).toBeUndefined()
    }
    expect(core.store.jobs.list({ kind: 'message-reply' })).toHaveLength(0)
  })
})

describe('measuring a step', () => {
  it('writes the Turn wait and the Endpoint queue on every step run, and a run may be given a Priority override', async () => {
    const { services } = makeServices(async () => ({ text: 'nothing published' }))
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    await engine.executeStageNow(run.id)
    const steps = core.store.stepRuns.list({ run_id: run.id })
    expect(steps.length).toBeGreaterThan(0)
    for (const st of steps) expect(st.waited_ms, `step ${st.step_id} carries its Turn wait`).toBeTypeOf('number')

    expect(core.priorityOf(engine.run(run.id))).toBe('foreground')
    engine.setPriority(run.id, 'background', 'human')
    expect(core.priorityOf(engine.run(run.id))).toBe('background')
    engine.setPriority(run.id, undefined, 'human')
    expect(engine.run(run.id).run_context.priority).toBeUndefined()
    expect(core.priorityOf(engine.run(run.id))).toBe('foreground')
  })
})

describe('Priority', () => {
  it('is background for what the company runs on itself, foreground for project work', () => {
    expect(runPriority({ kind: 'project' }, { run_context: {} })).toBe('foreground')
    expect(runPriority({ kind: 'company' }, { run_context: {} })).toBe('background')
    expect(runPriority({ kind: 'project', auto_execute: true }, { run_context: {} })).toBe('background')
  })

  it('takes the run override over what the process implies', () => {
    expect(runPriority({ kind: 'company' }, { run_context: { priority: 'foreground' } })).toBe('foreground')
    expect(runPriority({ kind: 'project' }, { run_context: { priority: 'background' } })).toBe('background')
  })
})
