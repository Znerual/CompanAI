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
