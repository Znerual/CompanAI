/**
 * What a list endpoint sends, and what the Inbox still sees after it stopped reading artefact bodies.
 *
 * Both behaviours were found by measuring the always-on box rather than by reading the code: `runs.list` was
 * returning 6.7 MB for 277 runs (69% of it `run_context`) in 10.6 s, and the Inbox was listing every artefact of
 * every running stage to ask whether one existed.
 */
import { describe, expect, it } from 'vitest'
import { CompanaiApi } from '../src/api.ts'
import { makeServices } from './harness.ts'

type Row = Record<string, unknown>

function api() {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
  const { core, engine, decisions, meetings, autonomy } = services
  const a = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
  const invoke = (a as never as { invoke: (op: string, p: Record<string, unknown>) => Promise<{ body: { ok: boolean; value?: unknown; error?: { message: string } } }> }).invoke.bind(a)
  const call = async (op: string, params: Record<string, unknown> = {}) => {
    const r = await invoke(op, params)
    if (!r.body.ok) throw new Error(`${op}: ${r.body.error?.message}`)
    return r.body.value
  }
  return { call, core, engine }
}

describe('runs.list', () => {
  it('leaves out the working state a run accumulated, and keeps what a list shows', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    // A run context of the size the box actually grows: the largest there was 349 KB.
    const stored = core.store.runs.get(run.id)!
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context, topic: 'find a detector', abstracts: 'x'.repeat(200_000) } })

    const rows = await call('runs.list') as Row[]
    const row = rows.find(r => r.id === run.id)!
    expect(row.run_context).toBeUndefined()
    // The one thing a list wants out of the context comes through the flags instead.
    expect(row.topic).toBe('find a detector')
    for (const field of ['id', 'process_id', 'state', 'created_at', 'updated_at', 'active', 'finished', 'housekeeping']) {
      expect(row, `a list row needs ${field}`).toHaveProperty(field)
    }
    expect(JSON.stringify(rows).length).toBeLessThan(20_000)
  })

  it('trims a brief to a heading, because a reflection writes a whole document into it', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(run.id)!
    // The shape `reflectOnGate` actually writes: a markdown brief, headed by the line worth showing.
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context, topic: `Reflection on the pilot gate\n\n## What was done\n${'- a step that published something\n'.repeat(400)}` } })

    const row = (await call('runs.list') as Row[]).find(r => r.id === run.id)!
    expect(row.topic).toBe('Reflection on the pilot gate')
    expect(String(row.topic).length).toBeLessThanOrEqual(160)
    // The document itself is still there for anyone who opens the run.
    const detail = await call('runs.get', { id: run.id }) as { run: Row }
    expect(String((detail.run.run_context as Row).topic).length).toBeGreaterThan(1000)
  })

  it('marks a heading it had to cut', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(run.id)!
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context, topic: 'x'.repeat(400) } })
    const row = (await call('runs.list') as Row[]).find(r => r.id === run.id)!
    expect(String(row.topic)).toHaveLength(160)
    expect(String(row.topic).endsWith('…')).toBe(true)
  })

  it('honours a limit instead of accepting it and returning everything', async () => {
    const { call } = api()
    for (let i = 0; i < 5; i++) await call('runs.create', { process_id: 'research-to-product' })
    expect((await call('runs.list', { limit: 2 }) as Row[]).length).toBe(2)
    expect((await call('runs.list') as Row[]).length).toBe(5)
  })

  it('still gives the whole context to the run detail', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(run.id)!
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context, steers: [{ text: 'try the other dataset', by: 'human', at: 1 }] } })
    const detail = await call('runs.get', { id: run.id }) as { run: Row }
    expect((detail.run.run_context as Row).steers).toBeDefined()
  })
})

describe('the Inbox asking whether a stage produced anything', () => {
  it('says the gate can be proposed when an artefact exists, and not when the only one is a meeting\'s', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(run.id)!
    const stage = stored.current_stage_id!
    core.store.runs.put({ ...stored, state: 'running' })

    const kinds = async () => ((await call('inbox.list')) as { kind: string; ref_id?: string }[]).filter(i => i.ref_id === run.id).map(i => i.kind)
    expect(await kinds()).not.toContain('propose')

    // An artefact that belongs to a meeting is not the stage's work, and must not offer the gate.
    core.publishArtefact({ run_id: run.id, process_id: stored.process_id, stage_id: stage, kind: 'markdown', title: 'meeting note', content: 'x', created_by: 'scientific', meeting_id: 'mtg_1' } as never)
    expect(await kinds()).not.toContain('propose')

    core.publishArtefact({ run_id: run.id, process_id: stored.process_id, stage_id: stage, kind: 'markdown', title: 'the work', content: 'y', created_by: 'scientific' } as never)
    expect(await kinds()).toContain('propose')
  })
})

describe('runs.get', () => {
  it('brings the sibling runs with it, so the page needs one round trip and not two', async () => {
    const { call, core } = api()
    await call('projects.create', { id: 'drones', display_name: 'drones' })
    const first = await call('runs.create', { process_id: 'research-to-product', project_id: 'drones' }) as { id: string }
    const second = await call('runs.create', { process_id: 'research-to-product', project_id: 'drones' }) as { id: string }
    // Another process, and the same process in another project: neither is a sibling of this run.
    await call('runs.create', { process_id: 'experiment-series', project_id: 'drones' })
    await call('projects.create', { id: 'library', display_name: 'library' })
    await call('runs.create', { process_id: 'research-to-product', project_id: 'library' })

    const detail = await call('runs.get', { id: first.id }) as { siblings: Row[] }
    expect(detail.siblings.map(s => s.id)).toEqual([second.id])
    // Three fields, because that is what the header renders: which run, when, and how it ended.
    expect(Object.keys(detail.siblings[0]!).sort()).toEqual(['created_at', 'id', 'state'])
    void core
  })
})

describe('runs.get', () => {
  it('carries every proposal without its payload, and the payload comes back from proposals.get', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stage = core.store.runs.get(run.id)!.current_stage_id!
    // A gate pack of the size the box actually grows: the largest proposal payload there was 430 KB, and one run had 26 of them.
    core.store.proposals.put({ id: 'prop_big', run_id: run.id, process_id: 'research-to-product', stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'scientific', confidence: 0.8, risk: 'medium', payload: { artefact_pack: 'x'.repeat(400_000), stage_display: 'Design' }, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)

    const detail = await call('runs.get', { id: run.id }) as { proposals: Row[] }
    const p = detail.proposals.find(x => x.id === 'prop_big')!
    expect(p.payload).toBeUndefined()
    expect(p.payload_chars).toBeGreaterThanOrEqual(400_000)
    // What the graph and the decisions list read stays.
    for (const field of ['stage_id', 'status', 'headline', 'sequence', 'gate_artefacts']) expect(p[field], field).toBeDefined()
    expect(JSON.stringify(detail).length).toBeLessThan(100_000)

    // The gate view gets the payload without the pack, the answered questions and the step summaries it never
    // renders unless asked; `full: true` is the "Full pack" tab asking.
    const gate = await call('proposals.get', { id: 'prop_big' }) as Row
    expect((gate.payload as Row).stage_display).toBe('Design')
    expect((gate.payload as Row).artefact_pack).toBeUndefined()
    expect((gate.payload as Row).artefact_pack_chars).toBe(400_000)
    const full = await call('proposals.get', { id: 'prop_big', full: true }) as Row
    expect(String((full.payload as Row).artefact_pack).length).toBe(400_000)
  })

  it('keeps step summaries, gate feedback, jury votes and answered questions behind their own reads', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(run.id)!
    const stage = stored.current_stage_id!
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context,
      gate_feedback: { [stage]: [{ at: 1, by: 'jury', proposal_id: 'p', reason: 'x'.repeat(50_000), feedback: [], attempt: 1, fingerprint: 'f', accepted: [] }] },
      abstracts: { [stage]: 'a'.repeat(20_000) },
      open_questions: [{ id: 'q1', stage_id: stage, step_id: 's', actor: 'scientific:x', text: 'why?', asked_at: 1, escalated_at: 1, answer: 'y'.repeat(30_000), answered_by: 'human:you', answered_at: 2 }] } })
    const sr = core.store.stageRuns.put({ id: 'sr1', run_id: run.id, stage_id: stage, attempt: 1, state: 'done', started_at: 1, ended_at: 2 } as never)
    core.store.stepRuns.put({ id: 'st1', run_id: run.id, stage_run_id: sr.id, step_id: 's', actor: 'scientific:x', state: 'done', attempt: 1, started_at: 1, ended_at: 2, summary: 'z'.repeat(40_000), artefact_ids: [], tools_used: {}, tools_failed: {}, input_tokens: 1, output_tokens: 1, cost_usd: 0 } as never)

    const detail = await call('runs.get', { id: run.id }) as Row
    const text = JSON.stringify(detail)
    expect(text.length).toBeLessThan(60_000)
    const ctx = (detail.run as Row).run_context as Row
    expect(ctx.gate_feedback).toBeUndefined()
    expect(ctx.abstracts).toBeUndefined()
    expect(ctx.open_questions).toBeUndefined()
    expect(ctx.gate_feedback_rounds).toEqual({ [stage]: 1 })
    expect(ctx.abstract_stages).toEqual([stage])
    const step = (detail.step_runs as Row[])[0]!
    expect(step.summary).toBeUndefined(); expect(step.summary_chars).toBe(40_000)
    const questions = detail.questions as Row
    expect(questions.done).toEqual([]); expect(questions.done_count).toBe(1)
    expect(Array.isArray(detail.attention)).toBe(true)

    const more = await call('runs.stage', { id: run.id, stage_id: stage }) as Row
    expect(((more.step_runs as Row[])[0]!.summary as string).length).toBe(40_000)
    expect((more.gate_feedback as Row[]).length).toBe(1)
    expect((more.abstract as string).length).toBe(20_000)
    const done = await call('runs.questions', { id: run.id }) as Row[]
    expect(done.length).toBe(1); expect(String(done[0]!.answer).length).toBe(30_000)
    const verdicts = await call('runs.decisions', { id: run.id }) as Row
    expect(Array.isArray(verdicts.decisions)).toBe(true); expect(Array.isArray(verdicts.proposals)).toBe(true)
  })
})

describe('runs.list, filtered and brief', () => {
  it('leaves housekeeping out before the limit, and a brief row names a run and no more', async () => {
    const { call, core } = api()
    const a = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const r = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(r.id)!
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context, source: { run_id: a.id } } })
    const work = await call('runs.list', { housekeeping: false, limit: 1 }) as Row[]
    expect(work).toHaveLength(1)
    expect(work.every(x => x.housekeeping === false)).toBe(true)
    expect(work[0]!.run_context).toBeUndefined()
    const brief = await call('runs.list', { brief: true }) as Row[]
    const row = brief.find(x => x.id === r.id)!
    expect(row.housekeeping).toBe(true)
    expect(row.parent_run_id).toBe(a.id)
    for (const gone of ['topic', 'participants', 'initiator', 'completed_stages', 'run_context']) expect(row, `a brief row carries no ${gone}`).not.toHaveProperty(gone)
  })
})

describe('proposals.pending, brief', () => {
  it('names the gate, the run, the deadline and what the jury said, and carries no pack', async () => {
    const { call, core } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stage = core.store.runs.get(run.id)!.current_stage_id!
    core.store.proposals.put({ id: 'prop_brief', run_id: run.id, process_id: 'research-to-product', stage_id: stage, gate_type: 'peer_review', status: 'pending', proposer: 'scientific', confidence: 0.8, risk: 'medium', payload: { artefact_pack: 'x'.repeat(400_000), stage_display: 'Discovery', artefacts: [] }, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: Date.now() + 10_000, created_at: Date.now(), updated_at: Date.now() } as never)
    const brief = await call('proposals.pending', { brief: true }) as Row[]
    const p = brief.find(x => x.run_id === run.id)!
    for (const field of ['id', 'stage_id', 'stage_display', 'gate_type', 'deadline_at', 'needs_person', 'recommendation', 'votes']) expect(p, `a brief gate needs ${field}`).toHaveProperty(field)
    expect(p.payload).toBeUndefined()
    expect(JSON.stringify(brief).length).toBeLessThan(5_000)
  })
})

describe('collab.messages_all', () => {
  it('cuts each text to the length asked for and says so', async () => {
    const { call, core } = api()
    core.specialists.createProject({ id: 'p2', created_by: 'human', display_name: 'P2', process_ids: [] })
    core.store.messages.put({ id: 'msg_cut1', project_id: 'p2', channel_id: 'working-group', from: 'management:p2:default', to: 'scientific:p2:default', kind: 'info', text: 'y'.repeat(2_000), artefact_ids: [], read_by: [], created_at: Date.now() })
    const rows = await call('collab.messages_all', { project_id: 'p2', text_chars: 100 }) as Row[]
    const long = rows.find(x => String(x.text).startsWith('yyy'))!
    expect(String(long.text)).toHaveLength(100)
    expect(long.text_cut).toBe(true)
    const whole = await call('collab.message', { id: long.id }) as { message: Row }
    expect(String(whole.message.text)).toHaveLength(2_000)
  })
})

describe('audit.list', () => {
  it('pages downwards from the oldest row on screen', async () => {
    const { call, core } = api()
    for (let i = 0; i < 12; i++) core.record('test/tick', 'system', { i })
    const first = await call('audit.list', { limit: 5, desc: true }) as Row[]
    expect(first.length).toBe(5)
    const bottom = Math.min(...first.map(r => r.seq as number))
    const next = await call('audit.list', { limit: 5, desc: true, before_seq: bottom }) as Row[]
    expect(next.length).toBe(5)
    expect(Math.max(...next.map(r => r.seq as number))).toBe(bottom - 1)
    const newer = await call('audit.list', { since_seq: Math.max(...first.map(r => r.seq as number)) }) as Row[]
    expect(newer).toEqual([])
  })
})

describe('processes.list', () => {
  it('names the stages without defining them', async () => {
    const { call } = api()
    const procs = await call('processes.list') as Row[]
    const p = procs.find(x => x.id === 'research-to-product')!
    const st = (p.stages as Row[])[0]!
    expect(Object.keys(st).sort()).toEqual(['display_name', 'gate', 'id', 'owner'])
    expect(p.global_context).toBeUndefined()
  })
})

describe('projects.list', () => {
  it('counts work and housekeeping apart, over every run', async () => {
    const { call, core } = api()
    core.specialists.createProject({ id: 'p1', created_by: 'human', display_name: 'P1', process_ids: [] })
    // Creating a project may start the company's own project-start process; the counts below are relative to that.
    const [before] = (await call('projects.list') as Row[]).filter(x => x.id === 'p1')
    const base = before!.runs as { total: number; work: number; active: number; housekeeping_active: number }
    const a = await call('runs.create', { process_id: 'research-to-product', project_id: 'p1' }) as { id: string }
    await call('runs.create', { process_id: 'research-to-product', project_id: 'p1' })
    // A reflection spawned by the first run: housekeeping, active, not "in progress" to a person.
    const r = await call('runs.create', { process_id: 'research-to-product', project_id: 'p1' }) as { id: string }
    const stored = core.store.runs.get(r.id)!
    core.store.runs.put({ ...stored, run_context: { ...stored.run_context, source: { run_id: a.id } } })
    const [p] = (await call('projects.list') as Row[]).filter(x => x.id === 'p1')
    const counts = p!.runs as typeof base
    const overview = await call('projects.overview', { id: 'p1' }) as { runs: Row[]; housekeeping: { total: number; active: number; by_process: Record<string, number> } }
    // The company may start runs of its own alongside (a project start); what is asserted is the split, not the total.
    expect(counts.housekeeping_active).toBe(base.housekeeping_active + 1)
    expect(counts.total).toBeGreaterThanOrEqual(base.total + 3)
    // The overview lists the work and the housekeeping still running; finished housekeeping is a count, never a row.
    expect(counts.total).toBe(overview.runs.filter(x => !x.housekeeping).length + overview.housekeeping.total)
    expect(counts.work).toBe(overview.runs.filter(x => !x.housekeeping).length)
    expect(counts.active).toBe(overview.runs.filter(x => !x.housekeeping && !x.finished).length)
    expect(overview.runs.filter(x => x.housekeeping).length).toBe(counts.housekeeping_active)
    expect(overview.housekeeping.active).toBe(counts.housekeeping_active)
    expect((counts as Row).housekeeping_by_process).toEqual(overview.housekeeping.by_process)
    expect(overview.runs.every(x => x.run_context === undefined)).toBe(true)
  })
})

describe('Closing a stopped run', () => {
  it('ends it as aborted, keeps its artefacts and takes it out of the Inbox', async () => {
    const { call, core, engine } = api()
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    const stored = core.store.runs.get(run.id)!
    const art = core.publishArtefact({ run_id: run.id, process_id: stored.process_id, stage_id: stored.current_stage_id!, kind: 'markdown', title: 'evidence a later run cites', content: 'x', created_by: 'scientific' } as never)
    core.store.runs.put({ ...core.store.runs.get(run.id)!, state: 'failed', last_error: 'step produced no artefact' })

    const row = ((await call('inbox.list')) as { ref_id?: string; options?: { id: string; op: string }[] }[]).find(i => i.ref_id === run.id)
    expect(row?.options?.find(o => o.id === 'close')?.op).toBe('runs.close')

    expect(() => engine.closeRun(run.id, 'chairman')).toThrow(/only the human/)
    const closed = await call('runs.close', { id: run.id, reason: 'superseded' }) as { state: string; last_error: string }
    expect(closed.state).toBe('aborted')
    expect(closed.last_error).toMatch(/superseded \(was failed: step produced no artefact\)/)
    expect(core.store.artefacts.get(art.id)).toBeTruthy()
    expect(core.store.audit.list({ type: 'run/closed' }).at(-1)?.payload.run_id).toBe(run.id)
    expect(((await call('inbox.list')) as { ref_id?: string }[]).some(i => i.ref_id === run.id)).toBe(false)
    await expect(call('runs.close', { id: run.id })).rejects.toThrow(/only a stopped run/)
  })
})

describe('Dismissing a failed job', () => {
  it('takes its row out of the Inbox and keeps the job failed, with its error', async () => {
    const { call, core } = api()
    const now = Date.now()
    const job = core.store.jobs.put({ id: 'job_reply1', kind: 'message-reply', title: 'human answers management', status: 'failed', requested_by: 'scheduler', ref: { message_id: 'msg_1', project_id: 'p' }, error: 'Unknown role human', created_at: now, updated_at: now })
    const rows = async () => ((await call('inbox.list')) as { id: string; options?: { id: string; op: string }[] }[]).filter(i => i.id === `job:${job.id}`)
    expect((await rows())[0]?.options?.find(o => o.id === 'dismiss')?.op).toBe('jobs.dismiss')

    const out = await call('jobs.dismiss', { id: job.id, reason: 'fixed in the scheduler' }) as { status: string; dismissed?: { reason: string } }
    expect(out.status).toBe('failed')
    expect(out.dismissed?.reason).toBe('fixed in the scheduler')
    expect(await rows()).toEqual([])
    expect(core.store.jobs.get(job.id)?.error).toBe('Unknown role human')
    expect(core.store.audit.list({ type: 'job/dismissed' }).at(-1)?.payload.job_id).toBe(job.id)

    const done = core.store.jobs.put({ ...job, id: 'job_done1', status: 'done', error: undefined })
    await expect(call('jobs.dismiss', { id: done.id })).rejects.toThrow(/only a failed job/)
  })
})
