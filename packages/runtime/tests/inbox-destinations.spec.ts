import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'
import { inbox, timeline } from '../src/api.ts'
import type { ProcessRun } from '@companai/domain'

const noop = async () => ({ text: '' })

function setup() {
  const { services } = makeServices(noop)
  const { core, engine, decisions, meetings } = services
  const items = () => inbox(core, engine, decisions, meetings)
  return { core, engine, decisions, meetings, items }
}

function putRun(core: ReturnType<typeof setup>['core'], over: Partial<ProcessRun> & { id: string }): ProcessRun {
  const now = Date.now()
  return core.store.runs.put({
    process_id: 'research-to-product', process_version: '1.0', state: 'running', completed_stages: [], participants: [],
    run_context: {}, stage_attempt: {}, created_at: now, updated_at: now, current_stage_id: 'discover', ...over,
  } as ProcessRun)
}
function failedJob(core: ReturnType<typeof setup>['core'], id: string, ref: Record<string, unknown>) {
  const now = Date.now()
  core.store.jobs.put({ id, kind: 'stage-execution', title: 'a job', status: 'failed', error: 'boom', requested_by: 'human', ref, created_at: now, updated_at: now })
}

describe('where a failed job sends the human', () => {
  it('names the step when a step worker died, so the run opens at the row that failed', () => {
    const { core, items } = setup()
    putRun(core, { id: 'run_step' })
    failedJob(core, 'job_step', { run_id: 'run_step', stage_id: 'discover', step_id: 'interview' })
    const item = items().find(i => i.id === 'job:job_step')!
    expect(item).toMatchObject({ ref_kind: 'run', ref_id: 'run_step', stage_id: 'discover', step_id: 'interview' })
  })

  it('names only the stage when a whole stage execution died, because no step is known', () => {
    const { core, items } = setup()
    putRun(core, { id: 'run_stage' })
    failedJob(core, 'job_stage', { run_id: 'run_stage', stage_id: 'discover' })
    const item = items().find(i => i.id === 'job:job_stage')!
    expect(item).toMatchObject({ ref_kind: 'run', ref_id: 'run_stage', stage_id: 'discover' })
    expect(item.step_id).toBeUndefined()
  })

  it('sends a failure with no run to its project rather than to the audit log', () => {
    const { core, items } = setup()
    failedJob(core, 'job_autonomy', { project_id: 'proj_a' })
    expect(items().find(i => i.id === 'job:job_autonomy')).toMatchObject({ ref_kind: 'project', ref_id: 'proj_a', project_id: 'proj_a' })
  })

  it('sends a failed reply to the message it was owed on, not to the project', () => {
    const { core, items } = setup()
    failedJob(core, 'job_reply_msg', { project_id: 'proj_b', message_id: 'msg_1', actor: 'scientific:proj_b:default' })
    expect(items().find(i => i.id === 'job:job_reply_msg')).toMatchObject({ ref_kind: 'message', ref_id: 'msg_1', project_id: 'proj_b' })
  })

  it('sends a failed reply to its message even when the message came from a run', () => {
    const { core, items } = setup()
    putRun(core, { id: 'run_msg', project_id: 'proj_b' })
    failedJob(core, 'job_reply_run', { run_id: 'run_msg', project_id: 'proj_b', message_id: 'msg_2', actor: 'scientific:proj_b:default' })
    expect(items().find(i => i.id === 'job:job_reply_run')).toMatchObject({ ref_kind: 'message', ref_id: 'msg_2' })
  })

  it('keeps a failed reply in the inbox after its run moved on, because the colleague is still unanswered', () => {
    const { core, items } = setup()
    putRun(core, { id: 'run_done', project_id: 'proj_b', state: 'completed' })
    failedJob(core, 'job_reply_done', { run_id: 'run_done', project_id: 'proj_b', message_id: 'msg_3' })
    failedJob(core, 'job_stage_done', { run_id: 'run_done', stage_id: 'discover' })
    const list = items()
    expect(list.some(i => i.id === 'job:job_reply_done')).toBe(true)
    expect(list.some(i => i.id === 'job:job_stage_done')).toBe(false)
  })

  it('leaves house machinery with neither run nor project to the audit log', () => {
    const { core, items } = setup()
    failedJob(core, 'job_reindex', { from: 1, to: 2 })
    const item = items().find(i => i.id === 'job:job_reindex')!
    expect(item.ref_kind).toBe('job')
    expect(item.ref_id).toBe('job_reindex')
  })

  it('reads a run id that is present but empty as no run at all', () => {
    const { core, items } = setup()
    failedJob(core, 'job_reply', { run_id: null, project_id: 'proj_b' })
    expect(items().find(i => i.id === 'job:job_reply')).toMatchObject({ ref_kind: 'project', ref_id: 'proj_b' })
  })
})

describe('a timeline scoped to one entity', () => {
  it('keeps only the project asked for', () => {
    const { core } = setup()
    putRun(core, { id: 'run_a', project_id: 'proj_a' })
    putRun(core, { id: 'run_b', project_id: 'proj_b' })
    expect(timeline(core, undefined, undefined, { project_id: 'proj_a' }).lanes.map(l => l.run_id)).toEqual(['run_a'])
  })

  it('keeps a run and the housekeeping drawn on its lane, and nothing else', () => {
    const { core } = setup()
    putRun(core, { id: 'run_a', project_id: 'proj_a' })
    putRun(core, { id: 'run_hk', project_id: 'proj_a', process_id: 'human-question', run_context: { source_run_id: 'run_a' } })
    putRun(core, { id: 'run_other', project_id: 'proj_a' })
    const tl = timeline(core, undefined, undefined, { run_id: 'run_a' })
    expect(tl.lanes.map(l => l.run_id)).toEqual(['run_a'])
    expect(tl.lanes[0]!.housekeeping.map(h => h.run_id)).toEqual(['run_hk'])
  })

  it("draws the housekeeping run on its parent's lane when the housekeeping run is the one asked for", () => {
    const { core } = setup()
    putRun(core, { id: 'run_a', project_id: 'proj_a' })
    putRun(core, { id: 'run_hk', project_id: 'proj_a', process_id: 'human-question', run_context: { source_run_id: 'run_a' } })
    expect(timeline(core, undefined, undefined, { run_id: 'run_hk' }).lanes.map(l => l.run_id)).toEqual(['run_a'])
  })

  it('gives a housekeeping run its own lane when its parent is not drawn here, rather than hanging it on nothing', () => {
    const { core } = setup()
    const old = Date.now() - 90 * 86400_000
    putRun(core, { id: 'run_parent', project_id: 'proj_a', state: 'completed', created_at: old, updated_at: old })
    putRun(core, { id: 'run_hk', project_id: 'proj_a', process_id: 'reflection', run_context: { source_run_id: 'run_parent' } })
    const tl = timeline(core)
    expect(tl.lanes.map(l => l.run_id)).toEqual(['run_hk'])
  })

  it('shows a run that ended long before the window, because the page is about that run', () => {
    const { core } = setup()
    const old = Date.now() - 400 * 86400_000
    putRun(core, { id: 'run_old', project_id: 'proj_a', state: 'completed', created_at: old, updated_at: old })
    expect(timeline(core).lanes.map(l => l.run_id)).toEqual([])
    expect(timeline(core, undefined, undefined, { run_id: 'run_old' }).lanes.map(l => l.run_id)).toEqual(['run_old'])
  })
})
