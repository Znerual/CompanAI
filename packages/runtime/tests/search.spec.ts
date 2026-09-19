import { describe, expect, it } from 'vitest'
import { newId, type ProcessRun } from '@companai/domain'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'

function core(): Companai {
  return makeServices(async () => ({ text: 'ok' })).services.core
}

function run(c: Companai, projectId = 'drones'): ProcessRun {
  const now = Date.now()
  return c.store.runs.put({ id: newId('run'), process_id: 'experiment-series', process_version: '1.1.0', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: projectId, created_at: now, updated_at: now })
}

describe('SearchEngine', () => {
  it('records a sibling set at one depth below its parent', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'detector config at 120 m', metric: 'map50_95', direction: 'max', project_id: 'drones', run_id: r.id })
    const [root] = c.search.propose(tree.id, undefined, [{ move: 'baseline yolov8s @ 640', config: { resolution: 640 } }], { run: r, actor: 'engineering' })
    const kids = c.search.propose(tree.id, root!.id, [
      { move: 'resolution 640 -> 1280' },
      { move: 'swap assigner to simota' },
    ], { run: r, actor: 'engineering' })

    expect(root!.depth).toBe(0)
    expect(kids.map(n => n.depth)).toEqual([1, 1])
    expect(kids.every(n => n.parent_id === root!.id)).toBe(true)
    expect(kids.every(n => n.state === 'proposed' && n.project_id === 'drones' && n.run_id === r.id)).toBe(true)
    // Proposed in one call, so the order is the order given rather than whatever one millisecond of clock decides.
    expect(c.search.nodes(tree.id).filter(n => n.parent_id === root!.id).map(n => n.move)).toEqual(['resolution 640 -> 1280', 'swap assigner to simota'])
  })

  it('keeps the cost of a branch it gave up, and refuses to score it', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'map50_95', direction: 'max', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'baseline' }], { run: r, actor: 'engineering' })
    c.search.start(node!.id)
    c.search.signal(node!.id, { kind: 'progress', at_step: 'epoch 5', value: 0.22, text: '' })

    expect(() => c.search.settle(node!.id, 'abandoned', { score: 0.22, actor: 'engineering' })).toThrow(/no score/)
    const settled = c.search.settle(node!.id, 'abandoned', { reason: 'below sibling median at epoch 5', cost: { gpu_ms: 1_500_000, evaluations: 1 }, actor: 'engineering' })
    expect(settled.state).toBe('abandoned')
    expect(settled.score).toBeUndefined()
    expect(settled.abandoned_reason).toBe('below sibling median at epoch 5')
    expect(settled.cost.gpu_ms).toBe(1_500_000)
    expect(settled.signals).toHaveLength(1)
    expect(settled.settled_at).toBeGreaterThan(0)
  })

  it('refuses a scored candidate with no number', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'wall_ms', direction: 'min', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'baseline' }], { run: r, actor: 'engineering' })
    expect(() => c.search.settle(node!.id, 'scored', { actor: 'engineering' })).toThrow(/needs a score/)
  })

  it('will not add to a closed search, and will not cross a candidate into another one', () => {
    const c = core()
    const r = run(c)
    const a = c.search.open({ question: 'a', metric: 'm', direction: 'max', run_id: r.id })
    const b = c.search.open({ question: 'b', metric: 'm', direction: 'max', run_id: r.id })
    const [inA] = c.search.propose(a.id, undefined, [{ move: 'one' }], { run: r, actor: 'engineering' })
    expect(() => c.search.propose(b.id, inA!.id, [{ move: 'two' }], { run: r, actor: 'engineering' })).toThrow(/belongs to search/)
    c.search.close(a.id, 'solved')
    expect(() => c.search.propose(a.id, undefined, [{ move: 'three' }], { run: r, actor: 'engineering' })).toThrow(/closed/)
  })

  it('summarises a tree by its best score, its whole cost and what is missing from it', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'map50_95', direction: 'max', run_id: r.id })
    const [root] = c.search.propose(tree.id, undefined, [{ move: 'baseline' }], { run: r, actor: 'engineering' })
    c.search.settle(root!.id, 'scored', { score: 0.512, cost: { gpu_ms: 2_400_000, evaluations: 1 }, actor: 'engineering' })
    const [kept, dropped] = c.search.propose(tree.id, root!.id, [{ move: 'resolution up' }, { move: 'assigner swap' }], { run: r, actor: 'engineering' })
    c.search.settle(kept!.id, 'scored', { score: 0.587, cost: { gpu_ms: 9_100_000, evaluations: 1 }, actor: 'engineering' })
    c.search.settle(dropped!.id, 'abandoned', { reason: 'flat by epoch 5', cost: { gpu_ms: 1_500_000, evaluations: 1 }, actor: 'engineering' })

    const s = c.search.summary(tree.id)
    expect(s.best).toBe(0.587)
    expect(s.nodes).toBe(3)
    expect(s.unsettled).toBe(0)
    expect(s.cost.gpu_ms).toBe(13_000_000)
    expect(s.cost.evaluations).toBe(3)
    expect(s.defects).toEqual([])
  })

  it('tells a search that recorded no losers that it did', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'm', direction: 'max', run_id: r.id })
    const [root] = c.search.propose(tree.id, undefined, [{ move: 'baseline' }], { run: r, actor: 'engineering' })
    c.search.settle(root!.id, 'scored', { score: 1, actor: 'engineering' })
    const [only] = c.search.propose(tree.id, root!.id, [{ move: 'the one thing we tried' }], { run: r, actor: 'engineering' })
    c.search.settle(only!.id, 'scored', { score: 2, actor: 'engineering' })
    expect(c.search.summary(tree.id).defects).toEqual([{ kind: 'only_child', node_id: root!.id }])
  })

  describe('step tools', () => {
    it('opens a search, records a sibling set and settles it', async () => {
      const c = core()
      const r = run(c)
      const tools = c.search.tools(r, 'engineering')
      const call = async (name: string, args: Record<string, unknown>) => {
        const tool = tools.find(t => t.name === name)!
        return await (tool.execute as (a: never) => Promise<string>)(args as never)
      }

      const opened = await call('companai_open_search', { question: 'detector config', metric: 'map50_95', direction: 'max' })
      const treeId = opened.split(' ')[1]!
      expect(c.store.searchTrees.get(treeId)?.project_id).toBe('drones')

      const proposed = await call('companai_propose_candidates', { search_id: treeId, candidates: [{ move: 'baseline @ 640' }, { move: 'baseline @ 1280' }] })
      const ids = proposed.split('\n').map(l => l.split('  ')[0]!)
      expect(ids).toHaveLength(2)

      await call('companai_record_signal', { candidate_id: ids[0]!, kind: 'progress', at_step: 'epoch 5', value: 0.31 })
      // A signal on a candidate nobody started means the run began; the tool notices rather than asking for a call.
      expect(c.store.searchNodes.get(ids[0]!)?.state).toBe('running')

      expect(await call('companai_settle_candidate', { candidate_id: ids[0]!, outcome: 'scored', score: 0.512, gpu_ms: 2_400_000 })).toContain('scored at 0.512')
      expect(await call('companai_settle_candidate', { candidate_id: ids[1]!, outcome: 'abandoned', reason: 'flat by epoch 5', gpu_ms: 400_000 })).toContain('abandoned')

      const read = await call('companai_read_search', { search_id: treeId })
      expect(read).toContain('best 0.512')
      expect(read).toContain('flat by epoch 5')
      expect(read).not.toContain('incomplete:')
    })

    it('refuses the arguments that would make a record unreadable', async () => {
      const c = core()
      const r = run(c)
      const tools = c.search.tools(r, 'engineering')
      const call = async (name: string, args: Record<string, unknown>) => await ((tools.find(t => t.name === name)!.execute) as (a: never) => Promise<string>)(args as never)

      expect(await call('companai_open_search', { question: 'q', metric: 'm', direction: 'sideways' })).toContain('direction must be min or max')
      const opened = await call('companai_open_search', { question: 'q', metric: 'm', direction: 'max' })
      const treeId = opened.split(' ')[1]!
      expect(await call('companai_propose_candidates', { search_id: treeId, candidates: [] })).toContain('at least one candidate')
      expect(await call('companai_propose_candidates', { search_id: treeId, candidates: [{ move: 'fine' }, { move: '  ' }] })).toContain('candidate 2 has no move')
      expect(await call('companai_record_signal', { candidate_id: 'node_nope', kind: 'sideways' })).toContain('progress, error or diagnostic')
      expect(await call('companai_record_signal', { candidate_id: 'node_nope', kind: 'progress' })).toContain('not found')
    })

    it('tells the searcher what is missing while the search is still open', async () => {
      const c = core()
      const r = run(c)
      const tools = c.search.tools(r, 'engineering')
      const call = async (name: string, args: Record<string, unknown>) => await ((tools.find(t => t.name === name)!.execute) as (a: never) => Promise<string>)(args as never)
      const treeId = (await call('companai_open_search', { question: 'q', metric: 'm', direction: 'max' })).split(' ')[1]!
      await call('companai_propose_candidates', { search_id: treeId, candidates: [{ move: 'the only thing we tried' }] })
      expect(await call('companai_read_search', { search_id: treeId })).toContain('incomplete: nothing settled yet')
    })
  })
})
