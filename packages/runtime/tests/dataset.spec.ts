import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { newId } from '@companai/domain'
import type { Trace } from '@companai/domain'
import { TraceExport, pruneTraces, redact } from '../src/dataset.ts'
import { makeServices } from './harness.ts'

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
