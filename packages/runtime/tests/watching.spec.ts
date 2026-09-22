/** What Watching hides from an Operator's Inbox, and what it must never hide (ADR 0019). */
import { describe, expect, it } from 'vitest'
import { CompanaiApi } from '../src/api.ts'
import { makeServices } from './harness.ts'

type Item = { id: string; kind: string; project_id?: string }

function api() {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
  const { core, engine, decisions, meetings, autonomy } = services
  // The configuration is a frozen snapshot of the profile's live references; a test changes it by applying one.
  core.applyConfig({ ...core.config, identity: { ...core.config.identity, enabled: true } })
  const a = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
  // Through `invoke`, not the raw op: enrolment, the admin check and the audit row are all on that path.
  const invoke = (a as never as { invoke: (op: string, p: Record<string, unknown>) => Promise<{ status: number; body: { ok: boolean; value?: unknown; error?: { message: string } } }> }).invoke.bind(a)
  const call = async (op: string, params: Record<string, unknown> = {}) => {
    const r = await invoke(op, params)
    if (!r.body.ok) throw new Error(`${op}: ${r.body.error?.message}`)
    return r.body.value
  }
  const as = (user: string) => core.operators.identify({ 'remote-user': user })!
  return { call, core, as }
}

/** A run in a project, blocked in a way that puts it in the Inbox. */
async function blockedRun(core: any, call: (op: string, p?: Record<string, unknown>) => Promise<unknown>, projectId: string) {
  await call('projects.create', { id: projectId, display_name: projectId })
  const run = await call('runs.create', { process_id: 'research-to-product', project_id: projectId }) as { id: string }
  core.store.runs.put({ ...core.store.runs.get(run.id)!, state: 'interrupted', updated_at: Date.now() })
  return run.id
}

describe('the Inbox an Operator is shown', () => {
  it('holds the projects they watch and leaves out the ones they do not', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    await blockedRun(core, call, 'atlas')
    await blockedRun(core, call, 'beta')
    core.operators.unwatch(anna.id, 'beta')
    core.operators.watch(anna.id, 'atlas')
    const items = await core.operators.run(as('anna'), () => call('inbox.list')) as Item[]
    expect(items.some(i => i.project_id === 'atlas')).toBe(true)
    expect(items.some(i => i.project_id === 'beta')).toBe(false)
  })

  it('still holds work that belongs to no project, for every Operator', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    const run = await call('runs.create', { process_id: 'research-to-product' }) as { id: string }
    core.store.runs.put({ ...core.store.runs.get(run.id)!, state: 'interrupted', updated_at: Date.now() })
    const items = await core.operators.run(as('anna'), () => call('inbox.list')) as Item[]
    expect(items.some(i => i.ref_id === run.id && !i.project_id)).toBe(true)
  })

  it('shows everything when asked, because Watching hides and never forbids', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    await blockedRun(core, call, 'beta')
    core.operators.unwatch(anna.id, 'beta')
    const hidden = await core.operators.run(as('anna'), () => call('inbox.list')) as Item[]
    const all = await core.operators.run(as('anna'), () => call('inbox.list', { all: true })) as Item[]
    expect(hidden.some(i => i.project_id === 'beta')).toBe(false)
    expect(all.some(i => i.project_id === 'beta')).toBe(true)
  })

  it('is the whole company when nobody is identified', async () => {
    const { call, core } = api()
    core.applyConfig({ ...core.config, identity: { ...core.config.identity, enabled: false } })
    await blockedRun(core, call, 'atlas')
    const items = await call('inbox.list') as Item[]
    expect(items.some(i => i.project_id === 'atlas')).toBe(true)
  })
})

describe('joining a project by acting in it', () => {
  it('starts watching what you create', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    expect(core.operators.watching(anna.id)).toContain('atlas')
  })

  it('starts watching a project you act in', async () => {
    const { call, core, as } = api()
    const anna = as('anna'), bob = as('bob')
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    await core.operators.run(bob, () => call('runs.create', { process_id: 'research-to-product', project_id: 'atlas' }))
    expect(core.operators.watching(bob.id)).toContain('atlas')
  })

  it('does not enrol anyone on a read', async () => {
    const { call, core, as } = api()
    const anna = as('anna'), bob = as('bob')
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    await core.operators.run(bob, () => call('runs.list', { project_id: 'atlas' }))
    expect(core.operators.watching(bob.id)).toEqual([])
  })
})

describe('what a project-less item is, and is not', () => {
  it('gives a linked meeting the project of the run it hangs off', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    const run = await core.operators.run(anna, () => call('runs.create', { process_id: 'research-to-product', project_id: 'atlas' })) as { id: string }
    // A meeting started from a run carries no project of its own; before this it fell into the Company bucket.
    const m = await core.operators.run(anna, () => call('meetings.meet_now', { agenda_md: '# x', participants: 'management', title: 'Review', linked_run_id: run.id })) as { meeting: { id: string } }
    core.store.meetings.put({ ...core.store.meetings.get(m.meeting.id)!, status: 'ready' })
    const items = await core.operators.run(as('anna'), () => call('inbox.list')) as Item[]
    expect(items.find(i => i.ref_id === m.meeting.id)?.project_id).toBe('atlas')
  })

  it('tags an event with its project without filtering the stream on it', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    const seen: { type: string; project_id?: string }[] = []
    core.hub.subscribe(ev => { seen.push(ev as never) })
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    await core.operators.run(anna, () => call('runs.create', { process_id: 'research-to-product', project_id: 'atlas' }))
    expect(seen.some(e => e.project_id === 'atlas')).toBe(true)
  })
})

describe('unwatching', () => {
  it('sticks, rather than being undone by the enrolment on its own call', async () => {
    const { call, core, as } = api()
    const anna = as('anna')
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    expect(core.operators.watching(anna.id)).toContain('atlas')
    await core.operators.run(core.operators.identify({ 'remote-user': 'anna' })!, () => call('operators.unwatch', { project_id: 'atlas' }))
    expect(core.operators.watching(anna.id)).toEqual([])
  })

  it('changes only the Operator making the call, never one they name', async () => {
    const { call, core, as } = api()
    const anna = as('anna'), bob = as('bob')
    await core.operators.run(anna, () => call('projects.create', { id: 'atlas', display_name: 'Atlas' }))
    await core.operators.run(bob, () => call('operators.watch', { project_id: 'atlas', operator_id: anna.id }))
    expect(core.operators.watching(bob.id)).toContain('atlas')
    expect(core.operators.watching(anna.id)).toEqual(['atlas'])
  })
})
