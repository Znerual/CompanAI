import { describe, expect, it } from 'vitest'
import { REPAIR_LIMIT, SearchNode, bestScore, better, childrenOf, isSettled, newId, repairAllowed, repairDepth, replayDefects, treeCost, type SearchObjective } from '../src/index.ts'

const MAP: SearchObjective = { metric: 'map50_95', direction: 'max' }
const LATENCY: SearchObjective = { metric: 'wall_ms', direction: 'min' }

let clock = 1_000

function node(over: Partial<SearchNode> & { id: string }): SearchNode {
  clock += 1
  return SearchNode.parse({
    tree_id: 'tree_x',
    move: 'change something',
    state: 'scored',
    cost: { tokens: 10, wall_ms: 100, evaluations: 1, cost_usd: 0 },
    created_at: clock,
    ...over,
  })
}

describe('search tree', () => {
  it('reads an objective in the direction it was written', () => {
    expect(better(0.7, 0.6, MAP.direction)).toBe(true)
    expect(better(0.7, 0.6, LATENCY.direction)).toBe(false)
    // A tie is not a preference: a replay that treats it as one prefers whichever policy it happened to ask first.
    expect(better(0.7, 0.7, MAP.direction)).toBe(false)
  })

  it('finds the best score, ignoring nodes that never reached one', () => {
    const nodes = [
      node({ id: 'a', score: 0.61 }),
      node({ id: 'b', score: 0.74 }),
      node({ id: 'c', state: 'failed' }),
      node({ id: 'd', state: 'running' }),
    ]
    expect(bestScore(nodes, MAP)).toBe(0.74)
    expect(bestScore(nodes, LATENCY)).toBe(0.61)
    expect(bestScore([node({ id: 'e', state: 'proposed' })], MAP)).toBeUndefined()
  })

  it('counts an abandoned branch as spent, which is the whole point of recording it', () => {
    const nodes = [
      node({ id: 'a', score: 0.61, cost: { tokens: 100, wall_ms: 1_000, gpu_ms: 60_000, evaluations: 1, cost_usd: 0 } }),
      node({ id: 'b', state: 'abandoned', abandoned_reason: 'below sibling median at epoch 5', cost: { tokens: 40, wall_ms: 400, gpu_ms: 15_000, evaluations: 1, cost_usd: 0 } }),
    ]
    expect(treeCost(nodes)).toEqual({ tokens: 140, wall_ms: 1_400, gpu_ms: 75_000, evaluations: 2, cost_usd: 0 })
  })

  it('leaves gpu_ms absent when nothing in the tree held a GPU', () => {
    expect(treeCost([node({ id: 'a' })]).gpu_ms).toBeUndefined()
  })

  it('separates the branch that was given up from the one that broke', () => {
    expect(isSettled(node({ id: 'a', state: 'abandoned' }))).toBe(true)
    expect(isSettled(node({ id: 'b', state: 'failed' }))).toBe(true)
    expect(isSettled(node({ id: 'c', state: 'running' }))).toBe(false)
    expect(isSettled(node({ id: 'd', state: 'proposed' }))).toBe(false)
  })

  it('orders children by when they were proposed', () => {
    const first = node({ id: 'b', parent_id: 'a' })
    const second = node({ id: 'c', parent_id: 'a' })
    const root = node({ id: 'a' })
    expect(childrenOf([second, root, first], 'a').map(n => n.id)).toEqual(['b', 'c'])
    expect(childrenOf([second, root, first], undefined).map(n => n.id)).toEqual(['a'])
  })

  it('accepts a tree that recorded its losers', () => {
    const nodes = [
      node({ id: 'a', score: 0.5 }),
      node({ id: 'b', parent_id: 'a', score: 0.61 }),
      node({ id: 'c', parent_id: 'a', state: 'abandoned' }),
    ]
    expect(replayDefects(nodes)).toEqual([])
  })

  it('names the parent whose losing siblings were never written down', () => {
    const nodes = [
      node({ id: 'a', score: 0.5 }),
      node({ id: 'b', parent_id: 'a', score: 0.61 }),
      node({ id: 'c', parent_id: 'b', score: 0.66 }),
    ]
    expect(replayDefects(nodes)).toEqual([{ kind: 'only_child', node_id: 'a' }, { kind: 'only_child', node_id: 'b' }])
  })

  it('reports a tree with nothing settled and a tree with no scores', () => {
    expect(replayDefects([node({ id: 'a', state: 'running' })])).toEqual([{ kind: 'no_settled_nodes' }, { kind: 'no_scores' }])
    // Settled but unscored: every candidate broke or was given up, so there is nothing for a policy to be ranked by.
    expect(replayDefects([node({ id: 'a', state: 'failed' }), node({ id: 'b', state: 'abandoned' })])).toEqual([{ kind: 'no_scores' }])
  })

  it('reports a child whose parent is missing rather than silently rooting it', () => {
    const nodes = [node({ id: 'a', score: 0.5 }), node({ id: 'b', parent_id: 'gone', score: 0.6 })]
    expect(replayDefects(nodes)).toContainEqual({ kind: 'orphan', node_id: 'b', parent_id: 'gone' })
  })

  it('defaults a proposed node to no score, no signals and no cost', () => {
    const fresh = SearchNode.parse({ id: newId('node'), tree_id: 'tree_x', move: 'seed', state: 'proposed', cost: {}, created_at: 1 })
    expect(fresh.score).toBeUndefined()
    expect(fresh.signals).toEqual([])
    expect(fresh.trace_ids).toEqual([])
    expect(fresh.config).toEqual({})
    expect(fresh.cost).toEqual({ tokens: 0, wall_ms: 0, evaluations: 0, cost_usd: 0 })
    expect(fresh.depth).toBe(0)
  })

  it('counts the unbroken run of repairs ending at a candidate', () => {
    const nodes = [
      node({ id: 'a', state: 'failed' }),
      node({ id: 'r1', parent_id: 'a', origin: 'repair', state: 'failed', diagnosis: 'out of memory' }),
      node({ id: 'r2', parent_id: 'r1', origin: 'repair', state: 'scored', score: 0.5, diagnosis: 'still out of memory' }),
      // A fresh candidate below a repair: its own repair budget is untouched by what was spent above it.
      node({ id: 'b', parent_id: 'r2', score: 0.6 }),
    ]
    const at = (id: string) => nodes.find(n => n.id === id)!
    expect(repairDepth(nodes, at('a'))).toBe(0)
    expect(repairDepth(nodes, at('r1'))).toBe(1)
    expect(repairDepth(nodes, at('r2'))).toBe(2)
    expect(repairDepth(nodes, at('b'))).toBe(0)
  })

  it('stops repairing a candidate at the limit', () => {
    expect(REPAIR_LIMIT).toBe(2)
    const nodes = [
      node({ id: 'a', state: 'failed' }),
      node({ id: 'r1', parent_id: 'a', origin: 'repair', state: 'failed' }),
      node({ id: 'r2', parent_id: 'r1', origin: 'repair', state: 'failed' }),
    ]
    const at = (id: string) => nodes.find(n => n.id === id)!
    expect(repairAllowed(nodes, at('a'))).toBe(true)
    expect(repairAllowed(nodes, at('r1'))).toBe(true)
    expect(repairAllowed(nodes, at('r2'))).toBe(false)
    expect(repairAllowed(nodes, at('r1'), 1)).toBe(false)
  })

  it('does not ask a repair to have had siblings', () => {
    // A repair is what was done about a candidate that broke, not an option chosen over other options, so a lone
    // repair is the complete record of that moment.
    const nodes = [
      node({ id: 'a', score: 0.5 }),
      node({ id: 'b', parent_id: 'a', state: 'failed' }),
      node({ id: 'c', parent_id: 'a', score: 0.61 }),
      node({ id: 'r1', parent_id: 'b', origin: 'repair', score: 0.55, diagnosis: 'out of memory' }),
    ]
    expect(replayDefects(nodes)).toEqual([])
  })

  it('still reports an explore child that stood alone beside a repair', () => {
    const nodes = [
      node({ id: 'a', state: 'failed' }),
      node({ id: 'r1', parent_id: 'a', origin: 'repair', state: 'failed', diagnosis: 'oom' }),
      node({ id: 'b', parent_id: 'r1', score: 0.4 }),
    ]
    expect(replayDefects(nodes)).toEqual([{ kind: 'only_child', node_id: 'r1' }])
  })
})
