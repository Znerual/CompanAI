import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CompanaiStore } from '../src/index.ts'
import { runMigrations } from '../src/migrations.ts'
import { migrationSteps } from '../src/steps.ts'

/** Run one history step again, the way a fresh database would reach it. The constructor has already run them all. */
function rerun(s: CompanaiStore, id: string): void {
  s.db.prepare('DELETE FROM applied_migrations WHERE id = ?').run(id)
  runMigrations(s.db, migrationSteps(s.traces).filter(m => m.id === id), fn => s.transaction(fn))
}
import { JsonRepo } from '../src/repo.ts'
import { bestScore, childrenOf, lexicalEmbedding, parseProcessYaml, newId, replayDefects, treeCost, MeetingTurn } from '@companai/domain'

const root = resolve(import.meta.dirname, '../../..')

describe('CompanaiStore', () => {
  it('stores versioned processes, runs, proposals and chained decisions', () => {
    const s = CompanaiStore.memory()
    const proc = parseProcessYaml(readFileSync(resolve(root, 'processes/examples/research-to-product.yaml'), 'utf8'))
    s.processes.put(proc, 'processes/examples/research-to-product.yaml')
    expect(s.processes.list().map(p => p.id)).toEqual(['research-to-product'])
    s.processes.put({ ...proc, version: '9.9.9' })
    expect(s.processes.require('research-to-product').version).toBe('9.9.9')
    expect(s.processes.get('research-to-product', proc.version)?.version).toBe(proc.version)
    expect(s.processes.versions('research-to-product').length).toBe(2)

    const now = Date.now()
    const run = s.runs.put({ id: newId('run'), process_id: proc.id, process_version: '1.1.0', state: 'running', current_stage_id: 'ideation', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: now, updated_at: now })
    expect(s.runs.list({ state: 'running' }).length).toBe(1)
    const prop = s.proposals.put({ id: newId('prop'), run_id: run.id, process_id: proc.id, stage_id: 'ideation', gate_type: 'peer_review', status: 'pending', proposer: 'scientific', confidence: 0.9, risk: 'medium', payload: {}, prompt_hash: 'x', sla_seconds: 10, escalation: 'escalate', escalated_level: 0, deadline_at: now + 10000, created_at: now, updated_at: now })
    const d1 = s.decisions.append({ proposal_id: prop.id, run_id: run.id, process_id: proc.id, stage_id: 'ideation', outcome: 'approved', decided_by: 'chairman', reason: 'ok', delta: [] })
    const d2 = s.decisions.append({ proposal_id: prop.id, run_id: run.id, process_id: proc.id, stage_id: 'ideation', outcome: 'rejected', decided_by: 'chairman', reason: 'no', delta: [] })
    expect(d2.prev_hash).toBe(d1.hash)
    expect(s.decisions.verify()).toMatchObject({ ok: true, count: 2 })
    s.close()
  })

  it('audit chain appends, lists, verifies', () => {
    const s = CompanaiStore.memory()
    const a = s.audit.append({ type: 'process/created', actor: 'human', ref_kind: 'run', ref_id: 'run_1', payload: { x: 1 } })
    const b = s.audit.append({ type: 'process/advanced', actor: 'system', ref_kind: 'run', ref_id: 'run_1', payload: { y: 2 } })
    expect(b.prev_hash).toBe(a.hash)
    expect(s.audit.verify()).toMatchObject({ ok: true, count: 2 })
    expect(s.audit.list({ ref_id: 'run_1' }).length).toBe(2)
    expect(s.audit.list({ type: 'process/*' }).length).toBe(2)
    s.db.prepare('UPDATE audit SET payload = ? WHERE seq = 1').run('{"x":42}')
    expect(s.audit.verify().ok).toBe(false)
    s.close()
  })

  it('knowledge vector search respects scopes', () => {
    const s = CompanaiStore.memory()
    const put = (id: string, content: string, scope: 'instance' | 'project' | 'shared' | 'global', owner?: string, project_id?: string) =>
      s.knowledge.put({ id, title: id, content, kind: 'finding', scope, ...(owner ? { owner } : {}), ...(project_id ? { project_id } : {}), created_by: 'test', tags: [], created_at: Date.now() }, lexicalEmbedding(content))
    put('k1', 'qwen benchmark mmlu 12 percent lift', 'instance', 'scientific:p:aris', 'p')
    put('k2', 'qwen benchmark on gsm8k regression', 'project', undefined, 'p')
    put('k3', 'pricing strategy enterprise customers', 'shared', 'business')
    put('k4', 'qwen benchmark from other character', 'instance', 'scientific:p:chen', 'p')
    const hits = s.knowledge.search(lexicalEmbedding('qwen benchmark'), { scopes: [{ scope: 'instance', owner: 'scientific:p:aris' }, { scope: 'project' }] , project_id: 'p' }, 5)
    expect(hits.map(h => h.item.id).sort()).toEqual(['k1', 'k2'])
    expect(hits[0]!.score).toBeGreaterThan(0.2)
    s.close()
  })

  it('lists knowledge by significance, so an old important lesson is not lost behind newer ones', () => {
    const s = CompanaiStore.memory()
    const t0 = Date.now()
    const put = (id: string, significance: number, age: number) =>
      s.knowledge.put({ id, title: id, content: id, kind: 'finding', scope: 'global', significance, created_by: 'test', tags: [], created_at: t0 - age }, lexicalEmbedding(id))
    put('old-important', 0.95, 1000)
    for (let i = 0; i < 5; i++) put(`new-${i}`, 0.4, i)
    put('old-tie', 0.4, 2000)
    expect(s.knowledge.list({ scopes: [{ scope: 'global' }] }, 3).map(k => k.id)).toEqual(['new-0', 'new-1', 'new-2'])
    expect(s.knowledge.list({ scopes: [{ scope: 'global' }] }, 3, 'significance').map(k => k.id)).toEqual(['old-important', 'new-0', 'new-1'])
    s.close()
  })

  it('ledger sums per run', () => {
    const s = CompanaiStore.memory()
    s.ledger.add({ kind: 'actual', run_id: 'r1', provider: 'p', model: 'm', input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.01 })
    s.ledger.add({ kind: 'actual', run_id: 'r1', provider: 'p', model: 'm', input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.02 })
    s.ledger.add({ kind: 'actual', run_id: 'r2', provider: 'p', model: 'm', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 5 })
    expect(s.ledger.sum({ run_id: 'r1' }).cost_usd).toBeCloseTo(0.03)
    expect(s.ledger.total()).toBeCloseTo(5.03)
    s.close()
  })

  it('sums the tokens one endpoint spent since a moment, which is what a window total is measured against', () => {
    const s = CompanaiStore.memory()
    const now = Date.now()
    s.ledger.add({ kind: 'actual', provider: 'lmstudio', model: 'm', input_tokens: 100, output_tokens: 50, cache_read_tokens: 999, cache_write_tokens: 999, cost_usd: 0, ts: now - 3600_000 })
    s.ledger.add({ kind: 'actual', provider: 'lmstudio', model: 'm', input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, ts: now })
    s.ledger.add({ kind: 'actual', provider: 'mistral', model: 'm', input_tokens: 7, output_tokens: 3, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 1, ts: now })
    // Only this endpoint, only this window, and only the tokens an allowance counts: cache reads and writes are not in it.
    expect(s.ledger.tokensByProvider('lmstudio', now - 60_000)).toBe(15)
    expect(s.ledger.tokensByProvider('lmstudio', now - 7200_000)).toBe(165)
    expect(s.ledger.tokensByProvider('anthropic', 0)).toBe(0)
    s.close()
  })

  it('sorts numeric index columns numerically (seq 10 after 9) and counts in SQL', () => {
    const s = CompanaiStore.memory()
    const now = Date.now()
    for (let i = 1; i <= 12; i++) s.turns.put({ id: `turn-${i}`, meeting_id: 'm1', seq: i, kind: 'user', speaker: 'human', private: false, addressed_to: 'all', text: `t${i}`, artefact_ids: [], round: 1, created_at: now + i })
    expect(s.turns.list({ meeting_id: 'm1' }, { orderBy: 'seq DESC', limit: 1 })[0]?.seq).toBe(12)
    expect(s.turns.count({ meeting_id: 'm1' })).toBe(12)
    expect(() => s.turns.list({}, { orderBy: 'seq; DROP TABLE turns' })).toThrow()
    s.close()
  })

  it('rebuilds tables that were created with TEXT index columns', () => {
    const s = CompanaiStore.memory()
    // Simulate a database written by an older build: recreate the turns table with TEXT-typed index columns.
    s.db.exec('DROP TABLE meeting_turns; CREATE TABLE meeting_turns (id TEXT PRIMARY KEY, meeting_id TEXT, seq TEXT, round TEXT, created_at TEXT, data TEXT NOT NULL, updated_at REAL NOT NULL)')
    const now = Date.now()
    for (let i = 1; i <= 11; i++) s.db.prepare('INSERT INTO meeting_turns (id, meeting_id, seq, round, created_at, data, updated_at) VALUES (?,?,?,?,?,?,?)').run(`t${i}`, 'm1', i, 1, now + i, JSON.stringify({ id: `t${i}`, meeting_id: 'm1', seq: i, kind: 'user', speaker: 'human', private: false, addressed_to: 'all', text: `t${i}`, artefact_ids: [], round: 1, created_at: now + i }), now)
    expect((s.db.prepare("SELECT typeof(seq) AS t FROM meeting_turns LIMIT 1").get() as { t: string }).t).toBe('text')
    const migrated = new JsonRepo(s.db, { table: 'meeting_turns', schema: MeetingTurn, indexes: { meeting_id: r => r.meeting_id, seq: r => r.seq, round: r => r.round } })
    expect((s.db.prepare("SELECT typeof(seq) AS t FROM meeting_turns LIMIT 1").get() as { t: string }).t).not.toBe('text')
    expect(migrated.list({ meeting_id: 'm1' }, { orderBy: 'seq DESC', limit: 1 })[0]?.seq).toBe(11)
    s.close()
  })

  it('transactions nest and audit append joins the enclosing transaction', () => {
    const s = CompanaiStore.memory()
    expect(() => s.transaction(() => {
      s.audit.append({ type: 'x/one', actor: 'test', payload: {} })
      s.transaction(() => { s.kvSet('k', 1) })
      throw new Error('boom')
    })).toThrow('boom')
    expect(s.audit.count()).toBe(0)
    expect(s.kvGet('k')).toBeUndefined()
    const ev = s.audit.append({ type: 'x/two', actor: 'test', payload: {} })
    expect(ev.seq).toBe(1)
    expect(s.audit.verify().ok).toBe(true)
    s.close()
  })
})

describe('ledger project booking and catalogue', () => {
  it('books ledger entries to a project, sums by project and month, and backfills old rows from runs and meetings', () => {
    const s = CompanaiStore.memory()
    const now = Date.now()
    s.projects.put({ id: 'leit', display_name: 'Leit', kind: 'leit', default_booking: true, process_ids: [], template_review: {}, created_by: 'human', created_at: now })
    const run = s.runs.put({ id: newId('run'), process_id: 'p', process_version: '1.0.0', state: 'running', current_stage_id: 'a', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: 'proj-a', created_at: now, updated_at: now })
    s.ledger.add({ kind: 'actual', provider: 'x', model: 'm', cost_usd: 1, project_id: 'leit' })
    s.ledger.add({ kind: 'actual', provider: 'x', model: 'm', cost_usd: 2, project_id: 'leit', ts: now - 40 * 86400_000 })
    s.ledger.add({ kind: 'actual', provider: 'x', model: 'm', cost_usd: 4, project_id: 'proj-a', run_id: run.id })
    expect(s.ledger.sum({ project_id: 'leit' }).cost_usd).toBe(3)
    expect(s.ledger.sum({ project_id: 'leit', since: now - 86400_000 }).cost_usd).toBe(1)
    expect(Object.fromEntries(s.ledger.byProject().map(r => [r.project_id, r.cost_usd]))).toEqual({ leit: 3, 'proj-a': 4 })
    // an old row without project_id (pre-migration shape) is backfilled from its run on the next open
    s['db'].prepare("INSERT INTO ledger (id, ts, kind, run_id, provider, model, cost_usd, data) VALUES ('led_old', ?, 'actual', ?, 'x', 'm', 8, ?)").run(now, run.id, JSON.stringify({ id: 'led_old', ts: now, kind: 'actual', run_id: run.id, provider: 'x', model: 'm', cost_usd: 8 }))
    s.kvSet('ledger.project_backfill', false)
    rerun(s, '0003-ledger-project-backfill')
    expect(s.ledger.sum({ project_id: 'proj-a' }).cost_usd).toBe(12)
    expect(s.ledger.list({ project_id: 'proj-a' }).find(e => e.id === 'led_old')?.project_id).toBe('proj-a')
  })

  it('catalogue: upsert keeps annotations while the hash is unchanged, full-text and vector search find entries', () => {
    const s = CompanaiStore.memory()
    const base = { kind: 'repo' as const, project_id: 'leit', root: '/r', title: 'FlowDiffusion', summary: '', tags: [], related_projects: [], meta: { languages: { Python: 12 } }, excerpt: '# FlowDiffusion\nOptical flow estimation with diffusion models for UAV footage.', size_bytes: 0, mtime: 1 }
    const a = s.catalogue.upsert({ ...base, path: '/r/FlowDiffusion', hash: 'c1' })
    expect(a.created).toBe(true)
    s.catalogue.annotate(a.entry.id, { summary: 'Diffusion-based optical flow for drone videos; the FlyingDrones benchmark code lives here.', tags: ['optical-flow', 'diffusion', 'uav'], by: 'librarian:leit:default' }, lexicalEmbedding('optical flow diffusion drones'))
    const again = s.catalogue.upsert({ ...base, path: '/r/FlowDiffusion', hash: 'c1' })
    expect(again.changed).toBe(false)
    expect(again.entry.summary).toContain('FlyingDrones')
    expect(again.entry.annotated_at).toBeTruthy()
    s.catalogue.upsert({ ...base, kind: 'publication', path: '/r/sleep.pdf', title: 'journal sleep paper', hash: 's1', excerpt: 'Sleep staging from wrist actigraphy: a deep learning approach' })
    expect(s.catalogue.stats()).toMatchObject({ total: 2, annotated: 1, by_kind: { repo: 1, publication: 1 } })
    const text = s.catalogue.search('optical flow', undefined)
    expect(text[0]?.entry.path).toBe('/r/FlowDiffusion')
    expect(text[0]?.via).toBe('text')
    expect(s.catalogue.search('actigraphy', undefined)[0]?.entry.kind).toBe('publication')
    expect(s.catalogue.search('actigraphy', undefined, { kind: 'repo' })).toHaveLength(0)
    const vec = s.catalogue.search('zzzz-nothing-textual', lexicalEmbedding('optical flow diffusion drones'))
    expect(vec[0]?.via).toBe('vector')
    expect(vec[0]?.entry.path).toBe('/r/FlowDiffusion')
    // a changed hash drops the annotation
    const changed = s.catalogue.upsert({ ...base, path: '/r/FlowDiffusion', hash: 'c2' })
    expect(changed.changed).toBe(true)
    expect(changed.entry.annotated_at).toBeUndefined()
    expect(s.catalogue.count({ annotated: false })).toBe(2)
    expect(s.catalogue.stale('/r', Date.now() + 1)).toHaveLength(2)
    expect(s.catalogue.remove(a.entry.id)).toBe(true)
    expect(s.catalogue.search('optical flow', undefined)).toHaveLength(0)
  })

  it('queries jobs by the run, meeting or project they belong to instead of scanning the newest N', () => {
    const s = CompanaiStore.memory()
    const job = (id: string, ref: Record<string, unknown>, kind = 'stage-execution') =>
      s.jobs.put({ id, kind, title: id, status: 'done', requested_by: 'human', ref, created_at: Number(id.slice(-1)), updated_at: 1 })
    job('job_1', { run_id: 'run_a' })
    job('job_2', { run_id: 'run_b' })
    job('job_3', { meeting_id: 'meet_a' }, 'meeting-worker')
    job('job_4', { project_id: 'proj_a' })
    expect(s.jobs.list({ run_id: 'run_a' }).map(j => j.id)).toEqual(['job_1'])
    expect(s.jobs.list({ meeting_id: 'meet_a' }).map(j => j.id)).toEqual(['job_3'])
    expect(s.jobs.list({ project_id: 'proj_a' }).map(j => j.id)).toEqual(['job_4'])
    expect(s.jobs.list({ run_id: ['run_a', 'run_b'] }, { orderBy: 'created_at ASC' }).map(j => j.id)).toEqual(['job_1', 'job_2'])
    // A job with no such ref is not matched by one, and asking for none matches none.
    expect(s.jobs.list({ run_id: null }).map(j => j.id).sort()).toEqual(['job_3', 'job_4'])
    expect(s.jobs.list({ run_id: [] })).toEqual([])
  })

  it('rolls a proposal, its decision record and its audit event back together when one of them fails', () => {
    const s = CompanaiStore.memory()
    const proposal = { id: 'prop_1', run_id: 'run_1', process_id: 'p', process_version: '1.0', stage_id: 'decide', gate_type: 'management', status: 'pending' as const, proposer: 'engineering', confidence: 0.9, risk: 'low' as const, payload: {}, prompt_hash: 'h', sla_seconds: 60, escalation: 'auto_approve' as const, escalated_level: 0, deadline_at: 2, created_at: 1, updated_at: 1 }
    s.proposals.put(proposal)
    const before = s.decisions.list({ run_id: 'run_1' }).length
    const auditBefore = s.audit.count()
    expect(() => s.transaction(() => {
      s.proposals.put({ ...proposal, status: 'approved' })
      s.decisions.append({ proposal_id: 'prop_1', run_id: 'run_1', process_id: 'p', stage_id: 'decide', outcome: 'approved', decided_by: 'management', reason: 'ok', delta: [] })
      s.audit.append({ type: 'decision/approved', actor: 'management', payload: { proposal_id: 'prop_1' }, ref_kind: 'proposal', ref_id: 'prop_1' })
      throw new Error('the run could not move')
    })).toThrow('the run could not move')
    expect(s.proposals.require('prop_1').status).toBe('pending')
    expect(s.decisions.list({ run_id: 'run_1' }).length).toBe(before)
    expect(s.audit.count()).toBe(auditBefore)
    // The chain is still verifiable: a rolled-back append left no gap in it.
    expect(s.decisions.verify().ok).toBe(true)
    expect(s.audit.verify().ok).toBe(true)
  })
})

describe('trace project booking', () => {
  /**
   * Traces written before capture resolved the booking project carry a null `project_id`, which makes a
   * `TraceExport` selected by project come back empty even though the work plainly belonged to one. They are
   * backfilled from the same sources the ledger's own backfill uses, and in the same order.
   */
  it('backfills a trace project from its run, its meeting and its persona, and leaves an unplaceable one alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'companai-trace-backfill-'))
    const s = new CompanaiStore({ path: join(dir, 'companai.sqlite'), tracesDir: join(dir, 'traces') })
    const now = Date.now()
    s.runs.put({ id: 'run_b', process_id: 'p', process_version: '1.0.0', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: 'drones', created_at: now, updated_at: now })
    s.meetings.put({ id: 'mtg_b', title: 'review', status: 'ready', purpose: 'general', template: 'status_review', participants: [], contributors: [], agenda_md: '', project_id: 'library', created_by: 'human', created_at: now, updated_at: now } as never)
    // Written as a row rather than through the repo: the backfill reads the indexed columns, and a full
    // PersonaInstance is a lot of shape to state for a join on three of them.
    s['db'].prepare('INSERT INTO personas (id, role, project_id, created_at, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('engineering:drones:default', 'engineering', 'drones', now, JSON.stringify({ id: 'engineering:drones:default' }), now)
    const hash = s.traces!.intern('messages', '[]')
    const req = { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages_hash: hash }
    const byRun = s.traces!.append({ request: req, parts: [], finish: 'stop', agent_loop: false, run_id: 'run_b' } as never)
    const byMeeting = s.traces!.append({ request: req, parts: [], finish: 'stop', agent_loop: false, meeting_id: 'mtg_b' } as never)
    const byActor = s.traces!.append({ request: req, parts: [], finish: 'stop', agent_loop: false, actor: 'engineering:drones:default' } as never)
    const orphan = s.traces!.append({ request: req, parts: [], finish: 'stop', agent_loop: false } as never)
    s['db'].exec('UPDATE traces SET project_id = NULL')
    s.kvSet('traces.project_backfill', false)
    rerun(s, '0004-traces-project-backfill')
    const project = (id: string) => (s['db'].prepare('SELECT project_id FROM traces WHERE id = ?').get(id) as { project_id: string | null }).project_id
    expect(project(byRun.id)).toBe('drones')
    expect(project(byMeeting.id)).toBe('library')
    expect(project(byActor.id)).toBe('drones')
    // Nothing places this one, and the default-booking rule is about spend metered from now on, not about old rows.
    expect(project(orphan.id)).toBeNull()
    s.close()
  })

  it('keeps a search tree with the candidates it threw away', () => {
    const s = CompanaiStore.memory()
    const now = Date.now()
    const tree = s.searchTrees.put({ id: newId('tree'), question: 'best detector config for 120 m altitude', objective: { metric: 'map50_95', direction: 'max' }, state: 'open', project_id: 'drones', created_at: now, updated_at: now })
    const root = s.searchNodes.put({ id: newId('node'), tree_id: tree.id, depth: 0, move: 'baseline yolov8s @ 640', config: { resolution: 640 }, state: 'scored', score: 0.512, cost: { tokens: 0, wall_ms: 0, gpu_ms: 2_400_000, evaluations: 1, cost_usd: 0 }, signals: [], trace_ids: [], project_id: 'drones', created_at: now })
    const kept = s.searchNodes.put({ id: newId('node'), tree_id: tree.id, parent_id: root.id, depth: 1, move: 'resolution 640 -> 1280', config: { resolution: 1280 }, state: 'scored', score: 0.587, cost: { tokens: 0, wall_ms: 0, gpu_ms: 9_100_000, evaluations: 1, cost_usd: 0 }, signals: [{ at: now, kind: 'progress', at_step: 'epoch 5', value: 0.41, text: '' }], trace_ids: [], project_id: 'drones', created_at: now + 1 })
    // The loser is the row the whole table exists for: a replay that cannot see it cannot ask whether the
    // resolution change was worth nine GPU-hours, which is the only question worth asking about this stage.
    const dropped = s.searchNodes.put({ id: newId('node'), tree_id: tree.id, parent_id: root.id, depth: 1, move: 'swap assigner to simota', config: { assigner: 'simota' }, state: 'abandoned', abandoned_reason: 'below sibling median at epoch 5', cost: { tokens: 0, wall_ms: 0, gpu_ms: 1_500_000, evaluations: 1, cost_usd: 0 }, signals: [{ at: now, kind: 'progress', at_step: 'epoch 5', value: 0.22, text: '' }], trace_ids: [], project_id: 'drones', created_at: now + 2 })

    const nodes = s.searchNodes.list({ tree_id: tree.id })
    expect(nodes.length).toBe(3)
    expect(childrenOf(nodes, root.id).map(n => n.id)).toEqual([kept.id, dropped.id])
    expect(s.searchNodes.list({ parent_id: root.id, state: 'abandoned' }).map(n => n.id)).toEqual([dropped.id])
    expect(bestScore(nodes, tree.objective)).toBe(0.587)
    expect(treeCost(nodes).gpu_ms).toBe(13_000_000)
    expect(replayDefects(nodes)).toEqual([])
    // A root has no parent, and the null index column is what lets a caller ask for the roots at all.
    expect(s.searchNodes.list({ tree_id: tree.id, parent_id: null }).map(n => n.id)).toEqual([root.id])
    s.close()
  })
})
