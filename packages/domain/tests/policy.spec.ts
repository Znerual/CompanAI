import { describe, expect, it } from 'vitest'
import { ExplorationPolicy, SearchNode, compareReplays, policyContexts, replay, type SearchObjective } from '../src/index.ts'

const MAP: SearchObjective = { metric: 'map50_95', direction: 'max' }
const LATENCY: SearchObjective = { metric: 'wall_ms', direction: 'min' }

let clock = 1_000
function node(over: Partial<SearchNode> & { id: string }): SearchNode {
  clock += 1
  return SearchNode.parse({
    tree_id: 't', move: over.id, state: 'scored',
    cost: { tokens: 0, wall_ms: 0, gpu_ms: 1_000_000, evaluations: 1, cost_usd: 0 },
    created_at: clock, ...over,
  })
}

function policy(over: Partial<ExplorationPolicy> = {}): ExplorationPolicy {
  return ExplorationPolicy.parse({
    id: 'pol_1', policy_id: 'search', version: '1.0.0', title: 'run everything',
    fan_out: 10, max_depth: 5, repair_limit: 2, abandon: { rule: 'never' },
    created_by: 'system', created_at: 1, ...over,
  })
}

/**
 * Four siblings, two of which were already behind at epoch 5 and went on to lose anyway. The tree priced the
 * early point on three of them, so a policy that stops there can be charged exactly what it would have spent.
 */
function tree(): SearchNode[] {
  const at5 = (value: number, gpu: number) => [{ at: 1, kind: 'progress' as const, at_step: 'epoch 5', value, text: '', cost_so_far: { gpu_ms: gpu, evaluations: 0 } }]
  return [
    node({ id: 'root', score: 0.50, signals: at5(0.30, 100_000), cost: { tokens: 0, wall_ms: 0, gpu_ms: 1_000_000, evaluations: 1, cost_usd: 0 } }),
    node({ id: 'a', parent_id: 'root', score: 0.61, signals: at5(0.41, 200_000), cost: { tokens: 0, wall_ms: 0, gpu_ms: 4_000_000, evaluations: 1, cost_usd: 0 } }),
    node({ id: 'b', parent_id: 'root', score: 0.58, signals: at5(0.38, 200_000), cost: { tokens: 0, wall_ms: 0, gpu_ms: 4_000_000, evaluations: 1, cost_usd: 0 } }),
    node({ id: 'c', parent_id: 'root', score: 0.22, signals: at5(0.11, 200_000), cost: { tokens: 0, wall_ms: 0, gpu_ms: 4_000_000, evaluations: 1, cost_usd: 0 } }),
    node({ id: 'd', parent_id: 'root', score: 0.19, signals: at5(0.09, 200_000), cost: { tokens: 0, wall_ms: 0, gpu_ms: 4_000_000, evaluations: 1, cost_usd: 0 } }),
  ]
}

describe('replay', () => {
  it('charges the incumbent for everything it ran', () => {
    const r = replay(tree(), MAP, policy())
    expect(r.best).toBe(0.61)
    expect(r.expanded).toBe(5)
    expect(r.abandoned).toBe(0)
    expect(r.skipped).toBe(0)
    expect(r.cost.gpu_ms).toBe(17_000_000)
    expect(r.cost.evaluations).toBe(5)
    expect(r.caveats).toEqual([])
  })

  it('credits an early stop with exactly what the tree priced, and no more', () => {
    const r = replay(tree(), MAP, policy({ abandon: { rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0 } }))
    // c and d were below the median of their siblings at epoch 5 and are charged 200_000 each instead of 4_000_000.
    expect(r.abandoned).toBe(2)
    expect(r.expanded).toBe(3)
    expect(r.best).toBe(0.61)
    expect(r.cost.gpu_ms).toBe(1_000_000 + 4_000_000 + 4_000_000 + 200_000 + 200_000)
    expect(r.caveats).toEqual([])
  })

  it('reads "below" in the objective\'s own direction', () => {
    // Same numbers, minimised: the small values at epoch 5 are now the good ones, so a and b are the losers.
    const r = replay(tree(), LATENCY, policy({ abandon: { rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0 } }))
    expect(r.best).toBe(0.19)
    expect(r.abandoned).toBe(2)
    expect(r.cost.gpu_ms).toBe(1_000_000 + 200_000 + 200_000 + 4_000_000 + 4_000_000)
  })

  it('charges an unpriced early stop in full and says the number is conservative', () => {
    const nodes = tree().map(n => n.id === 'c' ? { ...n, signals: n.signals.map(s => ({ ...s, cost_so_far: undefined })) } : n)
    const r = replay(nodes, MAP, policy({ abandon: { rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0 } }))
    expect(r.abandoned).toBe(2)
    // c cost what it cost, because nothing on the record says what it had spent by epoch 5.
    expect(r.cost.gpu_ms).toBe(1_000_000 + 4_000_000 + 4_000_000 + 4_000_000 + 200_000)
    expect(r.caveats).toEqual([{ kind: 'unpriced_stop', node_id: 'c', at_step: 'epoch 5' }])
  })

  it('keeps a candidate the margin protects', () => {
    const r = replay(tree(), MAP, policy({ abandon: { rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0.5 } }))
    expect(r.abandoned).toBe(0)
    expect(r.expanded).toBe(5)
  })

  it('expands only as wide as fan_out, in the order the search proposed', () => {
    const r = replay(tree(), MAP, policy({ fan_out: 2 }))
    expect(r.path).toEqual(['root', 'a', 'b'])
    expect(r.skipped).toBe(2)
    expect(r.best).toBe(0.61)
    expect(r.cost.evaluations).toBe(3)
  })

  it('stops at max_depth', () => {
    const r = replay(tree(), MAP, policy({ max_depth: 0 }))
    expect(r.path).toEqual(['root'])
    expect(r.best).toBe(0.50)
    expect(r.skipped).toBe(4)
  })

  it('stops when the budget is gone and says which one ran out', () => {
    const r = replay(tree(), MAP, policy({ budget: { evaluations: 3 } }))
    expect(r.cost.evaluations).toBe(3)
    expect(r.caveats).toEqual([{ kind: 'budget_exhausted', on: 'evaluations' }])
    expect(r.skipped).toBe(2)
  })

  it('follows repairs up to the policy\'s limit, and never counts one against fan_out', () => {
    const nodes = [
      node({ id: 'root', state: 'failed', score: undefined, signals: [{ at: 1, kind: 'error', text: 'CUDA out of memory' }] }),
      node({ id: 'r1', parent_id: 'root', origin: 'repair', state: 'failed', score: undefined, diagnosis: 'oom', signals: [{ at: 2, kind: 'error', text: 'CUDA out of memory' }] }),
      node({ id: 'r2', parent_id: 'r1', origin: 'repair', state: 'scored', score: 0.44, diagnosis: 'oom again' }),
    ]
    const two = replay(nodes, MAP, policy({ fan_out: 1, repair_limit: 2 }))
    expect(two.path).toEqual(['root', 'r1', 'r2'])
    expect(two.best).toBe(0.44)

    // The same tree under a policy that repairs once never reaches the score the second repair found.
    const one = replay(nodes, MAP, policy({ fan_out: 1, repair_limit: 1 }))
    expect(one.path).toEqual(['root', 'r1'])
    expect(one.best).toBeUndefined()
    expect(one.cost.evaluations).toBe(2)
  })

  it('leaves a candidate alone when nothing was measured at the step the rule judges on', () => {
    const nodes = tree().map(n => n.id === 'c' ? { ...n, signals: [] } : n)
    const r = replay(nodes, MAP, policy({ abandon: { rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0 } }))
    expect(r.caveats).toContainEqual({ kind: 'no_signal_at_step', node_id: 'c', at_step: 'epoch 5' })
    expect(r.abandoned).toBe(1)
  })
})

describe('compareReplays', () => {
  const base = { cost: { tokens: 0, wall_ms: 0, gpu_ms: 10, evaluations: 10, cost_usd: 0 }, expanded: 0, abandoned: 0, skipped: 0, path: [], caveats: [] }

  it('calls the same score for less money an improvement', () => {
    const v = compareReplays({ ...base, best: 0.6 }, { ...base, best: 0.6, cost: { ...base.cost, evaluations: 6, gpu_ms: 6 } }, MAP)
    expect(v.verdict).toBe('better')
    expect(v.reason).toContain('6 evaluations against 10')
  })

  it('will not call a cheaper worse answer an improvement', () => {
    expect(compareReplays({ ...base, best: 0.6 }, { ...base, best: 0.4, cost: { ...base.cost, evaluations: 2, gpu_ms: 2 } }, MAP).verdict).toBe('traded')
  })

  it('refuses a policy that finished nothing, however little it spent', () => {
    const v = compareReplays({ ...base, best: 0.6 }, { ...base, cost: { ...base.cost, evaluations: 0, gpu_ms: 0 } }, MAP)
    expect(v.verdict).toBe('worse')
    expect(v.reason).toBe('reached no score at all')
  })

  it('reads a better score in the objective\'s direction', () => {
    expect(compareReplays({ ...base, best: 0.6 }, { ...base, best: 0.4 }, LATENCY).verdict).toBe('better')
    expect(compareReplays({ ...base, best: 0.6 }, { ...base, best: 0.4 }, MAP).verdict).toBe('worse')
  })

  it('calls a better score that cost more a trade, not a win', () => {
    expect(compareReplays({ ...base, best: 0.6 }, { ...base, best: 0.7, cost: { ...base.cost, evaluations: 20, gpu_ms: 20 } }, MAP).verdict).toBe('traded')
  })

  it('calls fewer evaluations for more GPU time a trade, not a regression', () => {
    const v = compareReplays(
      { ...base, best: 0.6 },
      { ...base, best: 0.6, cost: { ...base.cost, evaluations: 4, gpu_ms: 40 } },
      MAP,
    )
    expect(v.verdict).toBe('traded')
    expect(v.reason).toContain('cheaper in one cost and dearer in another')
  })

  it('says so when nothing moved', () => {
    expect(compareReplays({ ...base, best: 0.6 }, { ...base, best: 0.6 }, MAP)).toEqual({ verdict: 'equal', reason: 'same score, same cost' })
  })
})

describe('policyContexts', () => {
  it('numbers a candidate among its explore siblings, the way fan_out slices them', () => {
    const nodes = [
      node({ id: 'root', score: 0.5 }),
      node({ id: 'a', parent_id: 'root', state: 'failed' }),
      node({ id: 'r1', parent_id: 'root', origin: 'repair', state: 'scored', score: 0.3, diagnosis: 'oom' }),
      node({ id: 'b', parent_id: 'root', score: 0.6 }),
    ]
    const ctx = policyContexts(nodes, MAP, 'epoch 5')
    // `b` is the second thing a policy may expand, although three children sit under the root.
    expect(ctx.get('b')!.candidate.index).toBe(1)
    expect(ctx.get('a')!.candidate.index).toBe(0)
    expect(ctx.get('r1')).toBeUndefined()
  })
})
