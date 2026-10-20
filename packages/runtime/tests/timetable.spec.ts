/**
 * A process that starts itself. Every Occurrence is a run of its own (ADR 0042); these tests drive the clock by
 * hand through `timetables.tick(now)` and read what a person would read: the runs, their context, the skips.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ProcessRun } from '@companai/domain'
import { callTool, makeServices, type Script } from './harness.ts'
import { inbox } from '../src/api.ts'

const H = 3600_000
const at = (iso: string) => Date.parse(iso)

function yaml(opts: { id?: string; version?: string; kind?: 'company' | 'project'; timetable?: string; extra?: string } = {}): string {
  return `
id: ${opts.id ?? 'morning-scan'}
version: ${opts.version ?? '1.0.0'}
display_name: Morning scan
kind: ${opts.kind ?? 'company'}
auto_execute: true
human_start: false
${opts.extra ?? ''}
timetable:
${opts.timetable ?? `  - id: morning
    every: day at 09:00
    brief: What appeared overnight?`}
stages:
  - id: scan
    display_name: Scan
    owner: research
    metadata: { description: Look at what is new. }
    gate: { type: none, require_artefact: false }
    ends_line: true
`
}

function setup(defs: string[] = [yaml()], overrides: Record<string, unknown> = {}) {
  const { services } = makeServices(async () => ({ text: 'ok' }), {}, overrides)
  for (const d of defs) services.engine.registerProcess(d, 'test', 'human')
  return services
}

const occurrences = (core: ReturnType<typeof setup>['core'], processId = 'morning-scan'): ProcessRun[] =>
  core.store.runs.list({ process_id: processId }).sort((a, b) => a.created_at - b.created_at)
const finish = (core: ReturnType<typeof setup>['core'], run: ProcessRun) => core.store.runs.put({ ...core.store.runs.require(run.id), state: 'completed' })

describe('a company timetable', () => {
  it('starts a run when it is due and not before', () => {
    const { core } = setup()
    core.timetables.tick(at('2026-10-20T05:00:00Z'))
    expect(occurrences(core)).toHaveLength(0)
    core.timetables.tick(at('2026-10-20T07:00:30Z'))
    const [run] = occurrences(core)
    expect(run).toBeDefined()
    expect(run!.run_context.topic).toContain('What appeared overnight?')
    expect(run!.run_context.occurrence).toMatchObject({ entry_id: 'morning', due: at('2026-10-20T07:00:00Z'), number: 1 })
    expect(run!.run_context.priority, 'the company working on itself yields to project work').toBe('background')
    core.timetables.tick(at('2026-10-20T08:00:00Z'))
    expect(occurrences(core), 'one Occurrence, one run').toHaveLength(1)
  })

  it('skips an occurrence while the previous one is still open, and says so', () => {
    const { core } = setup()
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    core.timetables.tick(at('2026-10-20T07:00:00Z'))
    const [first] = occurrences(core)
    core.timetables.tick(at('2026-10-21T07:00:00Z'))
    expect(occurrences(core)).toHaveLength(1)
    const arming = core.timetables.arming('morning-scan')!
    expect(arming.skips.at(-1)).toMatchObject({ entry_id: 'morning', reason: 'overlap', run_id: first!.id, due: at('2026-10-21T07:00:00Z') })

    finish(core, first!)
    core.timetables.tick(at('2026-10-22T07:00:00Z'))
    const runs = occurrences(core)
    expect(runs).toHaveLength(2)
    expect(runs[1]!.run_context.occurrence, 'the third moment, the second run, and it knows the last one').toMatchObject({ number: 3, previous_run_id: first!.id })
  })

  it('catches up one missed occurrence after an outage, never the backlog', () => {
    const { core } = setup()
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    // Down from the 20th to the 23rd at 10:00 CEST: one hour past the 23rd's occurrence.
    core.timetables.tick(at('2026-10-23T08:00:00Z'))
    const runs = occurrences(core)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.run_context.occurrence).toMatchObject({ due: at('2026-10-23T07:00:00Z') })
    expect(core.timetables.arming('morning-scan')!.skips.at(-1)).toMatchObject({ reason: 'missed', also_missed: 2 })
  })

  it('starts nothing for an occurrence missed by more than its grace', () => {
    const { core } = setup()
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    // 13 hours after 09:00: a daily occurrence may be at most twelve hours late.
    core.timetables.tick(at('2026-10-20T20:00:00Z'))
    expect(occurrences(core)).toHaveLength(0)
    expect(core.timetables.arming('morning-scan')!.skips.at(-1)).toMatchObject({ reason: 'missed', due: at('2026-10-20T07:00:00Z') })
    core.timetables.tick(at('2026-10-21T07:00:00Z'))
    expect(occurrences(core)).toHaveLength(1)
  })

  it('waits while the company drains', async () => {
    const { core } = setup()
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    void core.drain({ timeoutMs: 1 })
    core.timetables.tick(at('2026-10-20T07:00:00Z'))
    expect(occurrences(core)).toHaveLength(0)
  })

  it('reads its times in the company time zone', () => {
    const { core } = setup([yaml()], { companyTimeZone: 'UTC' })
    core.timetables.tick(at('2026-10-20T08:00:00Z'))
    expect(occurrences(core), '09:00 UTC has not come yet').toHaveLength(0)
    core.timetables.tick(at('2026-10-20T09:00:00Z'))
    expect(occurrences(core)).toHaveLength(1)
  })
})

describe('a project timetable', () => {
  const project = yaml({ id: 'weekly-report', kind: 'project', timetable: `  - id: monday
    every: mon at 08:00
    brief: Where does the project stand?
    usage_cap_tokens: 200000` })

  it('fires only where it was armed, as project work, with the cap it asks for', () => {
    const { core } = setup([project])
    core.specialists.createProject({ id: 'p1', display_name: 'P1' })
    core.timetables.tick(at('2026-10-26T07:00:00Z'))
    expect(occurrences(core, 'weekly-report'), 'armed nowhere yet').toHaveLength(0)

    core.timetables.arm('weekly-report', 'p1', 'human:alice', at('2026-10-26T07:30:00Z'))
    core.timetables.tick(at('2026-10-26T07:30:00Z'))
    expect(occurrences(core, 'weekly-report'), 'arming does not fire what was due before it').toHaveLength(0)
    core.timetables.tick(at('2026-11-02T07:00:00Z'))
    const [run] = occurrences(core, 'weekly-report')
    expect(run).toMatchObject({ project_id: 'p1', usage_cap_tokens: 200000 })
    expect(run!.run_context.priority, 'what a project asked for is foreground').toBe('foreground')
  })

  it('stops firing when paused and leaves the running occurrence alone', () => {
    const { core } = setup([project])
    core.specialists.createProject({ id: 'p1', display_name: 'P1' })
    core.timetables.arm('weekly-report', 'p1', 'human:alice', at('2026-10-25T00:00:00Z'))
    core.timetables.tick(at('2026-10-26T07:00:00Z'))
    const [run] = occurrences(core, 'weekly-report')
    core.timetables.pause('weekly-report', 'p1', 'human:alice')
    finish(core, run!)
    core.timetables.tick(at('2026-11-02T07:00:00Z'))
    expect(occurrences(core, 'weekly-report')).toHaveLength(1)
    expect(core.store.runs.require(run!.id).state).toBe('completed')
  })

  it('refuses to arm a process without a timetable, or a project process for no project', () => {
    const { core } = setup([project])
    expect(() => core.timetables.arm('weekly-report', undefined, 'human:alice')).toThrow(/project/)
    expect(() => core.timetables.arm('reflection', undefined, 'human:alice')).toThrow(/no timetable/)
  })
})

describe('a new version of a timetabled process', () => {
  it('moves the next occurrence to the new rule and keeps where it was armed', () => {
    const { core, engine } = setup()
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    engine.registerProcess(yaml({ version: '1.1.0', timetable: `  - id: morning
    every: day at 11:00` }), 'test', 'human')
    core.timetables.tick(at('2026-10-20T07:30:00Z'))
    expect(occurrences(core)).toHaveLength(0)
    core.timetables.tick(at('2026-10-20T09:00:00Z'))
    expect(occurrences(core)).toHaveLength(1)
  })

  it('disarms everywhere when the new version has no timetable', () => {
    const { core, engine } = setup()
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    engine.registerProcess(yaml({ version: '1.1.0' }).replace(/timetable:\n(.*\n)+?stages:/, 'stages:'), 'test', 'human')
    core.timetables.tick(at('2026-10-20T07:00:00Z'))
    expect(occurrences(core)).toHaveLength(0)
    expect(core.timetables.arming('morning-scan')!.armed).toBe(false)
  })
})

describe('a one-off occurrence', () => {
  it('starts once at the moment it was booked for', () => {
    const { core } = setup()
    const booking = core.timetables.book('morning-scan', undefined, at('2026-10-20T14:00:00Z'), 'human:alice', { brief: 'Check again after lunch' }, at('2026-10-20T10:00:00Z'))
    core.timetables.tick(at('2026-10-20T13:00:00Z'))
    expect(occurrences(core).filter(r => r.run_context.occurrence?.booking_id)).toHaveLength(0)
    core.timetables.tick(at('2026-10-20T14:00:00Z'))
    const [run] = occurrences(core).filter(r => r.run_context.occurrence?.booking_id === booking.id)
    expect(run!.run_context.topic).toContain('Check again after lunch')
    core.timetables.tick(at('2026-10-21T14:00:00Z'))
    expect(occurrences(core).filter(r => r.run_context.occurrence?.booking_id)).toHaveLength(1)
  })

  it('can be cancelled until it is due, and is skipped when missed by more than a day', () => {
    const { core } = setup()
    const now = at('2026-10-20T10:00:00Z')
    const a = core.timetables.book('morning-scan', undefined, at('2026-10-20T14:00:00Z'), 'human:alice', {}, now)
    const b = core.timetables.book('morning-scan', undefined, at('2026-10-20T15:00:00Z'), 'human:alice', {}, now)
    core.timetables.cancelBooking('morning-scan', undefined, a.id, 'human:alice')
    core.timetables.tick(at('2026-10-21T16:00:00Z'))
    expect(occurrences(core).filter(r => r.run_context.occurrence?.booking_id)).toHaveLength(0)
    const arming = core.timetables.arming('morning-scan')!
    expect(arming.bookings.find(x => x.id === a.id)!.state).toBe('cancelled')
    expect(arming.bookings.find(x => x.id === b.id)!.state).toBe('skipped')
  })

  it('refuses a moment already past', () => {
    const { core } = setup()
    expect(() => core.timetables.book('morning-scan', undefined, at('2026-10-20T09:00:00Z'), 'human:alice', {}, at('2026-10-20T10:00:00Z'))).toThrow(/past/)
  })
})

describe('a one-off entry already past when it loads', () => {
  it('is reported when it loads and never fires', () => {
    const { core } = setup([yaml({ timetable: `  - id: launch
    at: 2020-01-01T09:00` })])
    const warnings = core.store.audit.list({ ref_id: 'morning-scan' }).filter(e => e.type === 'process/definition-warning' && String(e.payload.warning).includes('launch'))
    expect(warnings).toHaveLength(1)
    core.timetables.tick(Date.now())
    expect(occurrences(core)).toHaveLength(0)
  })

  it('still fires when it passed less than a day ago', () => {
    const recent = new Date(Date.now() - 2 * H)
    const local = recent.toISOString().slice(0, 16) + 'Z'
    const { core } = setup([yaml({ timetable: `  - id: launch
    at: ${local}` })])
    core.timetables.tick(Date.now())
    expect(occurrences(core)).toHaveLength(1)
  })
})

describe('an occurrence that cannot start', () => {
  it('counts as a skip, so a timetable that never starts reaches a person', () => {
    const s = setup([yaml({ timetable: `  - id: morning
    every: day at 09:00
    when: nobody-registered-this` })])
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    for (const day of ['20', '21', '22']) s.core.timetables.tick(at(`2026-10-${day}T07:00:00Z`))
    expect(s.core.timetables.arming('morning-scan')!.skips.at(-1)).toMatchObject({ reason: 'start_failed' })
    expect(inbox(s.core, s.engine, s.decisions, s.meetings).filter(i => i.kind === 'timetable')).toHaveLength(1)
  })
})

describe('the work of an occurrence', () => {
  it('knows which occurrence it is and what the last one published', async () => {
    const publishing: Script = async (_call, tools) => {
      const publish = tools.get('companai_publish_artefact')
      if (publish) await (publish as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', title: 'Overnight findings', content: 'three new papers' }, {})
      return { structured: { summary: 'scanned' } }
    }
    const { services, calls } = makeServices(publishing)
    const { core, engine } = services
    engine.registerProcess(yaml(), 'test', 'human')
    core.timetables.tick(at('2026-10-20T06:00:00Z'))
    core.timetables.tick(at('2026-10-20T07:00:00Z'))
    const [first] = occurrences(core)
    await vi.waitFor(() => expect(core.store.runs.require(first!.id).state).toBe('completed'))
    core.timetables.tick(at('2026-10-21T07:00:00Z'))
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    const prompt = calls[1]!.prompt
    expect(prompt).toContain('Occurrence 2 of timetable entry `morning`')
    expect(prompt).toContain(first!.id)
    expect(prompt).toContain('Overnight findings')
  })
})

describe('what reaches a person', () => {
  const items = (s: ReturnType<typeof setup>) => inbox(s.core, s.engine, s.decisions, s.meetings).filter(i => i.kind === 'timetable')

  it('nothing while a timetable fires as written', () => {
    const s = setup()
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    s.core.timetables.tick(at('2026-10-20T07:00:00Z'))
    s.core.timetables.tick(at('2026-10-21T07:00:00Z'))
    expect(items(s), 'one skip is the rule working').toHaveLength(0)
  })

  it('a timetable that skipped three times in a row, until it fires again or is paused', () => {
    const s = setup()
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    s.core.timetables.tick(at('2026-10-20T07:00:00Z'))
    const [open] = occurrences(s.core)
    for (const day of ['21', '22', '23']) s.core.timetables.tick(at(`2026-10-${day}T07:00:00Z`))
    const [item] = items(s)
    expect(item).toBeDefined()
    expect(item!.title).toContain('Morning scan')
    expect(item!.summary).toContain(open!.id)
    expect(item!.options?.map(o => o.op)).toContain('timetables.pause')
    s.core.store.runs.put({ ...s.core.store.runs.require(open!.id), state: 'failed' })
    const stopped = items(s)[0]!
    expect(stopped.options?.map(o => o.op), 'a stopped run in the way can be resumed or closed from the entry').toEqual(expect.arrayContaining(['runs.resume', 'runs.close', 'timetables.pause']))

    finish(s.core, open!)
    s.core.timetables.tick(at('2026-10-24T07:00:00Z'))
    expect(items(s), 'it fired again').toHaveLength(0)
  })

  it('a one-off missed by more than a day, until somebody has seen it', () => {
    const s = setup()
    const booking = s.core.timetables.book('morning-scan', undefined, at('2026-10-20T14:00:00Z'), 'human:alice', {}, at('2026-10-20T10:00:00Z'))
    s.core.timetables.tick(at('2026-10-22T07:30:00Z'))
    const item = items(s).find(i => i.id.includes(booking.id))
    expect(item).toBeDefined()
    expect(item!.options?.map(o => o.op)).toContain('timetables.acknowledge')
    s.core.timetables.acknowledge('morning-scan', undefined, `booking:${booking.id}`, 'human:alice')
    expect(items(s).find(i => i.id.includes(booking.id))).toBeUndefined()
  })
})

describe('management of a project', () => {
  const project = yaml({ id: 'weekly-report', kind: 'project', timetable: `  - id: monday
    every: mon at 08:00` })
  const runIn = (s: ReturnType<typeof setup>, projectId: string): ProcessRun => {
    const now = Date.now()
    return s.core.store.runs.put({ id: `run_${projectId}x`, process_id: 'weekly-report', process_version: '1.0.0', project_id: projectId, state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: now, updated_at: now })
  }
  const tool = (s: ReturnType<typeof setup>, run: ProcessRun, actor: string) => new Map(s.core.timetables.tools(run, actor).map(t => [t.name, t]))

  it('arms and pauses what the definition declares, for its own project only', async () => {
    const s = setup([project])
    s.core.specialists.createProject({ id: 'p1', display_name: 'P1' })
    const tools = tool(s, runIn(s, 'p1'), 'management:p1:default')
    expect(await callTool(tools, 'companai_timetable', { action: 'arm', process_id: 'weekly-report' })).toMatch(/armed/)
    expect(s.core.timetables.arming('weekly-report', 'p1')!.armed).toBe(true)
    expect(await callTool(tools, 'companai_timetable', { action: 'pause', process_id: 'weekly-report' })).toMatch(/paused/)
    expect(tool(s, runIn(s, 'p1'), 'scientific:p1:default').has('companai_timetable'), 'a specialist does not run the calendar').toBe(false)
  })

  it('books at most three one-offs at a time', async () => {
    const s = setup([project])
    s.core.specialists.createProject({ id: 'p1', display_name: 'P1' })
    const tools = tool(s, runIn(s, 'p1'), 'management:p1:default')
    for (const n of [1, 2, 3]) expect(await callTool(tools, 'companai_timetable', { action: 'book', process_id: 'weekly-report', in: `${n}h` })).toMatch(/booked/)
    expect(await callTool(tools, 'companai_timetable', { action: 'book', process_id: 'weekly-report', in: '4h' })).toMatch(/already has 3/)
  })
})

describe('an entry with a due check', () => {
  const checked = (extra = '') => yaml({ timetable: `  - id: morning
    every: day at 09:00
    when: something-new${extra}` })

  it('starts a run with what the check found, and skips quietly when nothing is due', () => {
    const s = setup([checked()])
    let pending: string[] = []
    let consumed = 0
    s.core.timetables.registerDueCheck('something-new', () => pending.length ? { brief: `New: ${pending.join(', ')}`, run_context: { items: pending }, consume: () => { consumed++; pending = [] } } : null)
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    for (const day of ['20', '21', '22', '23']) s.core.timetables.tick(at(`2026-10-${day}T07:00:00Z`))
    expect(occurrences(s.core)).toHaveLength(0)
    expect(s.core.store.audit.list({ ref_id: 'morning-scan' }).filter(e => e.type === 'timetable/skipped').at(-1)?.payload).toMatchObject({ reason: 'nothing_due' })
    expect(s.core.timetables.arming('morning-scan')!.skips, 'a quiet night is in the log, not in the ledger').toHaveLength(0)
    expect(inbox(s.core, s.engine, s.decisions, s.meetings).filter(i => i.kind === 'timetable'), 'nothing due is the timetable working').toHaveLength(0)

    pending = ['paper A', 'paper B']
    s.core.timetables.tick(at('2026-10-24T07:00:00Z'))
    const [run] = occurrences(s.core)
    expect(run!.run_context.topic).toBe('New: paper A, paper B')
    expect(run!.run_context.items).toEqual(['paper A', 'paper B'])
    expect(consumed).toBe(1)
  })

  it('starts nothing and says so when the check is not registered', () => {
    const s = setup([checked()])
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    s.core.timetables.tick(at('2026-10-20T07:00:00Z'))
    expect(occurrences(s.core)).toHaveLength(0)
    expect(s.core.store.audit.list({ ref_id: 'morning-scan' }).some(e => e.type === 'timetable/start-failed' && String(e.payload.error).includes('something-new'))).toBe(true)
  })
})

describe('an entry that waits for an idle company', () => {
  const idle = yaml({ timetable: `  - id: morning
    every: day at 09:00
    when_idle: true` })

  it('creates a run that waits for a housekeeping lane, and gives it up at the next moment', () => {
    const s = setup([idle])
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    s.core.timetables.tick(at('2026-10-20T07:00:00Z'))
    const [first] = occurrences(s.core)
    expect(first!.run_context.deferred, 'it waits for an idle moment').toBe(true)
    s.core.timetables.tick(at('2026-10-21T07:00:00Z'))
    const runs = occurrences(s.core)
    expect(runs).toHaveLength(2)
    expect(s.core.store.runs.require(first!.id).state, 'never idle: given up, not overlapped').toBe('aborted')
    expect(s.core.timetables.arming('morning-scan')!.skips.at(-1)).toMatchObject({ reason: 'not_idle', due: at('2026-10-20T07:00:00Z') })
  })
})

describe('an idle entry with a due check', () => {
  it('keeps what the check found when the run that took it on never started', () => {
    const s = setup([yaml({ timetable: `  - id: morning
    every: day at 09:00
    when: marks
    when_idle: true` })])
    const marks = [{ id: 'a', taken_by: undefined as string | undefined }]
    s.core.timetables.registerDueCheck('marks', q => {
      const open = marks.filter(m => !m.taken_by || s.core.store.runs.get(m.taken_by)?.state === 'aborted')
      return open.length ? { brief: `marks ${open.map(m => m.id).join(',')}`, consume: run => { for (const m of open) m.taken_by = run.id } } : null
    })
    s.core.timetables.tick(at('2026-10-20T06:00:00Z'))
    s.core.timetables.tick(at('2026-10-20T07:00:00Z'))
    s.core.timetables.tick(at('2026-10-21T07:00:00Z'))
    const runs = occurrences(s.core)
    expect(runs).toHaveLength(2)
    expect(runs[1]!.run_context.topic, 'the withdrawn run gave its marks back').toBe('marks a')
  })
})

describe('an entry for each project', () => {
  const fan = yaml({ timetable: `  - id: nightly
    every: day at 03:00
    for_each: project` })

  it('starts one occurrence per active project and keeps the overlap rule per project', () => {
    const s = setup([fan])
    s.core.specialists.createProject({ id: 'goal-p', display_name: 'Goal' })
    s.core.store.projects.put({ ...s.core.store.projects.require('goal-p'), goal: 'ship it' } as never)
    s.core.specialists.createProject({ id: 'busy-p', display_name: 'Busy' })
    s.core.store.runs.put({ id: 'run_busy', process_id: 'reflection', process_version: '1.0.0', project_id: 'busy-p', state: 'completed', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: Date.now(), updated_at: Date.now() })
    s.core.specialists.createProject({ id: 'dormant-p', display_name: 'Dormant' })
    s.core.timetables.tick(at('2026-10-20T00:00:00Z'))
    s.core.timetables.tick(at('2026-10-20T01:00:00Z'))
    const runs = occurrences(s.core)
    expect(runs.map(r => r.project_id).sort()).toEqual(['busy-p', 'goal-p'])

    finish(s.core, runs.find(r => r.project_id === 'goal-p')!)
    s.core.timetables.tick(at('2026-10-21T01:00:00Z'))
    expect(occurrences(s.core).filter(r => r.project_id === 'goal-p')).toHaveLength(2)
    expect(occurrences(s.core).filter(r => r.project_id === 'busy-p'), 'still open there').toHaveLength(1)
    expect(s.core.timetables.arming('morning-scan')!.skips.at(-1)).toMatchObject({ reason: 'overlap', project_id: 'busy-p' })
  })

  it('cannot be declared on a project process', () => {
    const s = setup([])
    expect(() => s.engine.registerProcess(yaml({ id: 'per-proj', kind: 'project', timetable: `  - id: nightly
    every: day at 03:00
    for_each: project` }), 'test', 'human')).toThrow(/for_each/)
  })
})
