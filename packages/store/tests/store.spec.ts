import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CompanaiStore } from '../src/index.ts'
import { lexicalEmbedding, parseProcessYaml, newId } from '@companai/domain'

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
})
