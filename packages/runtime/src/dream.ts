/**
 * Dream engine — the company reading its own `Search tree`s and rewriting how it spends a search budget.
 *
 * The cycle is Dream-RSI's, minus the part that writes code: harvest the trees since last time, replay candidate
 * policies over them, keep the one that would have done better, prove it on a live round, gate it. What makes it
 * affordable is that everything except the live round is arithmetic over rows — no model call, no evaluator, so
 * the expensive step is the one that decides rather than the one that searches.
 *
 * Nothing here judges a project's work and nothing here reads it. A policy is about order and stopping: how many
 * candidates to run at once, which to expand, when to give up on one, how many repairs a broken one gets. The
 * `dreamer` role is written to the same rule, and the tools below are the whole of what its steps are given.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AbandonRule, ExplorationPolicy, PolicyCode, canonicalJson, compareReplays, compareSemver, hasCompanyRole, newId, policyContexts, replay, replayDefects, sha256, treeCost, type DecisionRecord, type ProcessRun, type Proposal, type ReplayResult, type SearchTree } from '@companai/domain'
import { PolicyRefused, run as runInSandbox, sandboxStatus } from './sandbox.ts'
import type { Companai } from './core.ts'
import { ProcessError, type ProcessEngine } from './engine.ts'
import * as runctx from './runcontext.ts'
import type { DueAnswer } from './timetables.ts'

/** The policy every search runs under until the company has written itself a better one. */
export const BASELINE_POLICY = {
  policy_id: 'search',
  version: '1.0.0',
  title: 'Run everything that was proposed',
  rationale: 'The honest baseline: no candidate is dropped early, so every replay against it is measured against work that was actually finished.',
  fan_out: 4,
  max_depth: 4,
  repair_limit: 2,
  abandon: { rule: 'never' as const, margin: 0 },
  budget: {},
} satisfies Omit<ExplorationPolicy, 'id' | 'current' | 'created_by' | 'created_at'>

/** What a persona may change about a policy. The identity of the policy is not on this list. */
interface PolicyDraft {
  version: string
  title: string
  rationale: string
  fan_out: number
  max_depth: number
  repair_limit: number
  abandon: AbandonRule
  budget: ExplorationPolicy['budget']
  code?: PolicyCode
  expectation: string
  by: string
}

/** Where the stages that recorded a replayable search wait for the night's dream. */
const DREAM_DUE = 'dream.due'

/** One stage that recorded a replayable search: what the next dream cycle will read. */
export interface DreamDue {
  at: number; searches: string[]; settled: number; source: { run_id: string; process_id: string; stage_id: string; stage_run_id: string; decision_id: string }
  /** The cycle that took this mark on. A cycle that ended without running (withdrawn, closed) gives its marks back. */
  taken_by?: string
}

export class DreamEngine {
  engine!: ProcessEngine
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  /** The policy in force, seeded with the baseline the first time anybody asks. */
  current(policyId = BASELINE_POLICY.policy_id): ExplorationPolicy {
    const found = this.store.explorationPolicies.list({ policy_id: policyId, current: 1 })[0]
    if (found) return found
    return this.put({ ...BASELINE_POLICY, policy_id: policyId, created_by: 'system' })
  }

  versions(policyId: string): ExplorationPolicy[] {
    return this.store.explorationPolicies.list({ policy_id: policyId }).sort((a, b) => compareSemver(a.version, b.version))
  }

  /** Store a version and make it the current one. Older versions stay exactly as they were. */
  put(input: Omit<ExplorationPolicy, 'id' | 'current' | 'created_at'> & { created_at?: number }): ExplorationPolicy {
    const stored = this.store.explorationPolicies.put(ExplorationPolicy.parse({
      ...input,
      id: newId('pol'),
      current: true,
      created_at: input.created_at ?? Date.now(),
    }))
    for (const old of this.store.explorationPolicies.list({ policy_id: stored.policy_id, current: 1 })) {
      if (old.id !== stored.id) this.store.explorationPolicies.put({ ...old, current: false })
    }
    this.core.record('policy/adopted', stored.created_by, { policy_id: stored.policy_id, version: stored.version, fan_out: stored.fan_out, max_depth: stored.max_depth, repair_limit: stored.repair_limit, abandon: stored.abandon, rationale: stored.rationale }, { kind: 'policy', id: stored.id })
    return stored
  }

  /** Every tree with something settled in it: the trees a replay has anything to say about. */
  harvest(since?: number): SearchTree[] {
    return this.store.searchTrees.list()
      .filter(t => (since === undefined || t.updated_at >= since) && this.store.searchNodes.list({ tree_id: t.id }).some(n => n.state === 'scored' || n.state === 'abandoned' || n.state === 'failed'))
      .sort((a, b) => b.updated_at - a.updated_at)
  }

  /** Replay one policy over one tree. A policy written as code is asked first, in the sandbox, once per replay. */
  over(treeId: string, policy: ExplorationPolicy): ReplayResult {
    const tree = this.store.searchTrees.get(treeId)
    if (!tree) throw new Error(`search ${treeId} not found`)
    const nodes = this.store.searchNodes.list({ tree_id: treeId })
    if (!policy.code) return replay(nodes, tree.objective, policy)
    return replay(nodes, tree.objective, policy, { abandon: this.decide(policy.code, nodes, tree.objective, policy.abandon.at_step) })
  }

  /**
   * Which candidates a code policy stops, decided in one sandboxed child and checked for determinism.
   *
   * The check is the cheap half of ADR 0037: the same question is asked twice and the answers are hashed. A
   * policy whose decisions are not a function of its input cannot be compared against the incumbent at all,
   * because whatever made it look better was not the policy — and two identical runs cost two walks of a table.
   */
  decide(code: PolicyCode, nodes: Parameters<typeof policyContexts>[0], objective: Parameters<typeof policyContexts>[1], atStep: string | undefined): Set<string> {
    const status = sandboxStatus()
    if (!status.ok) throw new PolicyRefused(`no code policy runs on this machine: ${status.reason}`)
    if (sha256(code.source) !== code.hash) throw new PolicyRefused('the policy source does not match the hash it was stored under')
    const contexts = [...policyContexts(nodes, objective, atStep)].map(([id, context]) => ({ id, context }))
    const request = { language: code.language, source: code.source, contexts }
    const first = runInSandbox(request)
    const second = runInSandbox(request)
    if (canonicalJson(first) !== canonicalJson(second)) throw new PolicyRefused('the policy answered differently twice on the same input, so its decisions are not a function of the search')
    const stopped = new Set<string>()
    first.forEach((value, i) => { if (value) stopped.add(contexts[i]!.id) })
    return stopped
  }

  /**
   * Gate effect: the approved run's `proposed_policy` becomes the policy in force.
   *
   * It does not check the replay again. What a gate approved is a persona's case plus the live round beside it,
   * and re-deciding that here on the arithmetic alone would mean the jury's judgement counted for nothing when it
   * disagreed with a number that was never the whole argument.
   */
  applyPolicyEffect = (run: ProcessRun, decidedBy: string): void => {
    const draft = run.run_context.proposed_policy as PolicyDraft | undefined
    if (!draft) throw new ProcessError(`run ${run.id} approved without a proposed policy (call companai_propose_policy)`, 'BAD_STATE')
    const current = this.current()
    if (compareSemver(draft.version, current.version) <= 0) throw new ProcessError(`proposed policy ${draft.version} is not newer than the current ${current.version}`, 'BAD_STATE')
    this.put({
      policy_id: current.policy_id,
      version: draft.version,
      title: draft.title,
      rationale: `${draft.rationale} (approved by ${decidedBy}; expected: ${draft.expectation})`,
      fan_out: draft.fan_out,
      max_depth: draft.max_depth,
      repair_limit: draft.repair_limit,
      abandon: draft.abandon,
      budget: draft.budget,
      ...(draft.code ? { code: draft.code } : {}),
      created_by: draft.by,
    })
  }


  // -- when a cycle starts -------------------------------------------------------------------------

  /**
   * A stage closed. Mark a dream as due if — and only if — that stage actually recorded a search. The dream itself
   * is the `dream-cycle` process's nightly Occurrence (ADR 0042), whose Due check `searches-settled` reads these
   * marks: one cycle a night over everything settled since the last one, rather than one cycle per stage.
   *
   * The trigger is evidence rather than configuration, which is the whole design of it. Wiring this to every gate
   * would start a cycle after a feasibility memo, whose stage has nothing to replay and whose harvest would say
   * so at the cost of a run; wiring it to a list of process ids would go stale the first time somebody wrote a
   * new process that searches. What makes a stage worth dreaming about is that it left settled `Search node`s
   * behind, and that is a question the store can answer.
   *
   * Two refusals on top. A process may opt out (`dream: false`), which is how the dream cycle avoids dreaming
   * about its own shadow round. And a tree that cannot be replayed at all does not justify a dream: `only_child`
   * everywhere ranks every policy the same, so the finding is about how searches are recorded, and it belongs in
   * the next `harvest` rather than in a run of its own. A cycle already open is the timetable's overlap rule: the
   * mark waits for the night after.
   */
  onStageClosed(p: Proposal, rec: DecisionRecord): DreamDue | undefined {
    if (!this.core.config.dream.auto) return undefined
    const run = this.store.runs.get(p.run_id)
    if (!run) return undefined
    const source = this.store.processes.get(p.process_id, run.process_version)
    if (source && (!source.dream || hasCompanyRole(source, 'dream_cycle'))) return undefined

    // The gate names the stage, not the attempt, so the attempt is the latest stage run of that stage — which is
    // the one that just reached this gate.
    const stageRun = this.store.stageRuns.list({ run_id: run.id, stage_id: p.stage_id }).sort((a, b) => b.started_at - a.started_at)[0]
    if (!stageRun) return undefined
    const settled = this.store.searchNodes.list({ stage_run_id: stageRun.id })
      .filter(n => n.state === 'scored' || n.state === 'abandoned' || n.state === 'failed')
    if (!settled.length) return undefined

    const trees = [...new Set(settled.map(n => n.tree_id))]
    const replayable = trees.filter(id => !replayDefects(this.store.searchNodes.list({ tree_id: id })).length)
    if (!replayable.length) {
      this.core.record('policy/cycle-skipped', 'system', { source_run_id: run.id, stage_id: p.stage_id, trees, reason: 'no tree from this stage can be replayed' }, { kind: 'run', id: run.id })
      return undefined
    }

    const due: DreamDue = { at: Date.now(), searches: replayable, settled: settled.length, source: { run_id: run.id, process_id: p.process_id, stage_id: p.stage_id, stage_run_id: stageRun.id, decision_id: rec.id } }
    this.core.store.kvSet(DREAM_DUE, [...this.marks(), due])
    this.core.record('policy/cycle-due', 'system', { source_run_id: run.id, stage_id: p.stage_id, searches: replayable, settled: settled.length }, { kind: 'run', id: run.id })
    return due
  }

  /**
   * Every mark still kept: the ones no cycle has taken on, and the ones a cycle took on and has not finished. A mark
   * whose cycle completed is dropped here, so the list holds only what may still matter.
   */
  private marks(): DreamDue[] {
    return (this.core.store.kvGet<DreamDue[]>(DREAM_DUE) ?? []).filter(d => !d.taken_by || this.store.runs.get(d.taken_by)?.state !== 'completed')
  }

  /**
   * Stages that recorded a replayable search and that no living cycle has taken on: never taken, or taken by a cycle
   * that ended without running — withdrawn because the company was never idle, or closed by a person.
   */
  pending(): DreamDue[] {
    return this.marks().filter(d => !d.taken_by || ['aborted', undefined].includes(this.store.runs.get(d.taken_by)?.state))
  }

  /**
   * The `searches-settled` Due check: a dream is due when a stage recorded a replayable search since the last one.
   * The cycle hangs off the latest of those stages, as a single-stage cycle always did, and lists all of them.
   */
  dueCheck(): DueAnswer | null {
    const due = this.pending()
    if (!due.length) return null
    const searches = [...new Set(due.flatMap(d => d.searches))]
    const settled = due.reduce((n, d) => n + d.settled, 0)
    const stages = due.map(d => `${d.source.process_id}/${d.source.stage_id}`)
    return {
      brief: `${due.length === 1 ? `The ${due[0]!.source.stage_id} stage of ${due[0]!.source.process_id}` : `${due.length} stages (${[...new Set(stages)].join(', ')})`} recorded ${settled} settled candidate(s) across ${searches.length} search(es). Read what the budget bought.`,
      run_context: { searches, source: due[due.length - 1]!.source, sources: due.map(d => d.source) },
      // Only the marks this cycle took on: a stage that closes while the run is being created waits for the next night.
      // They are taken, not deleted, so a cycle that never runs gives them back to the next night's check.
      consume: run => {
        const taken = new Set(due.map(d => `${d.source.stage_run_id}:${d.at}`))
        this.core.store.kvSet(DREAM_DUE, this.marks().map(d => taken.has(`${d.source.stage_run_id}:${d.at}`) ? { ...d, taken_by: run.id } : d))
        this.core.record('policy/cycle-started', 'system', { cycle_run_id: run.id, searches, settled, sources: due.map(d => d.source.run_id) }, { kind: 'run', id: run.id })
      },
    }
  }

  // -- step tools ----------------------------------------------------------------------------------

  tools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const text = { schema: { type: 'string' as const }, render: (_a: unknown, v: string) => [{ type: 'text' as const, text: v }] }
    const knobs = {
      fan_out: { type: 'number' as const, description: 'How many of a parent\'s recorded candidates to expand.' },
      max_depth: { type: 'number' as const },
      repair_limit: { type: 'number' as const },
      abandon_rule: { type: 'string' as const, description: 'never | below_sibling_median | below_best' },
      abandon_at_step: { type: 'string' as const, description: 'The signal to judge on, e.g. "epoch 5". Required by both comparing rules.' },
      abandon_margin: { type: 'number' as const, description: 'How far below the comparison a candidate must be, in the objective\'s units.' },
      budget_evaluations: { type: 'number' as const },
      budget_gpu_ms: { type: 'number' as const },
    }
    const codeArgs = {
      language: { type: 'string' as const, description: 'cel | javascript, or none to go back to the knobs. Omit it to keep whatever the policy in force uses.' },
      source: { type: 'string' as const, description: 'A CEL expression, or a JavaScript function body over `context` that returns a boolean. True stops the candidate.' },
    }
    /**
     * The code this policy should carry: what the caller named, or the incumbent's where they named nothing.
     *
     * Inheriting matters as much here as it does for the knobs, and for a sharper reason: a knobs-only proposal
     * against a code incumbent used to be *replayed* with the code — because the replay draft spread the
     * incumbent — and *adopted* without it. The persona's evidence and the adopted policy were then two
     * different policies. `language: none` is how a policy goes back to the knobs, deliberately and in writing.
     */
    const codeFrom = (args: Record<string, unknown>): PolicyCode | undefined | string => {
      const language = args.language as string | undefined
      const source = args.source as string | undefined
      if (language === 'none') return undefined
      if (!language && !source) return self.current().code
      if (!language || !source) return 'not accepted: a code policy needs both language and source'
      if (language !== 'cel' && language !== 'javascript') return 'not accepted: language must be cel, javascript or none'
      return PolicyCode.parse({ language, source, hash: sha256(source) })
    }
    /** A candidate policy built from the incumbent plus whatever the caller named. Absent knobs keep their current values. */
    const draftFrom = (args: Record<string, unknown>): ExplorationPolicy | string => {
      const base = self.current()
      const rule = (args.abandon_rule as string | undefined) ?? base.abandon.rule
      if (!['never', 'below_sibling_median', 'below_best'].includes(rule)) return 'not accepted: abandon_rule must be never, below_sibling_median or below_best'
      const atStep = (args.abandon_at_step as string | undefined) ?? base.abandon.at_step
      if (rule !== 'never' && !atStep) return 'not accepted: a comparing rule needs abandon_at_step'
      return ExplorationPolicy.parse({
        ...base,
        id: 'pol_draft',
        fan_out: (args.fan_out as number | undefined) ?? base.fan_out,
        max_depth: (args.max_depth as number | undefined) ?? base.max_depth,
        repair_limit: (args.repair_limit as number | undefined) ?? base.repair_limit,
        abandon: { rule, ...(atStep ? { at_step: atStep } : {}), margin: (args.abandon_margin as number | undefined) ?? base.abandon.margin },
        // Spread the incumbent's budget first: this used to be rebuilt from the arguments alone, so a replay of
        // a fan_out change ran unbudgeted against a budgeted incumbent and credited fan_out with the difference.
        budget: {
          ...base.budget,
          ...(args.budget_evaluations === undefined ? {} : { evaluations: args.budget_evaluations as number }),
          ...(args.budget_gpu_ms === undefined ? {} : { gpu_ms: args.budget_gpu_ms as number }),
        },
      })
    }
    const describe = (r: ReplayResult): string =>
      `best ${r.best ?? 'none'}, ${r.cost.evaluations} evaluation(s)${r.cost.gpu_ms === undefined ? '' : `, ${Math.round(r.cost.gpu_ms / 60_000)} GPU-minutes`}, ${r.expanded} run, ${r.abandoned} stopped early, ${r.skipped} never touched`

    return [
      defineTool({
        name: 'companai_list_searches',
        description: 'The searches with something settled in them: what each was for, how many candidates it holds, what it cost, and whether its record supports a replay at all.',
        parameters: { since_days: { type: 'number', description: 'Only searches touched in this many days. Omit for all of them.' } },
        output: text,
        async execute(args) {
          const since = args.since_days === undefined ? undefined : Date.now() - args.since_days * 86_400_000
          const trees = self.harvest(since)
          if (!trees.length) return 'no searches with settled candidates'
          return trees.map(t => {
            const nodes = self.store.searchNodes.list({ tree_id: t.id })
            const cost = treeCost(nodes)
            const defects = replayDefects(nodes)
            return `${t.id}  ${t.question} — ${t.objective.metric} (${t.objective.direction}), ${nodes.length} candidate(s), ${cost.evaluations} evaluation(s)${cost.gpu_ms === undefined ? '' : `, ${Math.round(cost.gpu_ms / 60_000)} GPU-minutes`}${defects.length ? `; not replayable: ${defects.map(d => d.kind).join(', ')}` : ''}`
          }).join('\n')
        },
      }),
      defineTool({
        name: 'companai_replay_policy',
        description: 'Walk a policy over a recorded search and report what it would have reached and paid, next to the policy in force. Costs nothing: no model runs and no candidate is evaluated again. Name only the knobs you are changing, or give `language` and `source` to try a policy written as code.',
        parameters: { search_id: { type: 'string', required: true }, ...knobs, ...codeArgs },
        output: text,
        async execute(args) {
          const candidate = draftFrom(args as Record<string, unknown>)
          if (typeof candidate === 'string') return candidate
          const code = codeFrom(args as Record<string, unknown>)
          if (typeof code === 'string') return code
          try {
            const incumbent = self.current()
            const was = self.over(args.search_id, incumbent)
            const now = self.over(args.search_id, code ? { ...candidate, code } : { ...candidate, code: undefined })
            const tree = self.store.searchTrees.get(args.search_id)!
            const verdict = compareReplays(was, now, tree.objective)
            const lines = [
              `incumbent ${incumbent.version}: ${describe(was)}`,
              `candidate:  ${describe(now)}`,
              `${verdict.verdict}: ${verdict.reason}`,
            ]
            // The caveats decide how much of the saving is real, so they are never left for a reader to go and find.
            for (const c of now.caveats) {
              if (c.kind === 'unpriced_stop') lines.push(`conservative: ${c.node_id} was stopped at ${c.at_step}, but nothing recorded what it had spent by then, so it is charged in full`)
              else if (c.kind === 'no_signal_at_step') lines.push(`${c.node_id} measured nothing at ${c.at_step}, so this rule never judged it`)
              else lines.push(`stopped early: the ${c.on} budget ran out`)
            }
            return lines.join('\n')
          } catch (e) { return `${e instanceof PolicyRefused ? 'policy refused' : 'not accepted'}: ${(e as Error).message}` }
        },
      }),
      defineTool({
        name: 'companai_read_policy',
        description: 'The exploration policy in force, and the versions before it.',
        parameters: {},
        output: text,
        async execute() {
          const cur = self.current()
          const history = self.versions(cur.policy_id).filter(p => p.id !== cur.id)
          return [
            `${cur.policy_id}@${cur.version} — ${cur.title}`,
            `fan_out ${cur.fan_out}, max_depth ${cur.max_depth}, repair_limit ${cur.repair_limit}, abandon ${cur.abandon.rule}${cur.abandon.at_step ? ` at ${cur.abandon.at_step}` : ''}${cur.abandon.margin ? ` margin ${cur.abandon.margin}` : ''}`,
            ...(cur.code ? [`${cur.code.language} policy ${cur.code.hash.slice(0, 12)}:`, cur.code.source] : []),
            cur.rationale,
            ...(history.length ? ['', 'before it:', ...history.map(p => `  ${p.version} — ${p.title}`)] : []),
          ].join('\n')
        },
      }),
      defineTool({
        name: 'companai_propose_policy',
        description: 'Submit the policy this run proposes. It becomes the policy in force when the gate approves, and not before. Say in `expectation` what you expect the live round to show and what would make you wrong — a policy is fitted to the searches it was written from, and that sentence is how anyone later tells a finding from a coincidence.',
        parameters: {
          version: { type: 'string', required: true, description: 'semver, higher than the current one' },
          ...codeArgs,
          title: { type: 'string', required: true },
          rationale: { type: 'string', required: true, description: 'The waste this was written against, in numbers off the replays.' },
          expectation: { type: 'string', required: true },
          ...knobs,
        },
        output: text,
        async execute(args) {
          if (!/^\d+\.\d+\.\d+$/.test(args.version)) return 'not accepted: version must be semver'
          const current = self.current()
          if (compareSemver(args.version, current.version) <= 0) return `not accepted: version must be higher than the current ${current.version}`
          const candidate = draftFrom(args as Record<string, unknown>)
          if (typeof candidate === 'string') return candidate
          const code = codeFrom(args as Record<string, unknown>)
          if (typeof code === 'string') return code
          const same = candidate.fan_out === current.fan_out && candidate.max_depth === current.max_depth && candidate.repair_limit === current.repair_limit
            && candidate.abandon.rule === current.abandon.rule && candidate.abandon.at_step === current.abandon.at_step && candidate.abandon.margin === current.abandon.margin
            && (code?.hash ?? null) === (current.code?.hash ?? null)
            && canonicalJson(candidate.budget) === canonicalJson(current.budget)
          if (same) return 'not accepted: this is the policy already in force; a version that changes nothing is not a proposal'
          if (code) {
            const status = sandboxStatus()
            if (!status.ok) return `not accepted: no code policy runs on this machine (${status.reason}); propose it where the sandbox runs, or propose the knobs instead`
          }
          const draft: PolicyDraft = {
            version: args.version, title: args.title, rationale: args.rationale, expectation: args.expectation,
            fan_out: candidate.fan_out, max_depth: candidate.max_depth, repair_limit: candidate.repair_limit,
            abandon: candidate.abandon, budget: candidate.budget, ...(code ? { code } : {}), by: actor,
          }
          runctx.patch(self.store, run.id, { proposed_policy: draft })
          self.core.record('policy/proposed', actor, { run_id: run.id, version: args.version, title: args.title, fan_out: draft.fan_out, max_depth: draft.max_depth, repair_limit: draft.repair_limit, abandon: draft.abandon }, { kind: 'run', id: run.id })
          return `policy ${args.version} recorded; it becomes current when the gate approves`
        },
      }),
    ]
  }
}
