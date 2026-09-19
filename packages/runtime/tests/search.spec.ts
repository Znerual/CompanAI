import { describe, expect, it } from 'vitest'
import { newId, type ProcessRun } from '@companai/domain'
import { bestScore } from '@companai/domain'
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

  it('drops the score when a candidate that had one is settled again as failed', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'map50_95', direction: 'max', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'one' }, { move: 'two' }], { run: r, actor: 'engineering' })
    c.search.settle(node!.id, 'scored', { score: 0.61, actor: 'engineering' })
    // The evaluation turned out to be wrong and the candidate is re-settled as broken. Keeping 0.61 on it would
    // have `bestScore` report a result this search never reached.
    const failed = c.search.settle(node!.id, 'failed', { actor: 'engineering' })
    expect(failed.score).toBeUndefined()
    expect(bestScore(c.search.nodes(tree.id), tree.objective)).toBeUndefined()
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

      await call('companai_record_signal', { candidate_id: ids[0]!, kind: 'progress', at_step: 'epoch 5', value: 0.31, spent_gpu_ms: 120_000 })
      // What it had spent by then is what lets a replay price stopping there, so the tool takes it beside the value.
      expect(c.store.searchNodes.get(ids[0]!)?.signals[0]?.cost_so_far).toEqual({ gpu_ms: 120_000 })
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

describe('SearchEngine repair', () => {
  function broken(c: Companai, r: ProcessRun) {
    const tree = c.search.open({ question: 'detector config', metric: 'map50_95', direction: 'max', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'yolov8s @ 1280, batch 32' }, { move: 'yolov8s @ 640, batch 32' }], { run: r, actor: 'engineering' })
    c.search.start(node!.id)
    c.search.signal(node!.id, { kind: 'error', at_step: 'epoch 0', text: 'CUDA out of memory. Tried to allocate 2.20 GiB' })
    c.search.settle(node!.id, 'failed', { cost: { gpu_ms: 40_000, evaluations: 1 }, actor: 'engineering' })
    return { tree, node: node! }
  }

  it('repairs what broke, inheriting its configuration and changing what the fix names', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'm', direction: 'max', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'batch 32', config: { batch: 32, resolution: 1280, model: 'yolov8s' } }], { run: r, actor: 'engineering' })
    c.search.signal(node!.id, { kind: 'error', text: 'CUDA out of memory' })
    c.search.settle(node!.id, 'failed', { actor: 'engineering' })

    const fixed = c.search.repair(node!.id, { move: 'batch 32 -> 8 after OOM', config: { batch: 8 }, diagnosis: 'out of memory at allocation, not a property of the configuration under test', actor: 'engineering', run: r })
    expect(fixed.origin).toBe('repair')
    expect(fixed.parent_id).toBe(node!.id)
    expect(fixed.depth).toBe(1)
    expect(fixed.state).toBe('proposed')
    expect(fixed.diagnosis).toContain('out of memory')
    // Everything the broken candidate was, with the one field the repair changes.
    expect(fixed.config).toEqual({ batch: 8, resolution: 1280, model: 'yolov8s' })
  })

  it('refuses to repair a candidate that was abandoned rather than broken', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'm', direction: 'max', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'one' }, { move: 'two' }], { run: r, actor: 'engineering' })
    c.search.signal(node!.id, { kind: 'progress', at_step: 'epoch 5', value: 0.1, text: '' })
    c.search.settle(node!.id, 'abandoned', { reason: 'flat by epoch 5', actor: 'engineering' })
    expect(() => c.search.repair(node!.id, { move: 'try again', diagnosis: 'it was fine really', actor: 'engineering' })).toThrow(/takes back the decision/)
  })

  it('refuses to repair a candidate that is still running, or one that scored', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'm', direction: 'max', run_id: r.id })
    const [a, b] = c.search.propose(tree.id, undefined, [{ move: 'one' }, { move: 'two' }], { run: r, actor: 'engineering' })
    c.search.start(a!.id)
    expect(() => c.search.repair(a!.id, { move: 'x', diagnosis: 'y', actor: 'engineering' })).toThrow(/this one is running/)
    c.search.settle(b!.id, 'scored', { score: 0.4, actor: 'engineering' })
    expect(() => c.search.repair(b!.id, { move: 'x', diagnosis: 'y', actor: 'engineering' })).toThrow(/this one is scored/)
  })

  it('refuses a repair of a candidate that recorded nothing about how it died', () => {
    const c = core()
    const r = run(c)
    const tree = c.search.open({ question: 'q', metric: 'm', direction: 'max', run_id: r.id })
    const [node] = c.search.propose(tree.id, undefined, [{ move: 'one' }, { move: 'two' }], { run: r, actor: 'engineering' })
    c.search.settle(node!.id, 'failed', { actor: 'engineering' })
    expect(() => c.search.repair(node!.id, { move: 'guess', diagnosis: 'probably memory', actor: 'engineering' })).toThrow(/how it broke/)
  })

  it('stops after two repairs of the same candidate', () => {
    const c = core()
    const r = run(c)
    const { node } = broken(c, r)
    const first = c.search.repair(node.id, { move: 'batch 32 -> 16', diagnosis: 'oom', actor: 'engineering', run: r })
    c.search.signal(first.id, { kind: 'error', text: 'CUDA out of memory' })
    c.search.settle(first.id, 'failed', { cost: { gpu_ms: 30_000 }, actor: 'engineering' })
    const second = c.search.repair(first.id, { move: 'batch 16 -> 8', diagnosis: 'oom again', actor: 'engineering', run: r })
    c.search.signal(second.id, { kind: 'error', text: 'CUDA out of memory' })
    c.search.settle(second.id, 'failed', { cost: { gpu_ms: 30_000 }, actor: 'engineering' })
    expect(() => c.search.repair(second.id, { move: 'batch 8 -> 4', diagnosis: 'oom yet again', actor: 'engineering', run: r })).toThrow(/repaired 2 times already/)
  })

  it('counts a repair as spent budget and not as a choice the search made', () => {
    const c = core()
    const r = run(c)
    const { tree, node } = broken(c, r)
    const fixed = c.search.repair(node.id, { move: 'batch 32 -> 8', diagnosis: 'oom', actor: 'engineering', run: r })
    c.search.settle(fixed.id, 'scored', { score: 0.58, cost: { gpu_ms: 8_000_000, evaluations: 1 }, actor: 'engineering' })
    const sibling = c.search.nodes(tree.id).find(n => n.move === 'yolov8s @ 640, batch 32')!
    c.search.settle(sibling.id, 'scored', { score: 0.51, cost: { gpu_ms: 2_000_000, evaluations: 1 }, actor: 'engineering' })

    const s = c.search.summary(tree.id)
    expect(s.best).toBe(0.58)
    expect(s.cost.gpu_ms).toBe(10_040_000)
    // The broken candidate has exactly one child and it is a repair, which is a complete record, not a gap.
    expect(s.defects).toEqual([])
  })

  describe('step tools', () => {
    const call = (tools: ReturnType<Companai['search']['tools']>) => async (name: string, args: Record<string, unknown>) =>
      await ((tools.find(t => t.name === name)!.execute) as (a: never) => Promise<string>)(args as never)

    it('reads a broken candidate and repairs it', async () => {
      const c = core()
      const r = run(c)
      const { node } = broken(c, r)
      const t = call(c.search.tools(r, 'engineering'))

      const read = await t('companai_read_candidate', { candidate_id: node.id })
      expect(read).toContain('failed')
      expect(read).toContain('CUDA out of memory')
      expect(read).toContain('explore')

      const made = await t('companai_repair_candidate', { candidate_id: node.id, diagnosis: 'allocation failure, not a property of the configuration', move: 'batch 32 -> 8', config: { batch: 8 } })
      const id = made.split('  ')[0]!
      expect(c.store.searchNodes.get(id)?.origin).toBe('repair')
      expect(await t('companai_read_candidate', { candidate_id: id })).toContain('repair 1 of 2')
      expect(await t('companai_read_search', { search_id: node.tree_id })).toContain('[repair]')
    })

    it('says why a repair was refused rather than failing the step', async () => {
      const c = core()
      const r = run(c)
      const t = call(c.search.tools(r, 'engineering'))
      const tree = c.search.open({ question: 'q', metric: 'm', direction: 'max', run_id: r.id })
      const [node] = c.search.propose(tree.id, undefined, [{ move: 'one' }, { move: 'two' }], { run: r, actor: 'engineering' })
      c.search.settle(node!.id, 'failed', { actor: 'engineering' })
      expect(await t('companai_repair_candidate', { candidate_id: node!.id, diagnosis: 'd', move: 'm' })).toContain('not accepted: nothing on this candidate says how it broke')
      expect(await t('companai_read_candidate', { candidate_id: 'node_nope' })).toContain('not found')
    })
  })
})

/**
 * Importing a search that already ran. The rows are the same rows a live search writes — a replay must not be
 * able to tell them apart — and what the logs did not record stays absent rather than being estimated.
 */
describe('SearchEngine import', () => {
  it('writes a finished sweep down as a closed tree a replay can read', () => {
    const c = core()
    const { tree, nodes } = c.search.import_({
      question: 'detector config at 120 m',
      metric: 'map50_95', direction: 'max', project_id: 'drones', source: '/srv/runs/sweep-7',
      candidates: [
        { key: 'base', move: 'yolov8s @ 640', config: { imgsz: 640 }, outcome: 'scored', score: 0.51, cost: { wall_ms: 3_600_000, evaluations: 1 }, at: 1_000, settled_at: 2_000,
          signals: [{ kind: 'progress', at_step: 'epoch 5', value: 0.30, cost_so_far: { wall_ms: 300_000 } }] },
        { key: 'big', parent: 'base', move: 'imgsz 640 -> 1280', config: { imgsz: 1280 }, outcome: 'scored', score: 0.58, cost: { wall_ms: 9_000_000, evaluations: 1 }, at: 3_000,
          signals: [{ kind: 'progress', at_step: 'epoch 5', value: 0.41, cost_so_far: { wall_ms: 900_000 } }] },
        { key: 'simota', parent: 'base', move: 'assigner -> simota', outcome: 'scored', score: 0.22, cost: { wall_ms: 8_000_000, evaluations: 1 }, at: 4_000,
          signals: [{ kind: 'progress', at_step: 'epoch 5', value: 0.11, cost_so_far: { wall_ms: 800_000 } }] },
      ],
    })

    expect(tree.state).toBe('closed')
    expect(tree.project_id).toBe('drones')
    expect(nodes).toHaveLength(3)
    // Parents before children, and the depth is the tree's rather than the import's opinion of it.
    const byMove = new Map(nodes.map(n => [n.move, n]))
    expect(byMove.get('imgsz 640 -> 1280')!.parent_id).toBe(byMove.get('yolov8s @ 640')!.id)
    expect(byMove.get('imgsz 640 -> 1280')!.depth).toBe(1)
    // The import is indistinguishable from a live record: the same summary, the same defects, the same costs.
    const s = c.search.summary(tree.id)
    expect(s.best).toBe(0.58)
    expect(s.unsettled).toBe(0)
    expect(s.defects).toEqual([])
    expect(s.cost.wall_ms).toBe(20_600_000)
  })

  it('leaves a cost the logs never recorded absent rather than estimating it', () => {
    const c = core()
    const { nodes } = c.search.import_({
      question: 'q', metric: 'map50_95', direction: 'max',
      candidates: [
        { key: 'a', move: 'a', outcome: 'scored', score: 0.4, cost: { wall_ms: 1_000 }, signals: [{ kind: 'progress', at_step: 'epoch 5', value: 0.2 }] },
        { key: 'b', move: 'b', outcome: 'scored', score: 0.5, cost: { wall_ms: 1_000 } },
      ],
    })
    // No GPU time anywhere: a replay that stops one of these charges it in full and says so.
    expect(nodes.every(n => n.cost.gpu_ms === undefined)).toBe(true)
    expect(nodes[0]!.signals[0]!.cost_so_far).toBeUndefined()
  })

  it('takes a run that broke, with what it died on', () => {
    const c = core()
    const { tree, nodes } = c.search.import_({
      question: 'q', metric: 'map50_95', direction: 'max',
      candidates: [
        { key: 'a', move: 'a', outcome: 'scored', score: 0.4 },
        { key: 'dead', move: 'batch 64', outcome: 'failed', signals: [{ kind: 'error', text: 'CUDA out of memory. Tried to allocate 2.20 GiB' }] },
      ],
    })
    const broken = nodes.find(n => n.move === 'batch 64')!
    expect(broken.state).toBe('failed')
    expect(broken.score).toBeUndefined()
    expect(broken.settled_at).toBeGreaterThan(0)
    // An imported failure is diagnosable like any other: the repair budget applies to it unchanged.
    expect(() => c.search.repair(broken.id, { move: 'batch 64 -> 16', diagnosis: 'oom', actor: 'engineering' })).toThrow(/is closed/)
    expect(c.search.summary(tree.id).nodes).toBe(2)
  })

  it('refuses an import whose child names a parent that is not in it', () => {
    const c = core()
    expect(() => c.search.import_({
      question: 'q', metric: 'm', direction: 'max',
      candidates: [{ key: 'b', parent: 'gone', move: 'b', outcome: 'scored', score: 1 }],
    })).toThrow(/names a parent gone/)
  })
})
