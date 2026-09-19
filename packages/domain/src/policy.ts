/**
 * Exploration policy and replay — how a search spends its budget, and how the company finds out whether a
 * different answer would have spent it better.
 *
 * `Replay` is the whole point of recording a `Search tree` (ADR 0036). A policy is walked over a tree that has
 * already been paid for: at each parent it picks from the children the search actually recorded, it is charged
 * what those children actually cost, and it ends with the best score it actually reached. No model is called and
 * no evaluator runs, so a hundred policies cost what reading a table costs.
 *
 * Two honesty rules hold the thing together, and both of them are about not inventing evidence.
 *
 * A replay may only pick candidates the tree recorded. A policy that would have tried something nobody tried
 * cannot be scored here at all — that is a live experiment, not a replay — so what replay measures is the order
 * and the stopping, never the imagination. This is also why `only_child` is a defect worth reporting: a parent
 * with one recorded child gives every policy the same forced move.
 *
 * And an early stop is only credited when the tree priced it. A policy that abandons at epoch five saved the
 * difference between what the candidate had spent by then and what it spent in the end, which is knowable exactly
 * when the `Signal` carried `cost_so_far` and not otherwise. Where it is missing the replay charges the full cost
 * and records why the number is conservative, rather than apportioning the cost across epochs — a straight-line
 * estimate would make every early-abandon policy look good in proportion to how early it gave up, which is the
 * one result this machinery must not be able to manufacture.
 */
import { z } from 'zod'
import { SearchCost, childrenOf, better, isSettled, repairDepth, type PartialCost, type SearchNode, type SearchObjective, type SearchSignal } from './searchtree.ts'

/**
 * When a policy gives up on a candidate that is still running.
 *
 * `never` runs everything to the end, which is the honest baseline and usually the incumbent. The other two read
 * a `Signal` at one point in the run and compare it: against what its siblings had reached at the same point, or
 * against the best score the search had in hand. `margin` is how far below the comparison a candidate must be
 * before it is dropped, in the objective's own units, so a policy can be made cautious without being disabled.
 */
export const AbandonRule = z.object({
  rule: z.enum(['never', 'below_sibling_median', 'below_best']),
  /** The `at_step` of the signal to judge on — `epoch 5`, `iteration 2000`. Required by both comparing rules. */
  at_step: z.string().optional(),
  margin: z.number().default(0),
})
export type AbandonRule = z.infer<typeof AbandonRule>

/**
 * A policy expressed as something to run, in one of two languages that trade expressiveness for safety very
 * differently.
 *
 * `cel` is the Common Expression Language: no loops, no recursion, no I/O, and — in the implementation this
 * company uses — no comprehension macros either, so an expression is a predicate over facts the host computed
 * and handed in. It cannot fail to terminate and it cannot reach anything.
 *
 * `javascript` is a function body, and it is the reason ADR 0037 exists. It can loop forever, allocate until the
 * machine complains and try to open a socket, so it runs where none of that reaches anything: a child with no
 * network namespace, no writable filesystem and a clock its parent enforces.
 *
 * Both are executed the same way from here — a batch of contexts in, a list of booleans out — so a policy can be
 * moved from one to the other without anything downstream noticing.
 */
export const PolicyCode = z.object({
  language: z.enum(['cel', 'javascript']),
  source: z.string().min(1),
  /** sha256 of the source, so a run can say which text it executed rather than which version claimed to hold it. */
  hash: z.string(),
})
export type PolicyCode = z.infer<typeof PolicyCode>

/**
 * What a policy is asked about one candidate. Everything it could want is computed by the host and passed in,
 * which is what lets a CEL expression work without comprehension and what keeps a JavaScript policy from needing
 * the tree itself.
 *
 * There is no running best here, deliberately. A decision that depends on what the search had found by that
 * moment depends on the order the walk happened to take, and two replays of the same policy over the same tree
 * would then differ for a reason that is not the policy. The declarative `below_best` rule keeps that behaviour
 * for the case where it is wanted; code judges a candidate against itself and its siblings.
 */
export interface PolicyContext {
  /** The candidate's own facts. `value` is its progress at `at_step`, absent where it measured nothing there. */
  candidate: { move: string; depth: number; index: number; repairs: number; value?: number; progress: Record<string, number>; spent: PartialCost }
  /** The same facts about the candidates proposed beside it, already reduced. */
  siblings: { count: number; median?: number; best?: number; worst?: number; values: number[] }
  objective: { metric: string; direction: 'min' | 'max'; at_step?: string }
}

/**
 * What a policy is, for now: a handful of numbers rather than a program.
 *
 * Dream-RSI rewrites executable code, and this is deliberately not that. Running code a model wrote inside the
 * company process is a security decision that deserves its own ADR and a sandbox, and neither exists yet. The
 * knobs here cover the waste the tree can actually show — fanning out too wide, running losers to completion,
 * repairing the same candidate forever — and a declarative policy can be replayed, diffed and reviewed by a
 * person, which the first version of anything self-modifying had better be.
 */
export const ExplorationPolicy = z.object({
  id: z.string(),
  policy_id: z.string(),
  version: z.string(),
  title: z.string(),
  /** Why this differs from the policy before it, naming the waste it was written against. */
  rationale: z.string().default(''),
  /** How many of a parent's recorded children to expand, in the order they were proposed. */
  fan_out: z.number().int().min(1),
  /** How deep to go. Depth 0 is the roots alone. */
  max_depth: z.number().int().min(0),
  /** How many times one candidate may be repaired. A repair is not a choice, so it never counts against `fan_out`. */
  repair_limit: z.number().int().min(0),
  abandon: AbandonRule,
  /**
   * A policy written as something the company executes rather than as knobs, run under ADR 0037's sandbox.
   * Where it is present it decides what `abandon` would have decided, and `abandon` stays on the record as the
   * rule this one replaced. Absent on every policy a person could have written by hand, which is most of them.
   */
  code: PolicyCode.optional(),
  /** What the whole search may spend. A replay stops when either is reached and says so. */
  budget: z.object({ evaluations: z.number().optional(), gpu_ms: z.number().optional() }).default({}),
  current: z.boolean().default(false),
  created_by: z.string(),
  created_at: z.number(),
})
export type ExplorationPolicy = z.infer<typeof ExplorationPolicy>

/** Why a replay's numbers are not exact. Every one of these makes the replay conservative, never flattering. */
export type ReplayCaveat =
  | { kind: 'unpriced_stop'; node_id: string; at_step: string }
  | { kind: 'no_signal_at_step'; node_id: string; at_step: string }
  | { kind: 'budget_exhausted'; on: 'evaluations' | 'gpu_ms' }

export interface ReplayResult {
  /** The best score the policy actually reached, by the tree's objective. Absent when it finished nothing. */
  best?: number
  /** What it was charged for the candidates it ran, whole or in part. */
  cost: SearchCost
  /** Candidates it ran to the end. */
  expanded: number
  /** Candidates it stopped early, and would have been charged less for. */
  abandoned: number
  /** Recorded candidates it never touched, because of `fan_out`, `max_depth` or the budget. */
  skipped: number
  /** Nodes it ran, in the order it ran them. The audit trail for a policy that claims a saving. */
  path: string[]
  caveats: ReplayCaveat[]
}

function addCost(into: SearchCost, from: PartialCost): void {
  into.tokens += from.tokens ?? 0
  into.wall_ms += from.wall_ms ?? 0
  into.evaluations += from.evaluations ?? 0
  into.cost_usd += from.cost_usd ?? 0
  if (from.gpu_ms !== undefined) into.gpu_ms = (into.gpu_ms ?? 0) + from.gpu_ms
}

/** The objective's value this candidate had reached at `at_step`, if it recorded one there. */
function progressAt(node: SearchNode, atStep: string): number | undefined {
  return node.signals.find(s => s.kind === 'progress' && s.at_step === atStep && s.value !== undefined)?.value
}

/** The middle of what a candidate's siblings had reached at the same point. Undefined when nothing else got there. */
function siblingMedianAt(nodes: readonly SearchNode[], node: SearchNode, atStep: string): number | undefined {
  const values = childrenOf(nodes, node.parent_id)
    .filter(n => n.id !== node.id && n.origin === 'explore')
    .map(n => progressAt(n, atStep))
    .filter((v): v is number => v !== undefined)
    .sort((a, b) => a - b)
  if (!values.length) return undefined
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2
}

/**
 * Walk `policy` over a recorded tree and report what it would have reached and what it would have paid.
 *
 * The walk is depth-first in proposal order, which is the order the search itself recorded, because a policy that
 * reorders siblings is expressing a preference the tree cannot price — nothing in the record says what the second
 * candidate would have shown had it run first.
 */
export interface ReplayOptions {
  /**
   * The candidates a `PolicyCode` decided to stop, decided before the walk because code judges a candidate
   * against its siblings rather than against the walk's progress. Required when `policy.code` is set: a code
   * policy replayed without its decisions would silently fall back to the rule it replaced and report a number
   * that belongs to neither.
   */
  abandon?: ReadonlySet<string>
}

/** The facts a `PolicyCode` is given about one candidate, computed here so both languages see the same thing. */
export function policyContexts(nodes: readonly SearchNode[], objective: SearchObjective, atStep: string | undefined): Map<string, PolicyContext> {
  const out = new Map<string, PolicyContext>()
  for (const node of nodes) {
    if (node.origin !== 'explore') continue
    const siblings = childrenOf(nodes, node.parent_id).filter(n => n.id !== node.id && n.origin === 'explore')
    const values = atStep === undefined ? [] : siblings.map(n => progressAt(n, atStep)).filter((v): v is number => v !== undefined).sort((a, b) => a - b)
    const progress: Record<string, number> = {}
    for (const sig of node.signals) if (sig.kind === 'progress' && sig.at_step && sig.value !== undefined) progress[sig.at_step] = sig.value
    const value = atStep === undefined ? undefined : progressAt(node, atStep)
    const mid = Math.floor(values.length / 2)
    out.set(node.id, {
      candidate: {
        move: node.move, depth: node.depth,
        // Among the explore siblings only, because `fan_out` slices the explore children: an index counted over
        // repairs too would have a policy stopping a different candidate than the one it named.
        index: childrenOf(nodes, node.parent_id).filter(n => n.origin === 'explore').findIndex(n => n.id === node.id),
        repairs: repairDepth(nodes, node),
        ...(value === undefined ? {} : { value }),
        progress,
        spent: latestSpend(node),
      },
      siblings: {
        count: siblings.length,
        values,
        ...(values.length ? { median: values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2 } : {}),
        ...(values.length ? { best: objective.direction === 'max' ? values[values.length - 1]! : values[0]! } : {}),
        ...(values.length ? { worst: objective.direction === 'max' ? values[0]! : values[values.length - 1]! } : {}),
      },
      objective: { metric: objective.metric, direction: objective.direction, ...(atStep ? { at_step: atStep } : {}) },
    })
  }
  return out
}

/** What a candidate had spent at the last point anything recorded it. Empty where nothing ever did. */
function latestSpend(node: SearchNode): PartialCost {
  for (let i = node.signals.length - 1; i >= 0; i--) {
    const priced = node.signals[i]!.cost_so_far
    if (priced) return priced
  }
  return {}
}

export function replay(nodes: readonly SearchNode[], objective: SearchObjective, policy: ExplorationPolicy, options: ReplayOptions = {}): ReplayResult {
  const cost: SearchCost = { tokens: 0, wall_ms: 0, evaluations: 0, cost_usd: 0 }
  const result: ReplayResult = { cost, expanded: 0, abandoned: 0, skipped: 0, path: [], caveats: [] }
  const touched = new Set<string>()
  let best: number | undefined
  let stopped: ReplayCaveat | undefined

  const overBudget = (): boolean => {
    if (policy.budget.evaluations !== undefined && cost.evaluations >= policy.budget.evaluations) { stopped ??= { kind: 'budget_exhausted', on: 'evaluations' }; return true }
    if (policy.budget.gpu_ms !== undefined && (cost.gpu_ms ?? 0) >= policy.budget.gpu_ms) { stopped ??= { kind: 'budget_exhausted', on: 'gpu_ms' }; return true }
    return false
  }

  /** Whether the policy would have stopped this candidate early, and what it had cost by then. */
  const stopEarly = (node: SearchNode): { at_step: string; spent: SearchSignal['cost_so_far'] } | undefined => {
    const { rule, at_step: atStep, margin } = policy.abandon
    if (policy.code) {
      // A code policy decided before the walk started. It is priced at the last point the tree recorded a spend,
      // exactly as a declarative stop is, and charged in full where it recorded none.
      if (!options.abandon?.has(node.id)) return undefined
      const priced = [...node.signals].reverse().find(sig => sig.cost_so_far)
      if (!priced) { result.caveats.push({ kind: 'unpriced_stop', node_id: node.id, at_step: atStep ?? 'the policy\'s own point' }) }
      return { at_step: atStep ?? 'code', spent: priced?.cost_so_far }
    }
    if (rule === 'never' || !atStep) return undefined
    const signal = node.signals.find(s => s.kind === 'progress' && s.at_step === atStep && s.value !== undefined)
    if (!signal || signal.value === undefined) {
      // Nothing was measured there, so this policy had nothing to act on and the candidate runs to the end.
      if (!isSettled(node) || node.state !== 'scored') return undefined
      result.caveats.push({ kind: 'no_signal_at_step', node_id: node.id, at_step: atStep })
      return undefined
    }
    const bar = rule === 'below_best' ? best : siblingMedianAt(nodes, node, atStep)
    if (bar === undefined) return undefined
    // "Below" is in the objective's direction: for a minimised metric, worse means larger.
    const worse = objective.direction === 'max' ? signal.value < bar - margin : signal.value > bar + margin
    if (!worse) return undefined
    if (!signal.cost_so_far) result.caveats.push({ kind: 'unpriced_stop', node_id: node.id, at_step: atStep })
    return { at_step: atStep, spent: signal.cost_so_far }
  }

  const walk = (parentId: string | undefined, depth: number): void => {
    if (depth > policy.max_depth) return
    const children = childrenOf(nodes, parentId)
    const explore = children.filter(n => n.origin === 'explore')
    const chosen = explore.slice(0, policy.fan_out)
    for (const node of chosen) {
      if (overBudget()) continue
      touched.add(node.id)
      result.path.push(node.id)
      const stop = stopEarly(node)
      if (stop) {
        result.abandoned += 1
        // A stop the tree never priced is charged in full: conservative, and the caveat says why.
        addCost(cost, stop.spent ?? node.cost)
        continue
      }
      addCost(cost, node.cost)
      if (node.state === 'scored' && node.score !== undefined && (best === undefined || better(node.score, best, objective.direction))) best = node.score
      result.expanded += 1
      walkRepairs(node, depth)
      walk(node.id, depth + 1)
    }
  }

  /** Repairs hang off what they repair. They are followed up to the policy's limit and never count as a choice. */
  const walkRepairs = (node: SearchNode, depth: number): void => {
    let cursor = node
    for (let made = 0; made < policy.repair_limit; made++) {
      const repair = childrenOf(nodes, cursor.id).find(n => n.origin === 'repair')
      if (!repair || overBudget()) break
      touched.add(repair.id)
      result.path.push(repair.id)
      addCost(cost, repair.cost)
      result.expanded += 1
      if (repair.state === 'scored' && repair.score !== undefined && (best === undefined || better(repair.score, best, objective.direction))) best = repair.score
      walk(repair.id, depth + 1)
      cursor = repair
    }
  }

  walk(undefined, 0)
  if (stopped) result.caveats.push(stopped)
  // Counted once at the end rather than tallied on the way: a subtree left unexpanded skips everything below it,
  // and adding that up as the walk goes means counting the same node twice from two directions.
  result.skipped = nodes.filter(n => n.origin === 'explore' && !touched.has(n.id)).length
  if (best !== undefined) result.best = best
  return result
}

/**
 * What a candidate policy's replay says about it next to the incumbent's.
 *
 * `better` is deliberately strict: the score must not be worse and something must actually be cheaper, or the
 * score must improve without costing more. Anything else where both moved is `traded`, not an improvement, and
 * the company decides what a trade is worth rather than a comparison function deciding for it. A candidate that
 * finished nothing is `worse` whatever it saved — spending less to reach no answer is not a saving.
 */
export function compareReplays(incumbent: ReplayResult, candidate: ReplayResult, objective: SearchObjective): { verdict: 'better' | 'worse' | 'equal' | 'traded'; reason: string } {
  if (candidate.best === undefined) return { verdict: 'worse', reason: incumbent.best === undefined ? 'neither reached a score' : 'reached no score at all' }
  if (incumbent.best === undefined) return { verdict: 'better', reason: `reached ${candidate.best} where the incumbent reached nothing` }

  const scoreUp = better(candidate.best, incumbent.best, objective.direction)
  const scoreDown = better(incumbent.best, candidate.best, objective.direction)
  // Evaluations are the unit both papers count, and the one unit every tree has; GPU time only where it was measured.
  const cheaper = candidate.cost.evaluations < incumbent.cost.evaluations || (candidate.cost.gpu_ms !== undefined && incumbent.cost.gpu_ms !== undefined && candidate.cost.gpu_ms < incumbent.cost.gpu_ms)
  const dearer = candidate.cost.evaluations > incumbent.cost.evaluations || (candidate.cost.gpu_ms !== undefined && incumbent.cost.gpu_ms !== undefined && candidate.cost.gpu_ms > incumbent.cost.gpu_ms)

  if (scoreDown && !cheaper) return { verdict: 'worse', reason: `scored ${candidate.best} against ${incumbent.best} and saved nothing` }
  if (scoreDown) return { verdict: 'traded', reason: `cheaper, but scored ${candidate.best} against ${incumbent.best}` }
  if (scoreUp && !dearer) return { verdict: 'better', reason: `scored ${candidate.best} against ${incumbent.best}` }
  if (scoreUp) return { verdict: 'traded', reason: `scored ${candidate.best} against ${incumbent.best}, and cost more` }
  // Fewer evaluations for more GPU time is a trade like any other. It used to read as a regression, because the
  // two costs were tested one after the other rather than together, and the second one won.
  if (cheaper && dearer) return { verdict: 'traded', reason: 'same score, cheaper in one cost and dearer in another' }
  if (cheaper) return { verdict: 'better', reason: `same score for ${candidate.cost.evaluations} evaluations against ${incumbent.cost.evaluations}` }
  if (dearer) return { verdict: 'worse', reason: 'same score, and cost more' }
  return { verdict: 'equal', reason: 'same score, same cost' }
}
