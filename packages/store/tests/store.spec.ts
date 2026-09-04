import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CompanaiStore } from '../src/index.ts'
import { JsonRepo } from '../src/repo.ts'
import { lexicalEmbedding, parseProcessYaml, newId, MeetingTurn } from '@companai/domain'

const root = resolve(import.meta.dirname, '../../..')

describe('CompanaiStore', () => {
  it('stores versioned processes, runs, proposals and chained decisions', () => {
    const s = CompanaiStore.memory()
    const proc = parseProcessYaml(readFileSync(resolve(root, 'processes/examples/research-to-product.yaml'), 'utf8'))
    s.processes.put(proc, 'processes/examples/research-to-product.yaml')
    expect(s.processes.list().map(p => p.id)).toEqual(['research-to-product'])
    s.processes.put({ ...proc, version: '1.1.0' })
    expect(s.processes.require('research-to-product').version).toBe('1.1.0')
    expect(s.processes.get('research-to-product', '1.0.0')?.version).toBe('1.0.0')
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

  it('ledger sums per run', () => {
    const s = CompanaiStore.memory()
    s.ledger.add({ kind: 'actual', run_id: 'r1', provider: 'p', model: 'm', input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.01 })
    s.ledger.add({ kind: 'actual', run_id: 'r1', provider: 'p', model: 'm', input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.02 })
    s.ledger.add({ kind: 'actual', run_id: 'r2', provider: 'p', model: 'm', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 5 })
    expect(s.ledger.sum({ run_id: 'r1' }).cost_usd).toBeCloseTo(0.03)
    expect(s.ledger.total()).toBeCloseTo(5.03)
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
