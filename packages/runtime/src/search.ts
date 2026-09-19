/**
 * Search engine — the company writing down what it tried, including what it decided not to try.
 *
 * A step that searches for something (a detector configuration, a solver, a schedule) opens a `Search tree`, and
 * from then on every candidate it considers is a row before it is an answer. What that buys is `Replay`: an
 * `Exploration policy` walked over the recorded tree afterwards, scored without calling a model or an evaluator
 * again (ADR 0036). Nothing here replays anything yet — this is the recording half, and the recording has to exist
 * first or there is nothing to replay over.
 *
 * The one opinion in this module is that candidates are proposed together. `companai_propose_candidates` takes a
 * list, because a search that reports its options one at a time reports no options at all: the sibling set is the
 * fact a replay needs, and a tool that accepted one candidate per call would be used once per winner and the
 * losers would never be mentioned. `replayDefects` catches that afterwards; the plural signature is what makes it
 * rare enough to be worth catching.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { REPAIR_LIMIT, SearchNode, SearchTree, bestScore, childrenOf, newId, repairAllowed, repairDepth, replayDefects, treeCost, type ProcessRun, type SearchSignal } from '@companai/domain'
import type { Companai } from './core.ts'

/** What a settled candidate consumed, as a step reports it. Everything is optional: an unmeasured cost is zero, not a guess. */
interface ReportedCost { tokens?: number; wall_ms?: number; gpu_ms?: number; evaluations?: number; cost_usd?: number }

/** One candidate of a search that already happened, as a log reader reconstructs it. */
export interface ImportedCandidate {
  /** How this candidate is named inside the import, so its children can point at it. Never stored. */
  key: string
  parent?: string
  move: string
  config?: Record<string, unknown>
  outcome: SearchNode['state']
  score?: number
  cost?: ReportedCost
  signals?: (Omit<SearchSignal, 'at' | 'text'> & { at?: number; text?: string })[]
  origin?: SearchNode['origin']
  diagnosis?: string
  abandoned_reason?: string
  /** When the run started and when it ended, from the log. Absent falls back to the tree's own clock. */
  at?: number
  settled_at?: number
}

/** A finished search being written down after the fact. */
export interface ImportedSearch {
  question: string
  metric: string
  direction: 'min' | 'max'
  floor?: number
  project_id?: string
  candidates: ImportedCandidate[]
  /** Where the rows came from — a directory, a sweep id — so a reader can go back to the logs. */
  source?: string
  closed_reason?: string
  imported_by?: string
}

export class SearchEngine {
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  // -- records -------------------------------------------------------------------------------------

  open(input: { question: string; metric: string; direction: 'min' | 'max'; floor?: number; project_id?: string; run_id?: string; policy_version?: string }): SearchTree {
    const now = Date.now()
    return this.store.searchTrees.put(SearchTree.parse({
      id: newId('tree'),
      question: input.question,
      objective: { metric: input.metric, direction: input.direction, ...(input.floor === undefined ? {} : { floor: input.floor }) },
      state: 'open',
      ...(input.project_id ? { project_id: input.project_id } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}),
      ...(input.policy_version ? { policy_version: input.policy_version } : {}),
      created_at: now,
      updated_at: now,
    }))
  }

  close(treeId: string, reason: string): SearchTree {
    const tree = this.require(treeId)
    return this.store.searchTrees.put({ ...tree, state: 'closed', closed_reason: reason, updated_at: Date.now() })
  }

  nodes(treeId: string): SearchNode[] {
    return this.store.searchNodes.list({ tree_id: treeId })
  }

  /**
   * Record a sibling set. The parent's depth decides theirs, so a caller cannot get the depth wrong and a replay
   * that walks by depth is walking what the tree actually is.
   */
  propose(treeId: string, parentId: string | undefined, candidates: readonly { move: string; config?: Record<string, unknown> }[], by: { run?: ProcessRun; actor: string; policy_version?: string; step_run_id?: string }): SearchNode[] {
    const tree = this.require(treeId)
    if (tree.state === 'closed') throw new Error(`search ${treeId} is closed`)
    const parent = parentId === undefined ? undefined : this.requireNode(parentId, treeId)
    const now = Date.now()
    const made = candidates.map((c, i) => this.store.searchNodes.put(SearchNode.parse({
      id: newId('node'),
      tree_id: treeId,
      ...(parent ? { parent_id: parent.id } : {}),
      depth: parent ? parent.depth + 1 : 0,
      move: c.move,
      config: c.config ?? {},
      state: 'proposed',
      cost: {},
      ...(by.policy_version ? { chosen_by_policy: by.policy_version } : {}),
      ...(tree.project_id ? { project_id: tree.project_id } : {}),
      ...(by.run ? { run_id: by.run.id } : {}),
      ...(by.step_run_id ? { step_run_id: by.step_run_id } : {}),
      // Proposed in the order given, and the order is what `childrenOf` sorts by, so the ties a single millisecond
      // would produce are broken here rather than left to whatever the database returns.
      created_at: now + i,
    })))
    this.store.searchTrees.put({ ...tree, updated_at: now })
    this.core.record('search/proposed', by.actor, { tree_id: treeId, parent_id: parentId ?? null, count: made.length, moves: made.map(n => n.move) }, { kind: 'search', id: treeId })
    return made
  }

  /**
   * The same candidate again, after a diagnosis. Three refusals, each of them a thing that would otherwise turn a
   * repair into a way of avoiding the search's own decisions.
   *
   * A repair is for a candidate that **broke**. Abandoning is a decision the search made about a branch that was
   * not paying, and repairing it is not a repair — it is that decision being taken back by the persona that has
   * just seen it go badly, which is exactly the move a budget exists to prevent.
   *
   * A repair needs evidence. A candidate that recorded nothing about how it died is a candidate nobody diagnosed,
   * and the edit that follows is a guess with a fresh evaluation attached to it.
   *
   * And a repair is bounded. Past `REPAIR_LIMIT` the thing being repaired is a different candidate wearing the
   * first one's name, spending budget the siblings did not get.
   */
  repair(nodeId: string, input: { move: string; config?: Record<string, unknown>; diagnosis: string; actor: string; run?: ProcessRun; step_run_id?: string }): SearchNode {
    const broken = this.requireNode(nodeId)
    const tree = this.require(broken.tree_id)
    if (tree.state === 'closed') throw new Error(`search ${tree.id} is closed`)
    if (broken.state !== 'failed') throw new Error(broken.state === 'abandoned'
      ? 'that candidate was abandoned, not broken; repairing it takes back the decision to stop spending on it'
      : `only a failed candidate is repaired; this one is ${broken.state}`)
    const nodes = this.nodes(tree.id)
    if (!broken.signals.some(s => s.kind === 'error' || s.kind === 'diagnostic')) throw new Error('nothing on this candidate says how it broke; record the failure as a signal first')
    if (!repairAllowed(nodes, broken)) throw new Error(`this candidate has been repaired ${repairDepth(nodes, broken)} times already`)
    const made = this.store.searchNodes.put(SearchNode.parse({
      id: newId('node'),
      tree_id: tree.id,
      parent_id: broken.id,
      depth: broken.depth + 1,
      move: input.move,
      origin: 'repair',
      diagnosis: input.diagnosis,
      // A repair starts from what broke and changes part of it, so the config it inherits is the one being repaired.
      config: { ...broken.config, ...(input.config ?? {}) },
      state: 'proposed',
      cost: {},
      ...(broken.chosen_by_policy ? { chosen_by_policy: broken.chosen_by_policy } : {}),
      ...(tree.project_id ? { project_id: tree.project_id } : {}),
      ...(input.run ? { run_id: input.run.id } : {}),
      ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}),
      created_at: Date.now(),
    }))
    this.store.searchTrees.put({ ...tree, updated_at: made.created_at })
    this.core.record('search/repaired', input.actor, { tree_id: tree.id, node_id: made.id, repairs: broken.id, attempt: repairDepth(this.nodes(tree.id), made), move: input.move, diagnosis: input.diagnosis }, { kind: 'search', id: tree.id })
    return made
  }


  /**
   * Take a whole search that already happened and write it down as one.
   *
   * The company has GPU-months of detector runs on disk that predate any of this: configurations, per-epoch
   * metrics, checkpoints, outcomes. They are exactly the corpus a `Replay` needs and none of them called a tool
   * while they ran, so the only way in is afterwards, from the logs.
   *
   * Imported and live trees are the same rows, deliberately — a replay must not be able to tell them apart, or
   * the first thing anybody would ask of a result is which half it came from. What the import cannot invent, it
   * leaves absent: a run whose log never recorded the epoch it reached contributes no `progress` signal, and one
   * whose GPU time nobody wrote down is a candidate with no `gpu_ms`, which a replay then charges in full and
   * reports as an `unpriced_stop`. The alternative — estimating from wall clock, or apportioning a total across
   * epochs — would manufacture exactly the savings this machinery exists to measure.
   */
  import_(input: ImportedSearch): { tree: SearchTree; nodes: SearchNode[] } {
    // One transaction: a candidate that fails to parse half-way through used to leave an open tree with the
    // nodes before it, which `harvest` then listed and a retry imported a second copy of.
    return this.store.transaction(() => this.importRows(input))
  }

  private importRows(input: ImportedSearch): { tree: SearchTree; nodes: SearchNode[] } {
    const tree = this.open({
      question: input.question,
      metric: input.metric,
      direction: input.direction,
      ...(input.floor === undefined ? {} : { floor: input.floor }),
      ...(input.project_id ? { project_id: input.project_id } : {}),
    })
    const byKey = new Map<string, SearchNode>()
    const made: SearchNode[] = []
    // Parents before children, so a candidate that varies another is written after the one it varies.
    const ordered = [...input.candidates].sort((a, b) => (a.parent === undefined ? 0 : 1) - (b.parent === undefined ? 0 : 1) || (a.at ?? 0) - (b.at ?? 0))
    for (const c of ordered) {
      const parent = c.parent === undefined ? undefined : byKey.get(c.parent)
      if (c.parent !== undefined && !parent) throw new Error(`candidate ${c.key} names a parent ${c.parent} that is not in this import`)
      const at = c.at ?? tree.created_at
      const node = this.store.searchNodes.put(SearchNode.parse({
        id: newId('node'),
        tree_id: tree.id,
        ...(parent ? { parent_id: parent.id } : {}),
        depth: parent ? parent.depth + 1 : 0,
        move: c.move,
        origin: c.origin ?? 'explore',
        ...(c.diagnosis ? { diagnosis: c.diagnosis } : {}),
        config: c.config ?? {},
        state: c.outcome,
        ...(c.score === undefined ? {} : { score: c.score }),
        ...(c.abandoned_reason ? { abandoned_reason: c.abandoned_reason } : {}),
        cost: c.cost ?? {},
        signals: (c.signals ?? []).map(sig => ({ ...sig, at: sig.at ?? at, text: sig.text ?? '' })),
        ...(tree.project_id ? { project_id: tree.project_id } : {}),
        created_at: at,
        ...(c.outcome === 'proposed' || c.outcome === 'running' ? {} : { settled_at: c.settled_at ?? at }),
      }))
      byKey.set(c.key, node)
      made.push(node)
    }
    const closed = this.close(tree.id, input.closed_reason ?? 'imported from a search that had already finished')
    this.core.record('search/imported', input.imported_by ?? 'system', { tree_id: tree.id, question: input.question, candidates: made.length, source: input.source ?? null, defects: replayDefects(made).map(d => d.kind) }, { kind: 'search', id: tree.id })
    return { tree: closed, nodes: made }
  }

  start(nodeId: string): SearchNode {
    const node = this.requireNode(nodeId)
    return this.store.searchNodes.put({ ...node, state: 'running', started_at: Date.now() })
  }

  /** Append what the candidate said while it was still running. Signals are never replaced: an epoch is not a correction of the one before it. */
  signal(nodeId: string, signal: Omit<SearchSignal, 'at'> & { at?: number }): SearchNode {
    const node = this.requireNode(nodeId)
    const at = signal.at ?? Date.now()
    return this.store.searchNodes.put({ ...node, signals: [...node.signals, { ...signal, at, text: signal.text ?? '' }] })
  }

  /**
   * Finish a candidate. `scored` needs a number, and the other two must not carry one: a score on an abandoned
   * node would be read by `bestScore` as a result the search actually reached, when what it is is a partial run.
   */
  settle(nodeId: string, outcome: 'scored' | 'abandoned' | 'failed', input: { score?: number; reason?: string; cost?: ReportedCost; trace_ids?: readonly string[]; actor: string }): SearchNode {
    const node = this.requireNode(nodeId)
    if (outcome === 'scored' && input.score === undefined) throw new Error('a scored candidate needs a score')
    if (outcome !== 'scored' && input.score !== undefined) throw new Error(`a ${outcome} candidate has no score; what it reached before it stopped is a progress signal`)
    // `score` is deleted rather than left alone: a node settled again as failed used to keep the score of the
    // run before it, which `bestScore` then counted as a result the search reached. A failed node has no score.
    const { score: _previous, ...rest } = node
    const settled = this.store.searchNodes.put({
      ...rest,
      state: outcome,
      ...(input.score === undefined ? {} : { score: input.score }),
      ...(outcome === 'abandoned' && input.reason ? { abandoned_reason: input.reason } : {}),
      cost: {
        tokens: input.cost?.tokens ?? node.cost.tokens,
        wall_ms: input.cost?.wall_ms ?? node.cost.wall_ms,
        ...(input.cost?.gpu_ms === undefined ? (node.cost.gpu_ms === undefined ? {} : { gpu_ms: node.cost.gpu_ms }) : { gpu_ms: input.cost.gpu_ms }),
        // A settled candidate was evaluated at least once. A caller that reports no count (the step tool leaves it
        // optional) used to leave 0, and a tree of zeros compares as "same cost" against every policy replayed over it.
        evaluations: input.cost?.evaluations ?? (node.cost.evaluations || 1),
        cost_usd: input.cost?.cost_usd ?? node.cost.cost_usd,
      },
      trace_ids: input.trace_ids ? [...node.trace_ids, ...input.trace_ids] : node.trace_ids,
      settled_at: Date.now(),
    })
    this.core.record('search/settled', input.actor, { tree_id: node.tree_id, node_id: node.id, move: node.move, outcome, score: settled.score ?? null, reason: input.reason ?? null, cost: settled.cost }, { kind: 'search', id: node.tree_id })
    return settled
  }

  /** What a tree is worth reading as: the best score so far, what it all cost, and whether it can be replayed. */
  summary(treeId: string): { tree: SearchTree; nodes: number; unsettled: number; best?: number; cost: ReturnType<typeof treeCost>; defects: ReturnType<typeof replayDefects> } {
    const tree = this.require(treeId)
    const nodes = this.nodes(treeId)
    const best = bestScore(nodes, tree.objective)
    return {
      tree,
      nodes: nodes.length,
      unsettled: nodes.filter(n => n.state === 'proposed' || n.state === 'running').length,
      ...(best === undefined ? {} : { best }),
      cost: treeCost(nodes),
      defects: replayDefects(nodes),
    }
  }

  private require(treeId: string): SearchTree {
    const tree = this.store.searchTrees.get(treeId)
    if (!tree) throw new Error(`search ${treeId} not found`)
    return tree
  }

  private requireNode(nodeId: string, treeId?: string): SearchNode {
    const node = this.store.searchNodes.get(nodeId)
    if (!node) throw new Error(`candidate ${nodeId} not found`)
    if (treeId && node.tree_id !== treeId) throw new Error(`candidate ${nodeId} belongs to search ${node.tree_id}`)
    return node
  }

  // -- step tools ----------------------------------------------------------------------------------

  tools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const text = { schema: { type: 'string' as const }, render: (_a: unknown, v: string) => [{ type: 'text' as const, text: v }] }
    return [
      defineTool({
        name: 'companai_open_search',
        description: 'Open a search for a question an evaluator can answer with a number. Everything you try afterwards is recorded against it.',
        parameters: {
          question: { type: 'string', required: true, description: 'What is being searched for, in one line.' },
          metric: { type: 'string', required: true, description: 'The measured quantity, in the evaluator\'s own name for it (map50_95, wall_ms).' },
          direction: { type: 'string', required: true, description: 'min or max' },
          floor: { type: 'number', description: 'The score below which a result is not a result. Write it before you search, never after.' },
        },
        output: text,
        async execute(args) {
          if (args.direction !== 'min' && args.direction !== 'max') return 'not accepted: direction must be min or max'
          const tree = self.open({ question: args.question, metric: args.metric, direction: args.direction, ...(args.floor === undefined ? {} : { floor: args.floor }), ...(run.project_id ? { project_id: run.project_id } : {}), run_id: run.id })
          return `search ${tree.id} open on ${args.metric} (${args.direction})`
        },
      }),
      defineTool({
        name: 'companai_propose_candidates',
        description: 'Record every candidate you are choosing between, before you run any of them. Propose them together: the ones you do not pick are what makes this record worth keeping, and a candidate mentioned only after it won teaches nothing.',
        parameters: {
          search_id: { type: 'string', required: true },
          parent_id: { type: 'string', description: 'The candidate these vary; omit for the first set.' },
          candidates: {
            type: 'array', required: true,
            description: 'Each: move (one readable line, e.g. "resolution 640 -> 1280") and config (the candidate itself).',
            items: { type: 'object', additionalProperties: false, properties: { move: { type: 'string', required: true }, config: { type: 'object', additionalProperties: true } } },
          },
        },
        output: text,
        async execute(args) {
          const list = (args.candidates ?? []) as { move?: string; config?: Record<string, unknown> }[]
          if (!list.length) return 'not accepted: propose at least one candidate'
          const unnamed = list.findIndex(c => !c.move?.trim())
          if (unnamed >= 0) return `not accepted: candidate ${unnamed + 1} has no move`
          try {
            const made = self.propose(args.search_id, args.parent_id, list.map(c => ({ move: c.move!, ...(c.config ? { config: c.config } : {}) })), { run, actor })
            return made.map(n => `${n.id}  ${n.move}`).join('\n')
          } catch (e) { return `not accepted: ${(e as Error).message}` }
        },
      }),
      defineTool({
        name: 'companai_record_signal',
        description: 'Record what a candidate produced before it finished: the objective at an epoch, the error it died on, a ceiling it hit. This is gone once the run ends, and it is what a later pass repairs the candidate from.',
        parameters: {
          candidate_id: { type: 'string', required: true },
          kind: { type: 'string', required: true, description: 'progress | error | diagnostic' },
          at_step: { type: 'string', description: 'How far along: epoch 5, iteration 2000, 40%.' },
          value: { type: 'number', description: 'The objective at this point, for a progress signal.' },
          text: { type: 'string', description: 'The signal in the evaluator\'s own words. Do not reword it.' },
          spent_gpu_ms: { type: 'number', description: 'GPU time this candidate had used by now. Without it, a policy that would have stopped here cannot be credited with the saving.' },
          spent_tokens: { type: 'number' }, spent_wall_ms: { type: 'number' },
        },
        output: text,
        async execute(args) {
          if (!['progress', 'error', 'diagnostic'].includes(args.kind)) return 'not accepted: kind must be progress, error or diagnostic'
          try {
            const spent = { ...(args.spent_tokens === undefined ? {} : { tokens: args.spent_tokens }), ...(args.spent_wall_ms === undefined ? {} : { wall_ms: args.spent_wall_ms }), ...(args.spent_gpu_ms === undefined ? {} : { gpu_ms: args.spent_gpu_ms }) }
            const node = self.signal(args.candidate_id, { kind: args.kind as SearchSignal['kind'], ...(args.at_step ? { at_step: args.at_step } : {}), ...(args.value === undefined ? {} : { value: args.value }), text: args.text ?? '', ...(Object.keys(spent).length ? { cost_so_far: spent } : {}) })
            if (node.state === 'proposed') self.start(node.id)
            return `recorded (${node.signals.length} signal(s) on ${node.move})`
          } catch (e) { return `not accepted: ${(e as Error).message}` }
        },
      }),
      defineTool({
        name: 'companai_settle_candidate',
        description: 'Finish a candidate: scored with its number, abandoned because you chose to stop spending on it, or failed because it broke. Report the cost on all three — a branch you gave up early only counts as a saving if what it cost is on the record.',
        parameters: {
          candidate_id: { type: 'string', required: true },
          outcome: { type: 'string', required: true, description: 'scored | abandoned | failed' },
          score: { type: 'number', description: 'Required for scored, refused otherwise.' },
          reason: { type: 'string', description: 'Why you stopped spending on it, for abandoned.' },
          tokens: { type: 'number' }, wall_ms: { type: 'number' }, gpu_ms: { type: 'number' }, evaluations: { type: 'number' }, cost_usd: { type: 'number' },
        },
        output: text,
        async execute(args) {
          if (!['scored', 'abandoned', 'failed'].includes(args.outcome)) return 'not accepted: outcome must be scored, abandoned or failed'
          try {
            const node = self.settle(args.candidate_id, args.outcome as 'scored' | 'abandoned' | 'failed', {
              ...(args.score === undefined ? {} : { score: args.score }),
              ...(args.reason ? { reason: args.reason } : {}),
              cost: { ...(args.tokens === undefined ? {} : { tokens: args.tokens }), ...(args.wall_ms === undefined ? {} : { wall_ms: args.wall_ms }), ...(args.gpu_ms === undefined ? {} : { gpu_ms: args.gpu_ms }), ...(args.evaluations === undefined ? {} : { evaluations: args.evaluations }), ...(args.cost_usd === undefined ? {} : { cost_usd: args.cost_usd }) },
              actor,
            })
            return `${node.move}: ${node.state}${node.score === undefined ? '' : ` at ${node.score}`}`
          } catch (e) { return `not accepted: ${(e as Error).message}` }
        },
      }),
      defineTool({
        name: 'companai_repair_candidate',
        description: 'Try a candidate again after diagnosing why it broke — a smaller batch for one that ran out of memory, a lower rate for one that diverged. Only for a candidate that failed: one you abandoned was a decision, not an accident. Record what it died on first; the repair inherits its configuration and changes what you name.',
        parameters: {
          candidate_id: { type: 'string', required: true, description: 'The candidate that broke.' },
          diagnosis: { type: 'string', required: true, description: 'What went wrong, read off its signals.' },
          move: { type: 'string', required: true, description: 'The fix in one line, e.g. "batch 32 -> 8 after OOM".' },
          config: { type: 'object', additionalProperties: true, description: 'Only the fields the repair changes.' },
        },
        output: text,
        async execute(args) {
          try {
            const made = self.repair(args.candidate_id, { move: args.move, ...(args.config ? { config: args.config as Record<string, unknown> } : {}), diagnosis: args.diagnosis, actor, run })
            return `${made.id}  ${made.move} (repair of ${args.candidate_id})`
          } catch (e) { return `not accepted: ${(e as Error).message}` }
        },
      }),
      defineTool({
        name: 'companai_read_candidate',
        description: 'One candidate in full: its configuration, what it scored or how it ended, and every signal it produced in order. Read this before repairing anything.',
        parameters: { candidate_id: { type: 'string', required: true } },
        output: text,
        async execute(args) {
          const node = self.store.searchNodes.get(args.candidate_id)
          if (!node) return `not accepted: candidate ${args.candidate_id} not found`
          const repairs = repairDepth(self.nodes(node.tree_id), node)
          const lines = [
            `${node.move} — ${node.state}${node.score === undefined ? '' : ` at ${node.score}`}${node.abandoned_reason ? ` (${node.abandoned_reason})` : ''}`,
            `${node.origin}${node.diagnosis ? `: ${node.diagnosis}` : ''}${repairs ? `, repair ${repairs} of ${REPAIR_LIMIT}` : ''}`,
            `config ${JSON.stringify(node.config)}`,
            `cost ${JSON.stringify(node.cost)}`,
            ...(node.signals.length ? node.signals.map(s => `${s.kind}${s.at_step ? ` @ ${s.at_step}` : ''}${s.value === undefined ? '' : ` = ${s.value}`}${s.text ? `: ${s.text}` : ''}`) : ['no signals recorded']),
          ]
          return lines.join('\n')
        },
      }),
      defineTool({
        name: 'companai_read_search',
        description: 'The search so far: what each candidate scored and cost, what is still open, and whether the record is complete enough to learn from.',
        parameters: { search_id: { type: 'string', required: true } },
        output: text,
        async execute(args) {
          try {
            const s = self.summary(args.search_id)
            const nodes = self.nodes(args.search_id)
            const lines = [`${s.tree.question} — ${s.tree.objective.metric} (${s.tree.objective.direction}), ${s.tree.state}`, `best ${s.best ?? 'none yet'}, ${s.nodes} candidate(s), ${s.unsettled} still open`]
            const walk = (parentId: string | undefined, indent: string): void => {
              for (const n of childrenOf(nodes, parentId)) {
                lines.push(`${indent}${n.id}  ${n.move} — ${n.state}${n.score === undefined ? '' : ` ${n.score}`}${n.abandoned_reason ? ` (${n.abandoned_reason})` : ''}${n.origin === 'repair' ? ' [repair]' : ''}`)
                walk(n.id, `${indent}  `)
              }
            }
            walk(undefined, '')
            // Defects are shown to the searcher rather than kept for a later reader: the missing siblings can still
            // be written down while the search is open, and by the next stage nobody remembers what they were.
            for (const d of s.defects) {
              if (d.kind === 'only_child') lines.push(`incomplete: ${d.node_id} records one child, so nothing says what it was chosen over`)
              else if (d.kind === 'orphan') lines.push(`incomplete: ${d.node_id} names a parent ${d.parent_id} that is not here`)
              else if (d.kind === 'no_scores') lines.push('incomplete: nothing scored yet')
              else lines.push('incomplete: nothing settled yet')
            }
            return lines.join('\n')
          } catch (e) { return `not accepted: ${(e as Error).message}` }
        },
      }),
    ]
  }
}
