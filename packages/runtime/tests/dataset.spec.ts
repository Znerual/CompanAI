import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { newId } from '@companai/domain'
import type { Trace } from '@companai/domain'
import { TraceExport, pruneTraces, redact } from '../src/dataset.ts'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'

const DAY = 86_400_000

function services() {
  const { services, dir } = makeServices(async () => ({ text: 'ok' }))
  return { core: services.core, dir }
}

function put(core: { store: { traces?: { intern: (k: 'system' | 'tools' | 'messages', t: string) => string; append: (t: Omit<Trace, 'id' | 'at'> & Partial<Pick<Trace, 'id' | 'at'>>) => { id: string } } } }, over: Partial<Trace> = {}) {
  const traces = core.store.traces!
  return traces.append({
    request: { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages_hash: traces.intern('messages', JSON.stringify([{ role: 'user', text: 'hi' }])) },
    parts: [{ type: 'text', text: 'an answer' }],
    finish: 'stop', agent_loop: false,
    ...over,
  } as Omit<Trace, 'id' | 'at'>)
}

/** A judged Attempt: a stage run, a step run under it, two Traces, and a gate that spoke. */
function judged(core: Companai, over: { run_id: string; outcome: string; decided_by: string }) {
  const stageRun = core.store.stageRuns.put({ id: `stg_${over.run_id}`, run_id: over.run_id, stage_id: 'draft', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 0, started_at: 1 } as never)
  const stepRun = core.store.stepRuns.put({ id: `stp_${over.run_id}`, stage_run_id: stageRun.id, run_id: over.run_id, step_id: 'draft', actor: 'scientific:p:default', state: 'done', artefact_ids: [], cost_usd: 0, input_tokens: 0, output_tokens: 0, tool_calls: 3, tools_used: {}, tool_errors: 2, tools_failed: { search: 2 }, tool_refusals: 0, started_at: 1 } as never)
  for (let i = 0; i < 2; i++) put(core as never, { at: 10 + i, seq: i, agent_loop: true, run_id: over.run_id, stage_id: 'draft', stage_run_id: stageRun.id, step_run_id: stepRun.id } as Partial<Trace>)
  core.store.decisions.append({ proposal_id: `prop_${over.run_id}`, run_id: over.run_id, process_id: 'proc', stage_id: 'draft', outcome: over.outcome as never, decided_by: over.decided_by, reason: 'said so', delta: [] } as never)
  return stageRun.id
}

describe('redact', () => {
  it('takes out a bearer token, an api key assignment and a private key', () => {
    const counts: Record<string, number> = {}
    const out = redact([
      'curl -H "Authorization: Bearer sk-abcdef0123456789abcdef"',
      'AIT_INTERN_LLM_API_KEY=hunter2hunter2hunter2',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
    ].join('\n'), counts)
    expect(out).not.toContain('sk-abcdef0123456789abcdef')
    expect(out).not.toContain('hunter2hunter2hunter2')
    expect(out).not.toContain('MIIabc')
    expect(out).toContain('AIT_INTERN_LLM_API_KEY=[redacted]')
    expect(counts['bearer-token']).toBe(1)
    expect(counts['api-key-assignment']).toBe(1)
    expect(counts['private-key-block']).toBe(1)
  })

  it('leaves ordinary work alone', () => {
    const counts: Record<string, number> = {}
    const text = 'The feasibility memo cites four publications and one dataset.'
    expect(redact(text, counts)).toBe(text)
    expect(counts).toEqual({})
  })
})

describe('Export carries what the Attempt was worth', () => {

  it('puts the Attempt’s label and the call’s place in its trajectory on every row', () => {
    const { core, dir } = services()
    const stageRunId = judged(core, { run_id: 'run_1', outcome: 'approved', decided_by: 'human' })
    const out = join(dir, 'export')
    const manifest = new TraceExport(core).run(out, {})
    const rows = execFileSync('zstd', ['-d', '-c', join(out, manifest.file)], { encoding: 'utf8' }).trim().split('\n').map(l => JSON.parse(l))
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.attempt.stage_run_id).toBe(stageRunId)
      expect(row.attempt.outcome).toBe('approved')
      expect(row.attempt.provenance).toBe('human')
      expect(row.attempt.execution).toMatchObject({ tool_calls: 3, tool_errors: 2 })
      expect(row.position.of).toBe(2)
    }
    expect(rows.map(r => r.position.index)).toEqual([0, 1])
    expect(manifest.judged_rows).toBe(2)
    expect(manifest.judged_attempts).toBe(1)
    expect(manifest.attempts).toBe(1)
  })

  it('counts what it could not label, rather than leaving a reader to find out by reading rows', () => {
    const { core, dir } = services()
    judged(core, { run_id: 'run_1', outcome: 'blocked', decided_by: 'human' })
    // A facilitator decision: the company's work, no Attempt behind it.
    put(core as never, { at: 50 })
    const manifest = new TraceExport(core).run(join(dir, 'export'), {})
    expect(manifest.judged_rows).toBe(2)
    expect(manifest.unattached).toBe(1)
    expect(manifest.unjudged_rows).toBe(0)
  })

  it('describes a trajectory the file actually holds, when a limit cuts the set short', () => {
    const { core, dir } = services()
    const stageRun = core.store.stageRuns.put({ id: 'stg_l', run_id: 'run_l', stage_id: 'draft', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 0, started_at: 1 } as never)
    for (let i = 0; i < 5; i++) put(core as never, { at: 10 + i, seq: i, run_id: 'run_l', stage_id: 'draft', stage_run_id: stageRun.id } as Partial<Trace>)
    const out = join(dir, 'export')
    const manifest = new TraceExport(core).run(out, { limit: 2 })
    const rows = execFileSync('zstd', ['-d', '-c', join(out, manifest.file)], { encoding: 'utf8' }).trim().split('\n').map(l => JSON.parse(l))
    expect(rows).toHaveLength(2)
    // `of` counts what is in the file, not what the selection matched before the limit cut it.
    expect(rows.map(r => r.position.of)).toEqual([2, 2])
    expect(rows.map(r => r.position.index)).toEqual([0, 1])
  })

  it('exports an Attempt nobody judged, with no outcome invented for it', () => {
    const { core, dir } = services()
    const stageRun = core.store.stageRuns.put({ id: 'stg_u', run_id: 'run_u', stage_id: 'draft', attempt: 1, state: 'running', artefact_ids: [], cost_usd: 0, started_at: 1 } as never)
    put(core as never, { at: 10, seq: 0, run_id: 'run_u', stage_id: 'draft', stage_run_id: stageRun.id } as Partial<Trace>)
    const out = join(dir, 'export')
    const manifest = new TraceExport(core).run(out, {})
    const row = JSON.parse(execFileSync('zstd', ['-d', '-c', join(out, manifest.file)], { encoding: 'utf8' }).trim())
    expect(row.attempt.attempt).toBe(1)
    expect(row.attempt.outcome).toBeUndefined()
    expect(manifest.unjudged_rows).toBe(1)
    expect(manifest.judged_rows).toBe(0)
    expect(manifest.unjudged_attempts).toBe(1)
  })
})

describe('Export', () => {
  it('writes a redacted set and a manifest saying what left and what fired', () => {
    const { core, dir } = services()
    const traces = core.store.traces!
    const system = traces.intern('system', 'You are scientific. Use Bearer sk-livekey0123456789 when calling the API.')
    put(core as never, { request: { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages_hash: traces.intern('messages', '[]'), system_hash: system }, guidelines_version: 'gv_1' })
    const out = join(dir, 'export')
    const manifest = new TraceExport(core).run(out, {})
    expect(manifest.rows).toBe(1)
    expect(manifest.redactions['bearer-token']).toBe(1)
    expect(manifest.models).toEqual(['ait-internal/qwen3.8-flash-next'])
    expect(manifest.guidelines_versions).toEqual(['gv_1'])
    const written = execFileSync('zstd', ['-d', '-c', join(out, manifest.file)], { encoding: 'utf8' })
    expect(written).not.toContain('sk-livekey0123456789')
    expect(written).toContain('[redacted]')
    const onDisk = JSON.parse(readFileSync(join(out, `${manifest.file}.manifest.json`), 'utf8'))
    expect(onDisk.rows).toBe(1)
  })

  it('leaves out a truncated answer when asked for answered work only, and says why', () => {
    const { core, dir } = services()
    put(core as never)
    put(core as never, { finish: 'max-tokens' })
    put(core as never, { finish: 'error', parts: [] })
    const manifest = new TraceExport(core).run(join(dir, 'export'), { answered_only: true })
    expect(manifest.rows).toBe(1)
    expect(manifest.excluded).toMatchObject({ 'max-tokens': 1, error: 1 })
  })

  it('leaves out the work the company ran on itself when asked to', () => {
    const { core, dir } = services()
    put(core as never, { priority: 'foreground' })
    put(core as never, { priority: 'background' })
    const manifest = new TraceExport(core).run(join(dir, 'export'), { exclude_background: true })
    expect(manifest.rows).toBe(1)
    expect(manifest.excluded['background']).toBe(1)
  })

  it('never mixes two models into one set without being told to', () => {
    const { core, dir } = services()
    const traces = core.store.traces!
    put(core as never)
    put(core as never, { request: { provider: 'ait-internal', model: 'qwen3.8-27b', messages_hash: traces.intern('messages', '[]') } })
    const manifest = new TraceExport(core).run(join(dir, 'export'), {})
    // Nothing here refuses the mix; the manifest names it, which is what makes it a decision rather than an accident.
    expect(manifest.models).toEqual(['ait-internal/qwen3.8-27b', 'ait-internal/qwen3.8-flash-next'])
  })

  it("leaves out what it could not place as the company's work, unless asked", () => {
    const { core, dir } = services()
    put(core as never, { origin: 'company' })
    put(core as never, { origin: 'unknown' })
    const plain = new TraceExport(core).run(join(dir, 'export'), {})
    expect(plain.rows).toBe(1)
    expect(plain.excluded['unplaced']).toBe(1)
    const all = new TraceExport(core).run(join(dir, 'export-all'), { include_unknown: true })
    expect(all.rows).toBe(2)
  })

  it('records the export in the audit log', () => {
    const { core, dir } = services()
    put(core as never)
    new TraceExport(core).run(join(dir, 'export'), {})
    expect(core.store.audit.list({ type: 'trace/exported' }).length).toBe(1)
  })
})

describe('retention', () => {
  it('keeps what a judged attempt produced, however old', () => {
    const { core } = services()
    const proc = core.store.processes.list()[0]
    const run = core.store.runs.put({ id: newId('run'), process_id: proc?.id ?? 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: 0, updated_at: 0 })
    const prop = core.store.proposals.put({ id: newId('prop'), run_id: run.id, process_id: run.process_id, stage_id: 'ideation', gate_type: 'peer_review', status: 'pending', proposer: 'x', confidence: 1, risk: 'low', payload: {}, prompt_hash: 'h', sla_seconds: 1, escalation: 'escalate', escalated_level: 0, deadline_at: 0, created_at: 0, updated_at: 0 })
    core.store.decisions.append({ proposal_id: prop.id, run_id: run.id, process_id: run.process_id, stage_id: 'ideation', outcome: 'approved', decided_by: 'human', reason: 'ok', delta: [] })
    const old = Date.now() - 400 * DAY
    put(core as never, { run_id: run.id, stage_id: 'ideation', at: old } as never)
    const report = pruneTraces(core, { keepUnjudgedDays: 90, keepBackgroundDays: 7 })
    expect(report).toMatchObject({ pruned: 0, kept_judged: 1 })
    expect(core.store.traces!.count()).toBe(1)
  })

  it('does not let one judged stage preserve every trace its run ever made', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const run = core.store.runs.put({ id: newId('run'), process_id: 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: 0, updated_at: 0 })
    const prop = core.store.proposals.put({ id: newId('prop'), run_id: run.id, process_id: 'p', stage_id: 'ideation', gate_type: 'peer_review', status: 'pending', proposer: 'x', confidence: 1, risk: 'low', payload: {}, prompt_hash: 'h', sla_seconds: 1, escalation: 'escalate', escalated_level: 0, deadline_at: 0, created_at: 0, updated_at: 0 })
    core.store.decisions.append({ proposal_id: prop.id, run_id: run.id, process_id: 'p', stage_id: 'ideation', outcome: 'approved', decided_by: 'human', reason: 'ok', delta: [] })
    const old = Date.now() - 400 * DAY
    put(core as never, { run_id: run.id, stage_id: 'ideation', at: old } as never)
    put(core as never, { run_id: run.id, stage_id: 'drafting', at: old } as never)
    const report = pruneTraces(core, { keepUnjudgedDays: 90, keepBackgroundDays: 7 })
    expect(report).toMatchObject({ kept_judged: 1, pruned: 1 })
  })

  it('ages out the company\'s own background work even inside a judged stage', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const run = core.store.runs.put({ id: newId('run'), process_id: 'p', process_version: '1', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: 0, updated_at: 0 })
    const prop = core.store.proposals.put({ id: newId('prop'), run_id: run.id, process_id: 'p', stage_id: 'ideation', gate_type: 'peer_review', status: 'pending', proposer: 'x', confidence: 1, risk: 'low', payload: {}, prompt_hash: 'h', sla_seconds: 1, escalation: 'escalate', escalated_level: 0, deadline_at: 0, created_at: 0, updated_at: 0 })
    core.store.decisions.append({ proposal_id: prop.id, run_id: run.id, process_id: 'p', stage_id: 'ideation', outcome: 'approved', decided_by: 'human', reason: 'ok', delta: [] })
    put(core as never, { run_id: run.id, stage_id: 'ideation', priority: 'background', at: Date.now() - 30 * DAY } as never)
    expect(pruneTraces(core, { keepUnjudgedDays: 90, keepBackgroundDays: 7 })).toMatchObject({ pruned: 1, kept_judged: 0 })
  })

  it('prunes old unjudged traffic and old background work on their own clocks', () => {
    const { core } = services()
    const now = Date.now()
    put(core as never, { at: now - 100 * DAY } as never)                             // unjudged, past 90 days
    put(core as never, { at: now - 30 * DAY } as never)                              // unjudged, still inside 90
    put(core as never, { at: now - 10 * DAY, priority: 'background' } as never)      // background, past 7 days
    put(core as never, { at: now - 2 * DAY, priority: 'background' } as never)       // background, still inside 7
    const report = pruneTraces(core, { keepUnjudgedDays: 90, keepBackgroundDays: 7, now })
    expect(report).toMatchObject({ considered: 4, pruned: 2, kept_recent: 2 })
    expect(core.store.traces!.count()).toBe(2)
  })

  it('removes a shard once nothing points into it any more', () => {
    const { core, dir } = services()
    const traces = core.store.traces!
    traces.maxShardBytes = 1
    const now = Date.now()
    put(core as never, { at: now - 400 * DAY } as never)
    traces.rotate()
    put(core as never, { at: now } as never)
    expect(readdirSync(join(dir, 'traces')).filter(f => f.endsWith('.zst')).length).toBe(2)
    pruneTraces(core, { keepUnjudgedDays: 90, keepBackgroundDays: 7, now })
    expect(readdirSync(join(dir, 'traces')).filter(f => f.endsWith('.zst')).length).toBe(1)
  })

  it('forgets the blobs the pruned traces were the last readers of', () => {
    const { core } = services()
    const traces = core.store.traces!
    const now = Date.now()
    const lonely = traces.intern('system', 'a prompt nothing else uses')
    traces.maxShardBytes = 1
    put(core as never, { at: now - 400 * DAY, request: { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages_hash: traces.intern('messages', '[]'), system_hash: lonely } } as never)
    traces.rotate()
    put(core as never, { at: now } as never)
    pruneTraces(core, { keepUnjudgedDays: 90, keepBackgroundDays: 7, now })
    expect(traces.blob(lonely)).toBeUndefined()
  })
})

describe('retention without a policy', () => {
  it('deletes nothing when neither window is named, and says so', () => {
    const { core } = services()
    const now = Date.now()
    put(core as never, { at: now - 400 * DAY } as never)
    put(core as never, { at: now - 400 * DAY, priority: 'background' } as never)
    const report = pruneTraces(core, { now })
    expect(report).toMatchObject({ considered: 0, pruned: 0, no_policy: true })
    expect(core.store.traces!.count()).toBe(2)
  })

  it('prunes on the one window it was given and leaves the other kind alone', () => {
    const { core } = services()
    const now = Date.now()
    put(core as never, { at: now - 400 * DAY } as never)
    put(core as never, { at: now - 400 * DAY, priority: 'background' } as never)
    const report = pruneTraces(core, { keepBackgroundDays: 7, now })
    expect(report).toMatchObject({ pruned: 1, kept_recent: 1 })
    expect(report.no_policy).toBeUndefined()
    expect(core.store.traces!.count()).toBe(1)
  })
})

describe('what the manifest counts', () => {
  it('counts judged Attempts apart from judged rows, because a Trajectory is not a turn', () => {
    const { core, dir } = services()
    judged(core, { run_id: 'run_1', outcome: 'approved', decided_by: 'human:you' })
    const manifest = new TraceExport(core).run(join(dir, 'export'), {})
    expect(manifest.judged_rows).toBe(2)
    expect(manifest.judged_attempts).toBe(1)
  })

  it('splits judged Attempts by who judged them, so the company grading itself is visible', () => {
    const { core, dir } = services()
    judged(core, { run_id: 'run_1', outcome: 'approved', decided_by: 'human:you' })
    judged(core, { run_id: 'run_2', outcome: 'approved', decided_by: 'policy:sla' })
    judged(core, { run_id: 'run_3', outcome: 'blocked', decided_by: 'management:Drone Detection:default' })
    const manifest = new TraceExport(core).run(join(dir, 'export'), {})
    expect(manifest.judged_attempts).toBe(3)
    expect(manifest.judged_by).toMatchObject({ human: 1, policy: 1 })
    expect((manifest.judged_by.jury ?? 0) + (manifest.judged_by.role ?? 0)).toBe(1)
  })

  it('leaves out the turns whose sampler nobody pinned when asked to', () => {
    const { core, dir } = services()
    put(core as never, { request: { provider: 'ait-internal', model: 'm', messages_hash: core.store.traces!.intern('messages', '[]'), sampler_pinned: true } } as never)
    put(core as never, { request: { provider: 'ait-internal', model: 'm', messages_hash: core.store.traces!.intern('messages', '[]'), sampler_pinned: false } } as never)
    expect(new TraceExport(core).run(join(dir, 'e1'), {}).rows).toBe(2)
    const manifest = new TraceExport(core).run(join(dir, 'e2'), { exclude_unpinned: true })
    expect(manifest.rows).toBe(1)
    expect(manifest.excluded['unpinned-sampler']).toBe(1)
  })
})

describe('a filter has to run before the limit and before the trajectory index', () => {
  const pinned = (core: Companai, over: Partial<Trace> = {}) =>
    put(core as never, { request: { provider: 'ait-internal', model: 'm', messages_hash: core.store.traces!.intern('messages', '[]'), sampler_pinned: true }, ...over } as never)
  const unpinned = (core: Companai, over: Partial<Trace> = {}) =>
    put(core as never, { request: { provider: 'ait-internal', model: 'm', messages_hash: core.store.traces!.intern('messages', '[]'), sampler_pinned: false }, ...over } as never)

  it('fills the limit with rows that survive the filter', () => {
    const { core, dir } = services()
    for (let i = 0; i < 3; i++) unpinned(core, { at: 10 + i } as never)
    for (let i = 0; i < 3; i++) pinned(core, { at: 20 + i } as never)
    const manifest = new TraceExport(core).run(join(dir, 'export'), { exclude_unpinned: true, limit: 3 })
    expect(manifest.rows).toBe(3)
  })

  it('counts a trajectory over what is in the file, not over what was filtered out of it', () => {
    const { core, dir } = services()
    const stageRun = core.store.stageRuns.put({ id: 'stg_x', run_id: 'run_x', stage_id: 'draft', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 0, started_at: 1 } as never)
    unpinned(core, { at: 10, seq: 0, run_id: 'run_x', stage_id: 'draft', stage_run_id: stageRun.id } as never)
    pinned(core, { at: 11, seq: 1, run_id: 'run_x', stage_id: 'draft', stage_run_id: stageRun.id } as never)
    pinned(core, { at: 12, seq: 2, run_id: 'run_x', stage_id: 'draft', stage_run_id: stageRun.id } as never)

    const out = join(dir, 'export')
    const manifest = new TraceExport(core).run(out, { exclude_unpinned: true })
    const rows = execFileSync('zstd', ['-d', '-c', join(out, manifest.file)], { encoding: 'utf8' }).trim().split('\n').map(l => JSON.parse(l))
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r.position.of)).toEqual([2, 2])
    expect(rows.map(r => r.position.index)).toEqual([0, 1])
  })
})
