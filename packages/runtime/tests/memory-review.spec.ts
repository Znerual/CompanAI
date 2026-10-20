/**
 * When the scheduler starts a memory review, and how far a review has to go.
 *
 * A review only had to get a persona under `reviewThreshold`. On the box the scientific persona sat at 41–42 for a
 * week: each review retired one memory, the next reflection added one, and the next review started the moment the
 * last one ended — five reviews in six hours and nothing else running. A review triggered by a persona's count now
 * has to bring it to `reviewTarget`, and the scheduler waits `reviewCooldownMs` after one ends.
 */
import { describe, expect, it } from 'vitest'
import { newId, type ProcessRun } from '@companai/domain'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'

const PERSONA = 'scientific:mem-p:default'

async function setup(memories: number) {
  const { services } = makeServices(async () => ({ text: 'ok' }), {}, { memory: { reviewThreshold: 3, reviewTarget: 1, reviewCooldownMs: 3600_000 } })
  const core = services.core
  core.specialists.createProject({ id: 'mem-p', display_name: 'mem-p' })
  core.specialists.resolveActor('scientific', 'mem-p')
  for (let i = 0; i < memories; i++) await core.specialists.remember(PERSONA, { title: `lesson ${i}`, content: `what stage ${i} taught`, scope: 'instance' })
  return core
}

/** A memory-review run in the store only, so nothing executes it. */
function reviewRun(core: Companai, patch: Partial<ProcessRun> = {}): ProcessRun {
  const now = Date.now()
  return core.store.runs.put({ id: newId('run'), process_id: 'memory-review', process_version: '1.0.5', state: 'executing', current_stage_id: 'curate', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: 'mem-p', initiator: 'scheduler', created_at: now, updated_at: now, ...patch } as never)
}

describe('a memory review started by a persona over the threshold', () => {
  it('names the target in the reason and the brief', async () => {
    const core = await setup(5)
    expect(core.memory.due()[0]?.reasons[0]).toContain('bring it to 1 or fewer')
    expect(core.memory.reviewTargets('mem-p')).toEqual({ [PERSONA]: { from: 5, to: 1 } })
  })

  it('is not through while the persona is above its target, even with every memory decided', async () => {
    const core = await setup(5)
    // Every memory already reviewed after the run began: nothing is undecided.
    const run = reviewRun(core, { created_at: 0, run_context: { review_targets: core.memory.reviewTargets('mem-p') } })
    for (const m of core.store.knowledge.list({ scopes: [{ scope: 'instance', owner: PERSONA }] })) await core.memory.act('psychiatrist:company:default', { action: 'keep', memory_id: m.id, reason: 'still true' })
    expect(core.memory.reviewCheck(run)).toMatch(/still holds 5 memories, target 1.*retire at least 4/)

    const ids = core.store.knowledge.list({ scopes: [{ scope: 'instance', owner: PERSONA }] }).map(m => m.id)
    for (const id of ids.slice(0, 4)) await core.memory.act('psychiatrist:company:default', { action: 'retire', memory_id: id, reason: 'superseded' })
    expect(core.memory.reviewCheck(run)).toBeUndefined()
  })
})

describe('the memory review timetable', () => {
  it('finds a review due for a cohort over its threshold, with the targets in its brief', async () => {
    const core = await setup(5)
    reviewRun(core, { state: 'completed', updated_at: Date.now() - 3601_000, created_at: Date.now() - 7200_000 })
    const answer = core.memory.dueCheck({ project_id: 'mem-p', now: Date.now() })
    expect(answer?.brief).toContain('bring it to 1 or fewer')
    expect(answer?.run_context?.review_targets).toEqual({ [PERSONA]: { from: 5, to: 1 } })
  })

  it('finds nothing due within the cooldown after a review ended, or for a lean cohort', async () => {
    const core = await setup(5)
    reviewRun(core, { state: 'completed', updated_at: Date.now() - 60_000 })
    expect(core.memory.dueCheck({ project_id: 'mem-p', now: Date.now() }), 'a review a minute ago left the persona over the threshold: the same review now would do the same').toBeNull()
    const lean = await setup(1)
    expect(lean.memory.dueCheck({ project_id: 'mem-p', now: Date.now() })).toBeNull()
  })

  it('starts the review as an occurrence of the memory review process, waiting for an idle company', async () => {
    const core = await setup(5)
    reviewRun(core, { state: 'completed', updated_at: Date.now() - 3601_000, created_at: Date.now() - 7200_000 })
    const proc = core.store.processes.require('memory-review')
    expect(proc.timetable[0]).toMatchObject({ when: 'memories-due', when_idle: true, for_each: 'project' })
    const arming = core.timetables.arming('memory-review') ?? (core.timetables.tick(Date.now()), core.timetables.arming('memory-review')!)
    const due = arming.entries[proc.timetable[0]!.id]!.next_due!
    core.timetables.tick(due)
    const started = core.store.runs.list({ process_id: 'memory-review', project_id: 'mem-p' }).find(r => r.run_context.occurrence)
    expect(started?.run_context.deferred).toBe(true)
    expect(started?.run_context.topic).toContain('Memory review for project mem-p')
  })
})
