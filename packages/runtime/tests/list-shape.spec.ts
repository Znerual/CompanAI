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
