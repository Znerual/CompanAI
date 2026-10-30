/** Letting the work in flight finish before the process goes away. */
import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'
import { recoverAfterRestart } from '../src/recovery.ts'
import { ProcessError } from '@companai/domain'

function core() {
  return makeServices(async () => ({ text: 'ok' })).services.core
}

/** A job that finishes when we say so, so a drain can be observed mid-flight. */
function held() {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  return { gate, release }
}

describe('drain', () => {
  it('waits for a job that is already running', async () => {
    const c = core()
    const { gate, release } = held()
    let finished = false
    c.startJob('stage-execution', 'slow', 'human', {}, async () => { await gate; finished = true })

    const drain = c.drain({ timeoutMs: 5000 })
    expect(finished).toBe(false)
    release()
    const report = await drain
    expect(finished).toBe(true)
    expect(report).toMatchObject({ waited_for: 1, finished: 1, still_running: 0, timed_out: false })
  })

  it('lets a job that settles after the store closed do so without taking the process down', async () => {
    // The shape a restart produces: the agents are disposed, every turn in flight rejects, and the store is closed
    // in the same disposer — so the job's own bookkeeping ran against a closed database, threw `database is not
    // open` from inside a promise nobody awaits, and the shutdown ended in `dsh: fatal load failure`.
    const c = core()
    const { gate, release } = held()
    const { done } = c.startJob('stage-execution', 'interrupted by the restart', 'human', {}, async () => {
      await gate
      throw new Error('aborted ({"kind":"disposed"})')
    })
    c.store.close()
    release()
    const job = await done
    expect(job.status, 'the last status it managed to write stands').toBe('running')
  })

  it('lets a job that succeeds after the store closed settle just as quietly', async () => {
    const c = core()
    const { gate, release } = held()
    const { done } = c.startJob('stage-execution', 'finished as the lights went out', 'human', {}, async () => { await gate; return { ok: true } })
    c.store.close()
    release()
    await expect(done).resolves.toMatchObject({ status: 'running' })
  })

  it('tears down in order: agents first, then the jobs they were running get a moment to write, then the store', async () => {
    // The disposer used to dispose the agents and close the store in one step, so a job whose turn had just been
    // aborted found the database closed when it went to write `failed`. Here the store waits for what is in flight.
    const c = core()
    const { gate, release } = held()
    const { done } = c.startJob('stage-execution', 'settling on the way down', 'human', {}, async () => { await gate; throw new Error('aborted ({"kind":"disposed"})') })
    const closing = c.teardown({ settleMs: 1000 })
    release()
    await closing
    expect(c.store.closed).toBe(true)
    expect((await done).status, 'the failure was written before the store closed').toBe('failed')
  })

  it('does not wait forever for a job that will not settle', async () => {
    const c = core()
    c.startJob('stage-execution', 'never settles', 'human', {}, () => new Promise(() => {}))
    const t0 = Date.now()
    await c.teardown({ settleMs: 50 })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(c.store.closed).toBe(true)
  })

  it('returns at once when nothing is in flight', async () => {
    const report = await core().drain({ timeoutMs: 5000 })
    expect(report).toMatchObject({ waited_for: 0, finished: 0, still_running: 0, timed_out: false })
  })

  it('refuses new work once draining, naming the reason', async () => {
    const c = core()
    await c.drain({ timeoutMs: 5000 })
    expect(c.draining).toBe(true)
    expect(() => c.startJob('stage-execution', 'late', 'human', {}, async () => undefined))
      .toThrow(/draining/i)
    try {
      c.startJob('stage-execution', 'late', 'human', {}, async () => undefined)
    } catch (error) {
      expect((error as ProcessError).code).toBe('DRAINING')
    }
  })

  it('does not start a job it refused', async () => {
    const c = core()
    await c.drain({ timeoutMs: 5000 })
    let ran = false
    expect(() => c.startJob('stage-execution', 'late', 'human', {}, async () => { ran = true })).toThrow()
    await new Promise(r => setTimeout(r, 10))
    expect(ran).toBe(false)
    expect(c.store.jobs.list({}).some(j => j.title === 'late')).toBe(false)
  })

  it('gives up on a job that will not finish, and says which', async () => {
    const c = core()
    const { release } = held()
    c.startJob('stage-execution', 'stuck', 'human', {}, async () => { await new Promise(() => undefined) })

    const report = await c.drain({ timeoutMs: 50 })
    expect(report).toMatchObject({ waited_for: 1, finished: 0, still_running: 1, timed_out: true })
    expect(report.running.map(j => j.title)).toEqual(['stuck'])
    release()
  })

  it('counts a job that fails as finished: it is no longer in flight', async () => {
    const c = core()
    c.startJob('stage-execution', 'doomed', 'human', {}, async () => { throw new Error('nope') })
    const report = await c.drain({ timeoutMs: 5000 })
    expect(report).toMatchObject({ finished: 1, still_running: 0, timed_out: false })
  })

  it('lets work start again after undrain, so a deploy that aborts does not strand the company', async () => {
    const c = core()
    await c.drain({ timeoutMs: 5000 })
    expect(c.draining).toBe(true)
    c.undrain()
    expect(c.draining).toBe(false)
    const { job } = c.startJob('stage-execution', 'after', 'human', {}, async () => undefined)
    expect(job.id).toBeTruthy()
  })

  it('records the drain and the undrain, because a company that stopped taking work should say when', async () => {
    const c = core()
    await c.drain({ timeoutMs: 5000 })
    c.undrain()
    const types = c.store.db.prepare('SELECT type FROM audit').all().map((r: { type: string }) => r.type)
    expect(types).toContain('system/draining')
    expect(types).toContain('system/drained')
    expect(types).toContain('system/undrained')
  })
})

describe('the restart-recovery counter', () => {
  it('goes back to zero when a stage finishes, so "in a row" is what it counts', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    const run = c.store.runs.put({ id: 'run_r', process_id: 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: { restart_recoveries: 2, topic: 'keep me' }, stage_attempt: {}, created_at: 0, updated_at: 0 } as never)
    services.engine.clearRestartRecoveries(run.id)
    const after = c.store.runs.require(run.id)
    expect(after.run_context.restart_recoveries).toBeUndefined()
    expect(after.run_context.topic).toBe('keep me')
  })

  it('is cleared when a person resumes the run, because they are not a restart', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    c.store.runs.put({ id: 'run_s', process_id: 'p', process_version: '1', state: 'failed', completed_stages: [], participants: [], run_context: { restart_recoveries: 3 }, stage_attempt: {}, created_at: 0, updated_at: 0 } as never)
    services.engine.resume('run_s', 'human')
    expect(c.store.runs.require('run_s').run_context.restart_recoveries).toBeUndefined()
  })

  it('and so is the deploy-park tally: what a person resumed is a fresh try, not the fourth park', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    c.store.runs.put({ id: 'run_t', process_id: 'p', process_version: '1', state: 'failed', completed_stages: [], participants: [], run_context: { deploy_parks: 4 }, stage_attempt: {}, created_at: 0, updated_at: 0 } as never)
    services.engine.resume('run_t', 'human')
    expect(c.store.runs.require('run_t').run_context.deploy_parks).toBeUndefined()
  })
})

describe('a planned stop is not an interruption', () => {
  /** A company that was drained, then restarted: a fresh boot reading the store the drain left behind. */
  function drained() {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    return services
  }

  it('leaves a mark saying the stop was asked for', async () => {
    const s = drained()
    expect(s.core.plannedStop()).toBe(false)
    await s.core.drain({ timeoutMs: 1000 })
    expect(s.core.plannedStop()).toBe(true)
  })

  it('takes the mark back when the deploy is called off', async () => {
    const s = drained()
    await s.core.drain({ timeoutMs: 1000 })
    s.core.undrain()
    expect(s.core.plannedStop()).toBe(false)
  })

  it('does not count a planned stop against the restart cap', async () => {
    const s = drained()
    const run = s.core.store.runs.put({ id: 'run_p', process_id: 'p', process_version: '1', state: 'executing', completed_stages: [], participants: [], run_context: { restart_recoveries: 2 }, stage_attempt: {}, created_at: 0, updated_at: 0 } as never)
    await s.core.drain({ timeoutMs: 1000 })

    const report = recoverAfterRestart(s, { recover: true })
    expect(report.planned_stop).toBe(true)
    expect(report.runs_given_up).toEqual([])
    expect(report.runs_reexecuted).toContain(run.id)
    expect(s.core.store.runs.require(run.id).run_context.restart_recoveries).toBe(2)
  })

  it('still gives up on a run that an unplanned crash caught too often', () => {
    const s = drained()
    s.core.store.runs.put({ id: 'run_q', process_id: 'p', process_version: '1', state: 'executing', completed_stages: [], participants: [], run_context: { restart_recoveries: 3 }, stage_attempt: {}, created_at: 0, updated_at: 0 } as never)
    const report = recoverAfterRestart(s, { recover: true })
    expect(report.planned_stop).toBe(false)
    expect(report.runs_given_up).toEqual(['run_q'])
  })

  it('says the work was paused rather than that it failed', async () => {
    const s = drained()
    s.core.store.jobs.put({ id: 'job_p', kind: 'stage-execution', title: 'mid-stage', status: 'running', requested_by: 'human', ref: { run_id: 'run_p' }, created_at: 0, updated_at: 0 } as never)
    await s.core.drain({ timeoutMs: 1000 })
    recoverAfterRestart(s, { recover: true })
    expect(s.core.store.jobs.require('job_p').error).toMatch(/planned/i)
  })

  it('clears the mark once it has been acted on, so the next crash counts again', async () => {
    const s = drained()
    await s.core.drain({ timeoutMs: 1000 })
    recoverAfterRestart(s, { recover: true })
    expect(s.core.plannedStop()).toBe(false)
  })
})

describe('a run parked for a deploy comes back by itself', () => {
  function parked(overrides = {}) {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    services.core.store.runs.put({ id: 'run_parked', process_id: 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, current_stage_id: 'draft', created_at: 0, updated_at: 0, ...overrides } as never)
    return services
  }

  it('parks with a reason that says why, and stops the run', () => {
    const s = parked()
    const run = s.engine.parkForDeploy('run_parked', 'rolling out the drain')
    expect(run.state).toBe('interrupted')
    expect(String(run.run_context.interrupt_reason)).toMatch(/^paused for deploy/)
  })

  it('is picked up on the next boot and put back to work once the boot is ready', async () => {
    const s = parked()
    s.engine.parkForDeploy('run_parked')
    const report = recoverAfterRestart(s, { recover: true, readyAfterMs: 0 })
    expect(report.runs_unparked).toEqual(['run_parked'])
    expect(s.core.store.runs.require('run_parked').state, 'parked until the boot is ready').toBe('interrupted')
    await new Promise(r => setTimeout(r, 10))
    const after = s.core.store.runs.require('run_parked')
    expect(after.state).toBe('running')
    expect(after.run_context.interrupt_reason).toBeUndefined()
  })

  it('leaves a run a person interrupted exactly where they left it', () => {
    const s = parked()
    s.engine.interrupt('run_parked', 'I want to read the draft first', 'human')
    const report = recoverAfterRestart(s, { recover: true })
    expect(report.runs_unparked).toEqual([])
    expect(s.core.store.runs.require('run_parked').state).toBe('interrupted')
  })

  it('does not unpark when recovery is switched off', () => {
    const s = parked()
    s.engine.parkForDeploy('run_parked')
    const report = recoverAfterRestart(s, { recover: false })
    expect(report.runs_unparked).toEqual([])
    expect(s.core.store.runs.require('run_parked').state).toBe('interrupted')
  })
})

describe('what a drain could not wait out', () => {
  it('parks the runs behind the jobs it gave up on, so they come back after the deploy', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    c.store.runs.put({ id: 'run_slow', process_id: 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, current_stage_id: 'draft', created_at: 0, updated_at: 0 } as never)
    c.startJob('stage-execution', 'stuck', 'human', { run_id: 'run_slow' }, async () => { await new Promise(() => undefined) })

    const parked: string[] = []
    const report = await c.drain({ timeoutMs: 50, park: id => { parked.push(id); services.engine.parkForDeploy(id, 'still running when the drain timed out') } })
    expect(report.timed_out).toBe(true)
    expect(parked).toEqual(['run_slow'])
    expect(c.store.runs.require('run_slow').state).toBe('interrupted')
    expect(report.parked).toEqual(['run_slow'])
  })

  it('parks nothing when everything finished in time', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const report = await services.core.drain({ timeoutMs: 1000, park: () => { throw new Error('should not park') } })
    expect(report.parked).toEqual([])
  })
})

describe('a drain that did not finish is not a clean stop', () => {
  it('does not claim the stop was planned when work was still running', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    c.startJob('stage-execution', 'stuck', 'human', {}, async () => { await new Promise(() => undefined) })
    const report = await c.drain({ timeoutMs: 50 })
    expect(report.timed_out).toBe(true)
    expect(c.plannedStop()).toBe(false)
  })

  it('claims it when everything finished', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    await services.core.drain({ timeoutMs: 1000 })
    expect(services.core.plannedStop()).toBe(true)
  })

  it('never reports finishing fewer than none', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    c.store.jobs.put({ id: 'job_ghost', kind: 'stage-execution', title: 'left over', status: 'running', requested_by: 'human', ref: {}, created_at: 0, updated_at: 0 } as never)
    const report = await c.drain({ timeoutMs: 50 })
    expect(report.finished).toBeGreaterThanOrEqual(0)
    expect(report.waited_for).toBe(0)
  })
})

describe('a run that is parked by every deploy is eventually given up on', () => {
  function parkedRun(parks: number) {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    services.core.store.runs.put({ id: 'run_stuck', process_id: 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: { deploy_parks: parks, restart_recoveries: 4 }, stage_attempt: {}, current_stage_id: 'draft', created_at: 0, updated_at: 0 } as never)
    services.engine.parkForDeploy('run_stuck')
    return services
  }

  it('counts parks on their own tally, not against the crash cap', () => {
    const s = parkedRun(0)
    recoverAfterRestart(s, { recover: true })
    const ctx = s.core.store.runs.require('run_stuck').run_context
    expect(ctx.deploy_parks).toBe(1)
    // A run parked by a deploy did not crash, so a crash tally it was already carrying is left untouched.
    expect(ctx.restart_recoveries).toBe(4)
  })

  it('stops re-entering it past the cap', () => {
    const s = parkedRun(3)
    const report = recoverAfterRestart(s, { recover: true })
    expect(report.runs_unparked).toEqual([])
    expect(report.runs_given_up).toEqual(['run_stuck'])
    expect(s.core.store.runs.require('run_stuck').state).toBe('failed')
  })
})

describe('taking work again', () => {
  it('re-drives what the drain turned away, so an abandoned deploy does not park the company', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    let redriven = 0
    c.onUndrain(() => { redriven++ })
    await c.drain({ timeoutMs: 1000 })
    c.undrain()
    expect(redriven).toBe(1)
  })

  it('does not re-drive when there was nothing to take back', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    let redriven = 0
    services.core.onUndrain(() => { redriven++ })
    services.core.undrain()
    expect(redriven).toBe(0)
  })
})

describe('the autonomy loop while draining', () => {
  it('does nothing, rather than starting work the restart will cut off', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    await services.core.drain({ timeoutMs: 1000 })
    expect(await services.autonomy.tick()).toEqual([])
  })
})

describe('the idle scheduler while draining', () => {
  it('leaves a deferred run waiting, so the undrain does not start every one of them at once', async () => {
    // It used to take the deferred mark off and then find it could not execute: the run sat `running` with no job,
    // no longer counted as deferred, and the next tick took the mark off the next one. A 44 h drain on the box
    // would have stripped them all, and the undrain re-drives every running run, past the housekeeping lanes.
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    c.store.runs.put({ id: 'run_later', process_id: 'reflection', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: { deferred: true }, stage_attempt: {}, current_stage_id: 'reflect', created_at: 0, updated_at: 0 } as never)
    await c.drain({ timeoutMs: 1000 })
    expect(await c.memory.scheduleIfIdle()).toBeUndefined()
    expect(c.store.runs.require('run_later').run_context.deferred).toBe(true)
    expect(c.store.audit.list({ type: 'process/deferred-started' })).toEqual([])
  })
})

describe('a boot that never became ready is a boot failure, not a crash of the run', () => {
  function executing(recoveries = 2) {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    services.core.store.runs.put({ id: 'run_b', process_id: 'p', process_version: '1', state: 'executing', completed_stages: [], participants: [], run_context: { restart_recoveries: recoveries }, stage_attempt: {}, created_at: 0, updated_at: 0 } as never)
    services.core.store.jobs.put({ id: 'job_b', kind: 'stage-execution', title: 'mid-stage', status: 'running', requested_by: 'human', ref: { run_id: 'run_b' }, created_at: 0, updated_at: 0 } as never)
    return services
  }
  const tick = (ms: number) => new Promise(r => setTimeout(r, ms))

  it('counts the first unplanned stop as a crash: nothing says the previous boot did not come up', () => {
    const s = executing()
    const report = recoverAfterRestart(s, { recover: true, readyAfterMs: 60_000 })
    expect(report.boot_failure).toBe(false)
    expect(s.core.store.runs.require('run_b').run_context.restart_recoveries).toBe(3)
  })

  it('leaves the tally alone when the previous boot never reached ready', () => {
    const s = executing()
    recoverAfterRestart(s, { recover: true, readyAfterMs: 60_000 })
    // The process died during activation: no ready mark, and the run is still `executing`, because recovery does not
    // move it until the boot is ready.
    expect(s.core.store.runs.require('run_b').state).toBe('executing')
    s.core.store.jobs.put({ id: 'job_c', kind: 'stage-execution', title: 'mid-stage', status: 'running', requested_by: 'human', ref: { run_id: 'run_b' }, created_at: 0, updated_at: 0 } as never)
    const report = recoverAfterRestart(s, { recover: true, readyAfterMs: 60_000 })
    expect(report.boot_failure).toBe(true)
    expect(report.runs_given_up).toEqual([])
    expect(report.runs_reexecuted).toEqual(['run_b'])
    expect(s.core.store.runs.require('run_b').run_context.restart_recoveries).toBe(3)
    expect(s.core.store.jobs.require('job_c').error).toBe('interrupted by boot failure')
  })

  it('counts again once a boot has been ready', async () => {
    const s = executing()
    recoverAfterRestart(s, { recover: true, readyAfterMs: 0 })
    await tick(5)
    expect(s.core.boot()?.ready_at).toBeDefined()
    // ...and crashes again mid-stage.
    s.core.store.runs.put({ ...s.core.store.runs.require('run_b'), state: 'executing' })
    const report = recoverAfterRestart(s, { recover: true, readyAfterMs: 60_000 })
    expect(report.boot_failure).toBe(false)
    expect(s.core.store.runs.require('run_b').run_context.restart_recoveries).toBe(4)
  })

  it('does not start a stage until the boot is ready, so a dying boot burns nothing', async () => {
    const s = executing()
    const started: string[] = []
    s.engine.executeStage = ((runId: string) => { started.push(runId); return { job: {} as never, done: Promise.resolve({} as never) } }) as never
    const report = recoverAfterRestart(s, { recover: true, readyAfterMs: 40 })
    expect(report.runs_reexecuted).toEqual(['run_b'])
    expect(started).toEqual([])
    expect(s.core.store.runs.require('run_b').state, 'still as the crash left it').toBe('executing')
    await tick(80)
    expect(started).toEqual(['run_b'])
    expect(s.core.store.runs.require('run_b').state).toBe('running')
    expect(s.core.boot()?.ready_at).toBeDefined()
  })
})

describe('what a deploy would interrupt', () => {
  it('names each executing run with its stage, attempt, current step and how long the step has run', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const c = services.core
    const now = Date.now()
    c.store.runs.put({ id: 'run_i', process_id: 'experiment-series', process_version: '1', state: 'executing', current_stage_id: 'pilot', completed_stages: [], participants: [], run_context: {}, stage_attempt: { pilot: 12 }, created_at: 0, updated_at: 0 } as never)
    c.store.jobs.put({ id: 'job_i', kind: 'stage-execution', title: 'pilot', status: 'running', requested_by: 'system', ref: { run_id: 'run_i' }, created_at: now - 40 * 60_000, updated_at: 0 } as never)
    c.store.stageRuns.put({ id: 'stg_i', run_id: 'run_i', stage_id: 'pilot', attempt: 12, state: 'running', artefact_ids: [], cost_usd: 0, started_at: now - 40 * 60_000 } as never)
    c.store.stepRuns.put({ id: 'stp_i', stage_run_id: 'stg_i', run_id: 'run_i', step_id: 'implement', actor: 'software_engineer', state: 'running', artefact_ids: [], cost_usd: 0, input_tokens: 0, output_tokens: 0, tool_calls: 0, tools_used: {}, tool_errors: 0, tools_failed: {}, tool_refusals: 0, started_at: now - 36 * 60_000 } as never)
    // A job of another kind is not a stage and is not listed.
    c.store.jobs.put({ id: 'job_w', kind: 'meeting-worker', title: 'memo', status: 'running', requested_by: 'system', ref: { meeting_id: 'm' }, created_at: 0, updated_at: 0 } as never)

    const rows = services.engine.inflight()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ run_id: 'run_i', process_id: 'experiment-series', stage_id: 'pilot', attempt: 12, step_id: 'implement', actor: 'software_engineer' })
    expect(rows[0]!.step_age_ms).toBeGreaterThanOrEqual(36 * 60_000 - 1000)
    expect(rows[0]!.stage_age_ms).toBeGreaterThanOrEqual(40 * 60_000 - 1000)
  })

  it('is empty when nothing is executing', () => {
    expect(makeServices(async () => ({ text: 'ok' })).services.engine.inflight()).toEqual([])
  })
})
