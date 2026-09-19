/**
 * Search tree — every candidate a search considered, including the ones it threw away.
 *
 * A `Trace` records one model request, and an `Attempt` records one stage's pass at its own work. Neither records
 * the shape of a search: which candidates were on the table at the same time, which of them was expanded, and what
 * the ones nobody expanded would have cost. That absence is why the company can tell you what it did and not
 * whether it should have done something else.
 *
 * What a tree is for is replay. Once the losers are on the record with their scores and their costs, a different
 * exploration policy can be walked over the same tree and scored without calling a model or an evaluator again —
 * the counterfactual is already paid for. A tree that keeps only its winner supports no such question: every
 * alternative policy would have to be run live, which is the expense the whole idea exists to avoid.
 *
 * So the rule this module exists to enforce is that a candidate is written down when it is proposed, not when it
 * succeeds. A node that was never expanded is a fact about the search. A node that was abandoned at a tenth of its
 * budget is the most valuable fact in here, because it is the one a policy change turns on.
 *
 * Nothing in a tree judges anything. A `Score` is whatever the search's own objective measured, an evaluator's
 * number rather than a jury's opinion, and a tree whose objective cannot be measured by machine does not belong
 * here — it belongs in a `Gate`.
 */
import { z } from 'zod'

/**
 * What a search is trying to move, and which way. Recorded on the tree rather than assumed by the reader, because
 * a replay that reads a latency tree as though lower were worse ranks every policy backwards and says nothing
 * about it.
 */
export const SearchObjective = z.object({
  /** The measured quantity, in the evaluator's own name for it: `map50_95`, `wall_ms`, `tokens`. */
  metric: z.string(),
  direction: z.enum(['min', 'max']),
  /**
   * The score a candidate must reach to be worth keeping at all, when the search has one. It is not a threshold
   * for abandoning — that is the policy's decision and it changes — but the level below which a result is not a
   * result, and it is written before the search runs for the same reason an experiment pre-registers one.
   */
  floor: z.number().optional(),
})
export type SearchObjective = z.infer<typeof SearchObjective>

/**
 * What one candidate consumed. Recorded on abandoned and failed nodes exactly as on scored ones: a policy that
 * kills a branch early is only better than one that does not if what it skipped can be priced, and a tree that
 * prices only its winners makes every policy look free.
 *
 * `gpu_ms` is separate from `wall_ms` because the two are rationed separately — a training run holds a GPU the
 * whole time it is slow, and a model call that thinks for four minutes holds nothing.
 */
export const SearchCost = z.object({
  tokens: z.number().default(0),
  wall_ms: z.number().default(0),
  gpu_ms: z.number().optional(),
  /** Calls to the evaluator, which for a search whose evaluator is a training run is the number that matters. */
  evaluations: z.number().default(0),
  /** Money, when any of this was bought rather than run on hardware the company already owns. */
  cost_usd: z.number().default(0),
})
export type SearchCost = z.infer<typeof SearchCost>

/**
 * A cost that is only partly known — what a candidate had spent at some point during its run.
 *
 * Deliberately not `SearchCost.partial()`: that schema fills its absent fields with zero, and a zero here would
 * say the candidate had used no tokens by epoch five rather than that nobody measured its tokens. A `Replay` has
 * to be able to tell those apart, because one is a saving it may credit and the other is a number it must not.
 */
export const PartialCost = z.object({
  tokens: z.number().optional(),
  wall_ms: z.number().optional(),
  gpu_ms: z.number().optional(),
  evaluations: z.number().optional(),
  cost_usd: z.number().optional(),
})
export type PartialCost = z.infer<typeof PartialCost>

/**
 * Evidence produced while a candidate was still running, as opposed to the score it ended with.
 *
 * A terminal score says a candidate lost. It does not say that it was going to lose by epoch five, that it died on
 * an out-of-memory error a smaller batch would have survived, or that it spent most of its time in a loader. Those
 * are the facts a later pass repairs a candidate from, and they are gone by the time the score exists, so they are
 * written as they arrive.
 */
export const SearchSignal = z.object({
  at: z.number(),
  /**
   * `progress` is the objective measured before the end — an epoch's validation number, a partial benchmark.
   * `error` is a failure the candidate did not recover from. `diagnostic` is everything else worth keeping: a
   * profiler line, a warning, a resource ceiling that was hit.
   */
  kind: z.enum(['progress', 'error', 'diagnostic']),
  /** How far along the candidate was — epoch, iteration, percent. Free-form because every evaluator counts differently. */
  at_step: z.string().optional(),
  /** The objective's value at this point, for a `progress` signal. */
  value: z.number().optional(),
  /** The signal in the evaluator's own words, never reworded. */
  text: z.string().default(''),
  /**
   * What the candidate had consumed by this point. Optional, and the one field that decides whether a `Replay`
   * can price an early stop: a policy that would have abandoned at epoch five saved the difference between this
   * and the node's final cost, and without it the saving cannot be told from a guess. A replay that has to do
   * without it says so rather than estimating.
   */
  cost_so_far: PartialCost.optional(),
})
export type SearchSignal = z.infer<typeof SearchSignal>

/**
 * Where a candidate got to.
 *
 * `abandoned` and `failed` are kept apart on purpose. Abandoned is a decision the search made — this branch was
 * not worth more budget — and it is the decision a replay second-guesses. Failed is the candidate breaking, which
 * says nothing about the policy that chose it and would slander the policy if the two were counted together.
 */
export const SearchNodeState = z.enum(['proposed', 'running', 'scored', 'abandoned', 'failed'])
export type SearchNodeState = z.infer<typeof SearchNodeState>

/**
 * Why a candidate exists. An `explore` node is one of the options a search was choosing between. A `repair` node is
 * the same candidate after a diagnosis — a smaller batch for the one that ran out of memory, a lower rate for the
 * one that diverged — and it is a child of what it repairs.
 *
 * The distinction is load-bearing rather than descriptive. A repair had no alternatives; it is what was done about
 * a candidate that broke, not a choice made among siblings. Counted as exploration it would make a replay believe
 * the search preferred the repair over options that never existed, and it would make a parent with one repair look
 * like a parent whose losing siblings went unrecorded.
 */
export const SearchNodeOrigin = z.enum(['explore', 'repair'])
export type SearchNodeOrigin = z.infer<typeof SearchNodeOrigin>

/**
 * One candidate. Not an `Attempt` and not a `Trace`: a node is a thing that was tried, whatever machinery tried it,
 * and it points at both so the reader can get from the shape of the search back to the work itself.
 */
export const SearchNode = z.object({
  id: z.string(),
  tree_id: z.string(),
  /** Absent only for a root. A tree may have several roots: independent starting points are not one search's children. */
  parent_id: z.string().optional(),
  /** Edges from a root, precomputed because every replay walks by depth and none of them should recompute it. */
  depth: z.number().int().default(0),
  /** What was changed to get here, in one line a person can read: `resolution 640 -> 1280`, `swap assigner to simota`. */
  move: z.string(),
  origin: SearchNodeOrigin.default('explore'),
  /** What the repair was for, in the repairer's words. Only ever set on a `repair` node. */
  diagnosis: z.string().optional(),
  /** The candidate itself, in whatever shape its evaluator takes — a config, a patch, a program. */
  config: z.record(z.string(), z.unknown()).default({}),
  state: SearchNodeState,
  /** The objective's final value. Absent until the evaluator returned one, and absent forever on a failed node. */
  score: z.number().optional(),
  cost: SearchCost,
  /** In arrival order. A candidate that produced none is a candidate nothing was learned from. */
  signals: z.array(SearchSignal).default([]),
  /** Why the search stopped spending on this branch, in the policy's words. Only ever set on `abandoned`. */
  abandoned_reason: z.string().optional(),
  /** Which version of the exploration policy chose to expand this node. Null for a root and for a hand-seeded node. */
  chosen_by_policy: z.string().optional(),

  // --- where this sits in the company's own work ---
  project_id: z.string().optional(),
  run_id: z.string().optional(),
  stage_run_id: z.string().optional(),
  step_run_id: z.string().optional(),
  /** The Traces the candidate cost, so a node can be read back to the exact model calls that produced it. */
  trace_ids: z.array(z.string()).default([]),

  created_at: z.number(),
  started_at: z.number().optional(),
  /** When the node reached `scored`, `abandoned` or `failed`. */
  settled_at: z.number().optional(),
})
export type SearchNode = z.infer<typeof SearchNode>

/**
 * One search: a question, the objective that answers it, and the nodes that were tried.
 *
 * A tree is closed rather than deleted. Replay is the reason the nodes exist and a closed search is exactly the
 * kind worth replaying, so closing says only that nothing more will be added (ADR 0026 applies here as it does to
 * the rest of the corpus).
 */
export const SearchTree = z.object({
  id: z.string(),
  /** What is being searched for, in one line. */
  question: z.string(),
  objective: SearchObjective,
  state: z.enum(['open', 'closed']),
  /** The exploration policy in force when the tree was opened. A tree spans policy versions; this is where it started. */
  policy_version: z.string().optional(),
  project_id: z.string().optional(),
  run_id: z.string().optional(),
  /** Set when the search stops, in the searcher's words: solved, out of budget, superseded. */
  closed_reason: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type SearchTree = z.infer<typeof SearchTree>

/** Whether the objective prefers `a` to `b`. Ties are not preferences, so an equal score answers false. */
export function better(a: number, b: number, direction: SearchObjective['direction']): boolean {
  return direction === 'min' ? a < b : a > b
}

/** The best score among nodes that reached one, or undefined when none did. */
export function bestScore(nodes: readonly SearchNode[], objective: SearchObjective): number | undefined {
  let best: number | undefined
  for (const n of nodes) {
    if (n.score === undefined) continue
    if (best === undefined || better(n.score, best, objective.direction)) best = n.score
  }
  return best
}

/** A node the search will not spend more on: it has a score, it was given up, or it broke. */
export function isSettled(node: SearchNode): boolean {
  return node.state === 'scored' || node.state === 'abandoned' || node.state === 'failed'
}

/** Everything a tree consumed, settled and unsettled alike. Summed rather than stored: a total goes stale, nodes do not. */
export function treeCost(nodes: readonly SearchNode[]): SearchCost {
  const total: SearchCost = { tokens: 0, wall_ms: 0, evaluations: 0, cost_usd: 0 }
  let gpu = 0
  let anyGpu = false
  for (const n of nodes) {
    total.tokens += n.cost.tokens
    total.wall_ms += n.cost.wall_ms
    total.evaluations += n.cost.evaluations
    total.cost_usd += n.cost.cost_usd
    if (n.cost.gpu_ms !== undefined) { gpu += n.cost.gpu_ms; anyGpu = true }
  }
  if (anyGpu) total.gpu_ms = gpu
  return total
}

/** The children of one node, in the order they were proposed. */
export function childrenOf(nodes: readonly SearchNode[], parentId: string | undefined): SearchNode[] {
  return nodes.filter(n => n.parent_id === parentId).sort((a, b) => a.created_at - b.created_at)
}

/**
 * How many times one candidate may be repaired before the search gives up on it.
 *
 * There is no number in the literature that transfers, so this is a judgement: two. One repair covers the common
 * case, which is a candidate that broke on something incidental to what made it interesting — a batch that did not
 * fit, a worker count the loader could not sustain. A third repair is a different candidate wearing the first one's
 * name, and the budget it spends is budget the siblings did not get.
 *
 * It is a policy knob, and it lives here only until the `Exploration policy` is an artefact the company rewrites
 * for itself. At that point this constant becomes its default rather than the rule.
 */
export const REPAIR_LIMIT = 2

/**
 * The repairs already made to this candidate: the unbroken run of `repair` nodes ending at it. It stops at the
 * first `explore` ancestor, because that node is a different candidate and its repairs were spent on itself.
 */
export function repairDepth(nodes: readonly SearchNode[], node: SearchNode): number {
  const byId = new Map(nodes.map(n => [n.id, n]))
  let depth = 0
  let cursor: SearchNode | undefined = node
  while (cursor && cursor.origin === 'repair') {
    depth += 1
    cursor = cursor.parent_id === undefined ? undefined : byId.get(cursor.parent_id)
  }
  return depth
}

/** Whether a candidate may be repaired again, under `limit` repairs per candidate. */
export function repairAllowed(nodes: readonly SearchNode[], node: SearchNode, limit = REPAIR_LIMIT): boolean {
  return repairDepth(nodes, node) < limit
}

/** Why a tree cannot be replayed, or an empty list when it can be. */
export type ReplayDefect =
  | { kind: 'no_settled_nodes' }
  | { kind: 'no_scores' }
  | { kind: 'only_child'; node_id: string }
  | { kind: 'orphan'; node_id: string; parent_id: string }

/**
 * Whether a tree carries what a replay needs, and what is missing when it does not.
 *
 * Replay scores a policy by the choices it would have made differently, so a tree in which nothing was ever chosen
 * over anything else scores every policy identically. `only_child` is that case node by node: a parent with one
 * child recorded a decision nobody could have made otherwise, which usually means the losing siblings were dropped
 * at write time rather than that the search genuinely had one option. It is reported for every such parent because
 * a tree can be mostly sound and wrong in one stage, and a caller that only learns "unreplayable" cannot tell.
 *
 * A single root is not reported, although a replay does slice the roots by `fan_out` and one root is therefore a
 * forced move. It is a constant across every policy rather than a distortion between them, and a search seeded
 * from one baseline is the ordinary healthy shape — flagging it would mark nearly every real tree unreplayable
 * and teach the reader to skip this list. What `only_child` catches is different in kind: alternatives to a
 * decision that was actually made, missing from the record.
 *
 * Repairs are not counted as children here. A repair is what was done about a candidate that broke rather than an
 * option chosen over other options, so a lone repair is the complete record of that moment and reporting it would
 * train searchers to invent siblings for it.
 */
export function replayDefects(nodes: readonly SearchNode[]): ReplayDefect[] {
  const defects: ReplayDefect[] = []
  if (!nodes.some(isSettled)) defects.push({ kind: 'no_settled_nodes' })
  if (!nodes.some(n => n.score !== undefined)) defects.push({ kind: 'no_scores' })
  const byId = new Map(nodes.map(n => [n.id, n]))
  const childCount = new Map<string, number>()
  for (const n of nodes) {
    if (n.parent_id === undefined) continue
    if (!byId.has(n.parent_id)) defects.push({ kind: 'orphan', node_id: n.id, parent_id: n.parent_id })
    if (n.origin === 'repair') continue
    childCount.set(n.parent_id, (childCount.get(n.parent_id) ?? 0) + 1)
  }
  for (const [parentId, count] of childCount) {
    if (count === 1) defects.push({ kind: 'only_child', node_id: parentId })
  }
  return defects
}
