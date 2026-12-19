/**
 * Memory engine — reflections at gates, the psychiatrist's reviews, and human control over memories.
 *
 * Nothing here decides on its own what to remember: it starts company processes and gives their steps tools.
 * - After a gate decision (`DecisionChain.settle`) `reflectOnGate` starts a `reflection` run for the stage's
 *   participants and the decider — except for gates of `reflection` and `memory-review` themselves (cycle guard).
 *   Reflection steps use `companai_remember`, `companai_nominate_global_memory`, `companai_propose_process_change`.
 * - The `memory-review` process's Timetable starts a review per active project (ADR 0042); its Due check
 *   `memories-due` (`dueCheck`) says whether a cohort holds many or stale memories, and the run waits for an idle
 *   company like any housekeeping; `scheduleIfIdle` (timer) starts deferred housekeeping in the free lanes. The
 *   psychiatrist curates with `companai_list_memories` / `companai_memory_action`; the `promote_memories` effect
 *   promotes the candidates the jury (psychiatrist) approved to global scope.
 * - Retired memories are archived (status `retired`), never deleted; every change is an audit event.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { bestScore, parseProcessYaml, compareSemver, serializeProcessYaml, treeCost, type DecisionRecord, type ProcessRun, type Proposal, hasCompanyRole } from '@companai/domain'
import type { KnowledgeItem } from '@companai/store'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { ProcessError } from './engine.ts'
import type { DueAnswer } from './timetables.ts'
import * as runctx from './runcontext.ts'
import * as read from './readmodels.ts'

type ReflectionSource = { run_id?: string; stage_id?: string; proposal_id?: string; decision_id?: string; outcome?: string; decided_by?: string }
/** The gate decision a reflection run is about. */
const sourceOf = (r: ProcessRun): ReflectionSource | undefined => (r.run_context as { source?: ReflectionSource }).source
/** Decisions a reflection took over from the queued reflections it replaced. */
const earlierOf = (r: ProcessRun): string[] => { const e = (r.run_context as { earlier_decisions?: unknown }).earlier_decisions; return Array.isArray(e) ? e.map(String) : [] }

/** How many memories one curate turn is shown and asked to decide. */
const REVIEW_BATCH = 25


export class MemoryEngine {
  engine!: ProcessEngine
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  // -- reflection ---------------------------------------------------------------------------------
  /** Start the reflection process for a decided gate. Company processes reflect too, except reflection/memory-review. */
  reflectOnGate(p: Proposal, rec: DecisionRecord): ProcessRun | undefined {
    const run = this.store.runs.get(p.run_id)
    if (!run) return undefined
    // Processes declare `reflect: false` (housekeeping: the reflection itself, memory review, question triage).
    const sourceProc = this.store.processes.get(p.process_id, run.process_version)
    if (sourceProc && !sourceProc.reflect) {
      if (!hasCompanyRole(sourceProc, 'reflection')) this.core.record('memory/reflection-skipped', 'system', { source_run_id: run.id, stage_id: p.stage_id, proposal_id: p.id, reason: `process ${p.process_id} does not reflect` }, { kind: 'run', id: run.id })
      return undefined
    }
    const stageRuns = this.store.stageRuns.list({ run_id: run.id, stage_id: p.stage_id })
    const steps = stageRuns.flatMap(sr => this.store.stepRuns.list({ stage_run_id: sr.id }))
    // Personas only: a gate a person decided as `human:you` put "human" into the fan-out, and three resumes of
    // every such reflection failed on "Unknown role human".
    const participants = [...new Set([...steps.map(s => s.actor), ...(rec.decided_by.includes(':') ? [rec.decided_by] : [])])].filter(a => a.includes(':') && !a.startsWith('human') && !a.startsWith('policy:'))
    if (!participants.length) return undefined
    const artefacts = this.store.artefacts.list({ run_id: run.id, stage_id: p.stage_id }).filter(a => !a.meeting_id && a.step_id !== 'reflection')
    // Cheap, short, clean, approved stages are not worth a reflection; medium ones get a short one.
    const cfg = this.core.config.memory
    const cost = stageRuns.reduce((a, sr) => a + sr.cost_usd, 0)
    const minutes = stageRuns.reduce((a, sr) => a + ((sr.ended_at ?? Date.now()) - sr.started_at), 0) / 60_000
    const clean = steps.every(st => st.state === 'done') && (rec.outcome === 'approved' || rec.outcome === 'auto_approved')
    const trivial = clean && steps.length <= 1 && cost < cfg.reflectMinCostUsd && minutes < 15
    if (trivial) {
      this.core.record('memory/reflection-skipped', 'system', { source_run_id: run.id, stage_id: p.stage_id, proposal_id: p.id, reason: `trivial stage: ${steps.length} step, $${cost.toFixed(3)}, ${minutes.toFixed(1)} min, approved without errors`, participants }, { kind: 'run', id: run.id })
      return undefined
    }
    // One reflection per stage. A stage that is blocked, reworked and decided again queued a reflection at every
    // decision, and the idle scheduler starts the oldest first: on the box 21 of 97 reflections in a week reflected on
    // a decision a newer one had already replaced, with a brief written before the newer artefacts existed. A
    // reflection still waiting for its lane is withdrawn here, and what it would have reflected on moves into this one.
    const reflectionProcessId = this.engine.companyProcessId('reflection')
    const superseded = this.engine.deferredRuns()
      .filter(r => r.process_id === reflectionProcessId && sourceOf(r)?.run_id === run.id && sourceOf(r)?.stage_id === p.stage_id)
      .sort((a, b) => a.created_at - b.created_at)
    const earlier = superseded.flatMap(r => [...earlierOf(r), this.decisionLine(r)])
    const mode: 'short' | 'full' = !earlier.length && clean && cost < cfg.reflectShortCostUsd && steps.length <= 2 ? 'short' : 'full'
    const jury = p.jury ? p.jury.votes.map(v => `- ${v.role}: ${v.vote} — ${v.rationale.slice(0, 200)}`).join('\n') : '(no jury)'
    const brief = [
      mode === 'short' ? '**Short reflection:** this stage was small and went through cleanly. Three sentences at most, zero or one memory, publish one short note.' : '',
      `# Reflection on the gate after stage \`${p.stage_id}\` of ${p.process_id} (run ${run.id})`, '',
      `**Decision:** ${rec.outcome} by ${rec.decided_by} — ${rec.reason}`, '',
      '## What was done in the stage',
      ...steps.map(s => `- step \`${s.step_id}\` by ${s.actor}: ${s.state}${s.error ? ` (${s.error})` : ''} — ${s.summary?.slice(0, 300) ?? 'no summary'} · $${s.cost_usd.toFixed(3)}`),
      '', '## Artefacts', ...(artefacts.length ? artefacts.map(a => `- \`${a.id}\` ${a.title} [${a.kind}] by ${a.created_by}`) : ['- none']),
      '', '## Jury', jury,
      ...(earlier.length ? ['', '## Earlier decisions on this stage', 'The reflections queued for these decisions were withdrawn before they started; this one covers them too.', ...earlier] : []),
      '', ...this.searchSection(run.id, p.stage_id),
      '', Array.isArray(p.payload.open_questions) && (p.payload.open_questions as unknown[]).length ? `## Open questions to the human\n${(p.payload.open_questions as unknown[]).map(q => `- ${typeof q === 'string' ? q : JSON.stringify(q)}`).join('\n')}` : '',
    ].join('\n')
    // Created at the gate, executed when the company is idle: reflection must not take a persona's lock ahead of real work.
    const reflection = this.engine.createRun({
      process_id: this.engine.companyProcessId('reflection'), initiator: 'system', deferred: true, ...(run.project_id ? { project_id: run.project_id } : {}),
      run_context: { topic: brief, participants, mode, source: { run_id: run.id, process_id: p.process_id, stage_id: p.stage_id, proposal_id: p.id, decision_id: rec.id, outcome: rec.outcome, decided_by: rec.decided_by }, ...(earlier.length ? { earlier_decisions: earlier } : {}) },
    })
    for (const r of superseded) this.engine.withdrawDeferred(r.id, `superseded by ${reflection.id}, the reflection on a newer decision at stage ${p.stage_id} of ${run.id}`)
    this.core.record('memory/reflection-started', 'system', { reflection_run_id: reflection.id, source_run_id: run.id, stage_id: p.stage_id, proposal_id: p.id, participants, mode, stage_cost_usd: cost }, { kind: 'run', id: run.id })
    return reflection
  }

  /** One line for the decision a queued reflection was about: outcome, who decided, why, and how the jury voted. */
  private decisionLine(r: ProcessRun): string {
    const src = sourceOf(r) ?? {}
    const rec = src.decision_id ? this.store.decisions.list({ run_id: String(src.run_id) }).find(d => d.id === src.decision_id) : undefined
    const prop = src.proposal_id ? this.store.proposals.get(String(src.proposal_id)) : undefined
    const votes = prop?.jury ? prop.jury.votes.map(v => `${v.role}: ${v.vote} — ${v.rationale.slice(0, 200)}`).join('; ') : ''
    return `- ${src.outcome ?? 'decided'} by ${src.decided_by ?? 'unknown'}${rec?.reason ? ` — ${rec.reason.slice(0, 300)}` : ''}${votes ? ` (jury: ${votes})` : ''}`
  }

  /**
   * What the stage's search tried, for the reflection to read.
   *
   * A reflection used to see the stage's steps, its artefacts and the jury — what happened — and nothing about what
   * else was on the table. A persona then wrote down impressions, because impressions were all it had. The tree
   * holds the rest: the candidates that lost, what they scored, and what they cost, which is what turns "we should
   * try smaller inputs next time" into "configs above 1280px never repaid their GPU-minutes on this dataset".
   *
   * The losers are the point, so they are listed beside the winner rather than summarised away — a search that
   * reports only its winner makes every policy look free (ADR 0036). Nothing is invented where there is no tree:
   * a stage that searched nothing contributes no section at all.
   */
  private searchSection(runId: string, stageId: string): string[] {
    // A tree belongs to the run, not to one stage — a search spans the stages that pursue it. Where its nodes name
    // the steps they were proposed from, the ones from this stage are what the reflection is about; where they do
    // not, the run's trees are shown as they are rather than guessed at.
    const stepRunIds = new Set(this.store.stageRuns.list({ run_id: runId, stage_id: stageId }).flatMap(sr => this.store.stepRuns.list({ stage_run_id: sr.id }).map(st => st.id)))
    const trees = this.store.searchTrees.list({ run_id: runId }).filter(t => {
      const nodes = this.store.searchNodes.list({ tree_id: t.id })
      const placed = nodes.filter(n => n.step_run_id !== undefined)
      return placed.length ? placed.some(n => stepRunIds.has(n.step_run_id!)) : nodes.length > 0
    })
    if (!trees.length) return []
    const out: string[] = ['## What the search tried']
    for (const tree of trees) {
      const nodes = this.store.searchNodes.list({ tree_id: tree.id })
      if (!nodes.length) continue
      const best = bestScore(nodes, tree.objective)
      const spent = treeCost(nodes)
      const settled = nodes.filter(n => n.state === 'scored')
      const dropped = nodes.filter(n => n.state === 'abandoned')
      const broke = nodes.filter(n => n.state === 'failed')
      const score = (n: { score?: number | undefined }) => n.score === undefined ? 'no score' : `${tree.objective.metric} ${n.score}`
      const cost = (c: { gpu_ms?: number | undefined; wall_ms: number; evaluations: number }) => `${c.gpu_ms !== undefined ? `${Math.round(c.gpu_ms / 60_000)} GPU-min` : `${Math.round(c.wall_ms / 60_000)} min`}, ${c.evaluations} evaluation(s)`
      out.push(
        '', `### ${tree.question}`,
        `Objective: ${tree.objective.metric} (${tree.objective.direction}${tree.objective.floor !== undefined ? `, floor ${tree.objective.floor}` : ''}). ` +
        `${nodes.length} candidate(s): ${settled.length} scored, ${dropped.length} abandoned, ${broke.length} failed. ` +
        `Best ${best === undefined ? 'none yet' : best}. Spent ${cost(spent)}.`,
        '',
        'What was tried, including what was not kept — an abandoned branch is a decision the search made, and what',
        'it cost is what says whether the decision was a good one:',
        ...nodes.map(n => `- [${n.state}] \`${n.move}\` — ${score(n)}, ${cost(n.cost)}${n.abandoned_reason ? ` · stopped: ${n.abandoned_reason}` : ''}${n.diagnosis ? ` · repaired: ${n.diagnosis}` : ''}`),
      )
      const signals = nodes.flatMap(n => n.signals.map(sig => ({ move: n.move, sig })))
      if (signals.length) {
        out.push('', 'What the runs said before they finished (this is gone once the score exists):',
          ...signals.slice(-12).map(({ move, sig }) => `- \`${move}\`: ${sig.kind}${sig.at_step !== undefined ? ` at step ${sig.at_step}` : ''}${sig.value !== undefined ? ` = ${sig.value}` : ''}${sig.text ? ` — ${sig.text.slice(0, 200)}` : ''}`))
      }
    }
    out.push('', 'A lesson from this is about the shape of the search — which moves paid for themselves and which did',
      'not — and it is worth writing down only where the numbers above support it. Do not turn an impression into a',
      'memory because the table is there.')
    return out
  }

  /** Tools for reflection steps (in addition to the regular step tools). */
  reflectionTools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const tools: ToolDefinition[] = [
      defineTool({
        name: 'companai_nominate_global_memory',
        description: 'Flag one of your memories as a candidate for a company-wide (global) lesson. The psychiatrist decides on promotion in the next memory review.',
        parameters: { memory_id: { type: 'string', required: true }, rationale: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const m = self.store.knowledge.get(args.memory_id)
          if (!m) return `memory ${args.memory_id} not found`
          self.store.knowledge.save({ ...m, tags: [...new Set([...m.tags, 'global_candidate'])], origin: { ...m.origin, nominated_by: actor, nomination: args.rationale } })
          self.core.record('memory/nominated-global', actor, { memory_id: m.id, title: m.title, rationale: args.rationale, run_id: run.id }, { kind: 'persona', id: actor })
          return `nominated ${m.id}; the psychiatrist gates the promotion`
        },
      }),
      defineTool({
        name: 'companai_propose_process_change',
        description: 'When the process definition itself caused the problem: start the process-change company process (management drafts the new version, the chairman gates it).',
        parameters: { process_id: { type: 'string', required: true }, rationale: { type: 'string', required: true }, change: { type: 'string', required: true, description: 'What must change (stages, steps, gates, requirements) and why.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          try {
            const change = self.proposeProcessChange({ process_id: args.process_id, requested_by: actor, rationale: args.rationale, change: args.change, ...(run.project_id ? { project_id: run.project_id } : {}), source_run_id: run.id })
            return `process-change run ${change.id} started for ${args.process_id}`
          } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
    ]
    // A process change costs a run of its own and lengthens every later turn that reads the definition. Unless the
    // company is configured to let personas start one, the tool is not offered: a person asks for changes.
    return this.core.config.processChanges.fromPersonas ? tools : tools.filter(t => t.name !== 'companai_propose_process_change')
  }

  /** Why a proposed definition is too large to install, or undefined when it fits `processChanges.maxDefinitionChars`. */
  private definitionTooLarge(yaml: string): string | undefined {
    const max = this.core.config.processChanges.maxDefinitionChars
    return max > 0 && yaml.length > max ? `the definition is ${yaml.length} characters, above the limit of ${max}: shorten it (remove clauses rather than add them) and submit again` : undefined
  }

  /** Start the `process-change` company process. */
  proposeProcessChange(input: { process_id: string; requested_by: string; rationale: string; change: string; project_id?: string; source_run_id?: string }): ProcessRun {
    const proc = this.engine.process(input.process_id)
    const brief = [`# Process change requested for \`${proc.id}\` (current version ${proc.version})`, '', `**Requested by:** ${input.requested_by}`, `**Rationale:** ${input.rationale}`, '', '## Requested change', input.change, '', `Read the current definition with companai_read_process("${proc.id}") and submit the full new YAML with companai_propose_process_version.`].join('\n')
    const run = this.engine.createRun({ process_id: this.engine.companyProcessId('process_change'), initiator: input.requested_by, ...(input.project_id ? { project_id: input.project_id } : {}), run_context: { topic: brief, target_process_id: proc.id, base_version: proc.version, source_run_id: input.source_run_id ?? null } })
    this.core.record('process/change-requested', input.requested_by, { run_id: run.id, process_id: proc.id, base_version: proc.version, rationale: input.rationale, change: input.change, source_run_id: input.source_run_id ?? null }, { kind: 'run', id: run.id })
    return run
  }

  /** Tools for the process-change draft stage. */
  processChangeTools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    return [
      defineTool({
        name: 'companai_read_process',
        description: 'Read the current YAML of a process definition.',
        parameters: { process_id: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) { try { return serializeProcessYaml(self.engine.process(args.process_id)) } catch (error) { return error instanceof Error ? error.message : String(error) } },
      }),
      defineTool({
        name: 'companai_propose_process_version',
        description: 'Submit the complete new YAML of the process (validated; version must be higher than the current one). Stored when the chairman approves the gate.',
        parameters: { yaml: { type: 'string', required: true }, summary: { type: 'string', required: true, description: 'One paragraph: what changed.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const tooLarge = self.definitionTooLarge(args.yaml)
          if (tooLarge) return `not accepted: ${tooLarge}`
          let proc
          try { proc = parseProcessYaml(args.yaml) } catch (error) { return `not accepted: ${error instanceof Error ? error.message : String(error)}` }
          const target = run.run_context.target_process_id as string | undefined
          if (target && proc.id !== target) return `not accepted: the YAML defines ${proc.id}, this run changes ${target}`
          const current = self.engine.process(proc.id)
          if (compareSemver(proc.version, current.version) <= 0) return `not accepted: version ${proc.version} must be higher than the current ${current.version}`
          runctx.patch(self.store, run.id, { proposed_process: { yaml: args.yaml, summary: args.summary, process_id: proc.id, version: proc.version, by: actor } })
          self.core.record('process/version-proposed', actor, { run_id: run.id, process_id: proc.id, version: proc.version, summary: args.summary }, { kind: 'run', id: run.id })
          return `version ${proc.version} of ${proc.id} recorded; it is stored when the gate approves`
        },
      }),
    ]
  }

  /** Gate effect for process-change. */
  applyProcessVersionEffect = (run: ProcessRun, decidedBy: string): void => {
    const proposed = run.run_context.proposed_process as { yaml: string; summary: string; process_id: string; version: string } | undefined
    if (!proposed) throw new ProcessError(`run ${run.id} approved without a proposed process version`, 'BAD_STATE')
    const tooLarge = this.definitionTooLarge(proposed.yaml)
    if (tooLarge) throw new ProcessError(`run ${run.id}: ${tooLarge}`, 'BAD_STATE')
    const proc = parseProcessYaml(proposed.yaml)
    this.store.processes.put(proc, undefined, proposed.yaml)
    this.core.record('process/definition-changed', decidedBy, { run_id: run.id, process_id: proc.id, version: proc.version, summary: proposed.summary }, { kind: 'process', id: proc.id })
  }

  // -- psychiatrist review -------------------------------------------------------------------------
  /** Cohort memories the psychiatrist reviews together: personal memories of the project's personas, role pools, project scope. */
  cohortMemories(projectId: string): KnowledgeItem[] {
    const personas = this.core.specialists.listInstances({ project_id: projectId })
    const roles = [...new Set(personas.map(p => p.role))]
    const items = [
      ...personas.flatMap(p => this.store.knowledge.list({ scopes: [{ scope: 'instance', owner: p.id }] }, 500)),
      ...roles.flatMap(r => this.store.knowledge.list({ scopes: [{ scope: 'shared', owner: r }] }, 500)),
      ...this.store.knowledge.list({ scopes: [{ scope: 'project' }], project_id: projectId }, 500),
    ]
    return items.filter((it, i, arr) => arr.findIndex(x => x.id === it.id) === i)
  }

  /** Projects whose cohort is due for a review: too many memories on one persona, or memories older than the stale threshold never reviewed. */
  due(): { project_id: string; reasons: string[] }[] {
    const cfg = this.core.config.memory
    const out = new Map<string, string[]>()
    const staleBefore = Date.now() - cfg.staleDays * 86400_000
    const stats = new Map(this.store.knowledge.ownerStats(staleBefore).map(s => [s.owner, s]))
    for (const p of this.core.specialists.listInstances()) {
      const s = stats.get(p.id)
      if (!s) continue
      const reasons: string[] = []
      if (s.total > cfg.reviewThreshold) reasons.push(`${p.id} holds ${s.total} memories (> ${cfg.reviewThreshold}); bring it to ${cfg.reviewTarget} or fewer`)
      if (s.stale) reasons.push(`${p.id} has ${s.stale} memories not reviewed for ${cfg.staleDays} days`)
      if (reasons.length) out.set(p.project_id, [...(out.get(p.project_id) ?? []), ...reasons])
    }
    return [...out].map(([project_id, reasons]) => ({ project_id, reasons }))
  }

  private reviewActive(projectId: string): boolean {
    return this.store.runs.list({ process_id: this.engine.companyProcessId('memory_review'), project_id: projectId }).some(r => !['completed', 'aborted', 'failed'].includes(r.state))
  }

  /**
   * Called on the timer: start deferred housekeeping while the company has room for it — reflections, and the
   * Occurrences of timetables that wait for an idle company (memory review, the dream cycle).
   * "Idle" used to mean no stage-execution job anywhere — and every reflection is itself one, so with two project
   * runs looping day and night the box grew 89 reflections that never started. Project work is what makes the
   * company busy; housekeeping runs beside it, a few at a time.
   */
  async scheduleIfIdle(): Promise<ProcessRun | undefined> {
    // A draining company is not idle. Starting a deferred run takes its mark off before the engine refuses to
    // execute it, and a run with no mark and no job is one the lanes no longer count.
    if (this.core.draining) return undefined
    const running = this.store.jobs.list({ status: 'running', kind: 'stage-execution' })
    const isHousekeeping = (j: { ref: Record<string, unknown> }) => { const id = j.ref.run_id; const r = typeof id === 'string' ? this.store.runs.get(id) : undefined; return !!r && read.parentRunId(r) !== undefined }
    const project = running.filter(j => !isHousekeeping(j)).length
    const housekeeping = running.length - project
    const live = this.store.meetings.list({ status: 'live' }).length > 0
    const lanes = this.core.config.memory.housekeepingLanes
    const room = live ? 0 : Math.max(0, (project ? Math.min(lanes, 1) : lanes) - housekeeping)
    const deferred = this.engine.deferredRuns().sort((a, b) => a.created_at - b.created_at).slice(0, room)
    for (const d of deferred) this.engine.startDeferred(d.id, project ? 'housekeeping lane beside project work' : 'company idle')
    return deferred[0]
  }

  /**
   * The `memories-due` Due check: whether this project's cohort needs a review now, and the brief that says why.
   * Null when its personas are lean, when a review is already open or failed within the day (the same cohort would
   * fail the same way), or when one ended within the cooldown — a review that left its reason standing would be
   * repeated the same way a few minutes later.
   */
  dueCheck(q: { project_id?: string }): DueAnswer | null {
    const projectId = q.project_id
    if (!projectId) return null
    const due = this.due().find(d => d.project_id === projectId)
    if (!due || this.reviewActive(projectId) || this.reviewFailedRecently(projectId) || this.reviewedRecently(projectId)) return null
    const { brief, targets, memories } = this.reviewBrief(projectId, due.reasons)
    return { brief, run_context: { reasons: due.reasons, review_targets: targets }, consume: run => this.core.record('memory/review-started', 'timetable', { run_id: run.id, project_id: projectId, reasons: due.reasons, memories }, { kind: 'project', id: projectId }) }
  }

  private reviewBrief(projectId: string, reasons: string[]): { brief: string; targets: Record<string, { from: number; to: number }>; memories: number } {
    const items = this.cohortMemories(projectId)
    const targets = this.reviewTargets(projectId)
    const targetLines = Object.entries(targets).map(([owner, t]) => `- \`${owner}\` holds ${t.from} memories: bring it to ${t.to} or fewer (merge or retire at least ${t.from - t.to}).`)
    const brief = [`# Memory review for project ${projectId}`, '', `**Why now:** ${reasons.join('; ')}`, '', `${items.length} active memories in the cohort (personal, role, project). Use companai_list_memories to see them with age and significance, decide with companai_memory_action, nominate global candidates with companai_nominate_global_memory.`, ...(targetLines.length ? ['', '**Targets.** A persona over the review threshold is brought well below it, not just under: one left at the threshold is due again after its next reflection.', ...targetLines] : [])].join('\n')
    return { brief, targets, memories: items.length }
  }

  /** A review a person asked for, now, outside the timetable. */
  startReview(projectId: string, requestedBy: string, reasons: string[] = ['requested']): ProcessRun {
    if (this.reviewActive(projectId)) throw new ProcessError(`a memory review for ${projectId} is already running`, 'BAD_STATE')
    const { brief, targets, memories } = this.reviewBrief(projectId, reasons)
    const run = this.engine.createRun({ process_id: this.engine.companyProcessId('memory_review'), initiator: requestedBy, project_id: projectId, run_context: { topic: brief, reasons, review_targets: targets } })
    this.core.record('memory/review-started', requestedBy, { run_id: run.id, project_id: projectId, reasons, memories }, { kind: 'project', id: projectId })
    return run
  }

  /** The cohort's memories this review has not decided yet: nothing marked reviewed since the run began. */
  undecidedIn(run: ProcessRun, cohort = this.cohortMemories(run.project_id!)): KnowledgeItem[] {
    return cohort.filter(m => (m.last_reviewed_at ?? 0) < run.created_at)
  }

  /**
   * The personas of a project over `reviewThreshold`, each with the count a review must bring it to. Reviews that
   * only had to get under the threshold kept one persona at 41–42 for a week: each retired one memory, the next
   * reflection added one, and the next review started the moment the last one ended.
   */
  reviewTargets(projectId: string): Record<string, { from: number; to: number }> {
    const cfg = this.core.config.memory
    const personas = new Set(this.core.specialists.listInstances({ project_id: projectId }).map(p => p.id))
    const out: Record<string, { from: number; to: number }> = {}
    for (const s of this.store.knowledge.ownerStats(0)) if (personas.has(s.owner) && s.total > cfg.reviewThreshold) out[s.owner] = { from: s.total, to: Math.min(cfg.reviewTarget, cfg.reviewThreshold) }
    return out
  }

  /** The curate step's continuation check: what is left to decide, then any persona still above its target, or nothing when the review is through. */
  reviewCheck(run: ProcessRun): string | undefined {
    if (!run.project_id) return undefined
    const left = this.undecidedIn(run).length
    if (left > 0) return `${left} memories of the cohort not yet decided in this review`
    const targets = (run.run_context.review_targets ?? {}) as Record<string, { from: number; to: number }>
    const totals = new Map(this.store.knowledge.ownerStats(0).map(s => [s.owner, s.total]))
    const over = Object.entries(targets).map(([owner, t]) => ({ owner, to: t.to, now: totals.get(owner) ?? 0 })).filter(o => o.now > o.to)
    return over.length ? over.map(o => `\`${o.owner}\` still holds ${o.now} memories, target ${o.to}: list them with companai_list_memories { owner: "${o.owner}", all: true } and merge or retire at least ${o.now - o.to}`).join('; ') : undefined
  }

  /**
   * A review that ended recently is not followed by another at once. If the project is due again this soon, the last
   * review left its reason standing, and the same cohort a few minutes later would be reviewed the same way. Only the
   * scheduler waits; a person can start a review any time.
   */
  private reviewedRecently(projectId: string): boolean {
    const since = Date.now() - this.core.config.memory.reviewCooldownMs
    return this.store.runs.list({ process_id: this.engine.companyProcessId('memory_review'), project_id: projectId }).some(r => ['completed', 'aborted'].includes(r.state) && r.updated_at > since)
  }

  /** A review that failed recently is not started again at once: the same cohort would fail the same way. */
  private reviewFailedRecently(projectId: string, withinMs = 24 * 3600_000): boolean {
    const since = Date.now() - withinMs
    return this.store.runs.list({ process_id: this.engine.companyProcessId('memory_review'), project_id: projectId }).some(r => r.state === 'failed' && r.updated_at > since)
  }

  /** Tools for the psychiatrist's curate stage. */
  reviewTools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const projectId = run.project_id!
    const fmt = (m: KnowledgeItem) => `- ${m.id} [${m.scope}${m.owner ? `:${m.owner}` : ''} · ${m.specificity}${m.stage_id ? `:${m.stage_id}` : m.process_id ? `:${m.process_id}` : ''} · sig ${m.significance.toFixed(2)} · ${Math.round((Date.now() - m.created_at) / 86400_000)}d old · reviewed ${m.review_count}×${m.tags.includes('global_candidate') ? ' · GLOBAL CANDIDATE' : ''}] **${m.title}**: ${m.content.slice(0, 300).replace(/\s+/g, ' ')}`
    return [
      defineTool({
        name: 'companai_list_memories',
        description: 'List the cohort\'s active memories (personal memories of every persona on the project, role pools, project scope) with age, significance and review count.',
        parameters: { owner: { type: 'string', description: 'Optional persona id or role to narrow down.' }, all: { type: 'boolean', description: 'Also list memories already decided in this review (default: only the undecided ones, one batch at a time).' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          // One batch of undecided memories, not the whole cohort: 200 at once had the psychiatrist writing a
          // 35 000-token report that hit the answer ceiling on every attempt.
          const cohort = self.cohortMemories(projectId).filter(m => !args.owner || m.owner === args.owner || m.created_by === args.owner)
          const undecided = self.undecidedIn(run, cohort)
          const items = args.all ? cohort : undecided.slice(0, REVIEW_BATCH)
          const globals = self.store.knowledge.list({ scopes: [{ scope: 'global' }] }, 50, 'significance')
          const head = args.all ? `${cohort.length} memories (${undecided.length} not yet decided in this review):` : `${undecided.length} memories not yet decided in this review; this batch is the first ${items.length}. Decide each with companai_memory_action, then publish this batch's report and submit — you are continued with the next batch.`
          return [head, ...items.map(fmt), '', `The ${globals.length} most significant global memories in force:`, ...globals.map(m => fmt(m).slice(0, 220))].join('\n')
        },
      }),
      defineTool({
        name: 'companai_memory_action',
        description: 'Apply one curation decision. keep: mark reviewed (optionally new significance). update: rewrite content/title. rescope: move to role (shared) or project scope. merge: retire the listed memories into one new memory (give title/content/scope). retire: archive with a reason.',
        parameters: {
          action: { type: 'string', enum: ['keep', 'update', 'rescope', 'merge', 'retire'], required: true },
          memory_id: { type: 'string', description: 'Target (keep/update/rescope/retire).' },
          memory_ids: { type: 'array', items: { type: 'string' }, description: 'Sources for merge.' },
          title: { type: 'string' }, content: { type: 'string' },
          scope: { type: 'string', enum: ['instance', 'shared', 'project'] },
          significance: { type: 'number' },
          reason: { type: 'string', required: true },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          try { return await self.act(actor, args as never, run.id) } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
      ...this.reflectionTools(run, actor).filter(t => t.name === 'companai_nominate_global_memory'),
    ]
  }

  /** One curation action (psychiatrist tool or human). */
  async act(by: string, a: { action: 'keep' | 'update' | 'rescope' | 'merge' | 'retire'; memory_id?: string; memory_ids?: string[]; title?: string; content?: string; scope?: 'instance' | 'shared' | 'project'; significance?: number; reason: string }, runId?: string): Promise<string> {
    const now = Date.now()
    const mark = (m: KnowledgeItem): KnowledgeItem => ({ ...m, last_reviewed_at: now, review_count: m.review_count + 1 })
    const audit = (type: string, m: KnowledgeItem, extra: Record<string, unknown> = {}) => this.core.record(type, by, { memory_id: m.id, title: m.title, scope: m.scope, owner: m.owner ?? null, reason: a.reason, run_id: runId ?? null, ...extra }, { kind: 'persona', id: m.owner ?? m.created_by })
    if (a.action === 'merge') {
      const sources = (a.memory_ids ?? []).map(id => this.store.knowledge.get(id)).filter((m): m is KnowledgeItem => Boolean(m))
      if (sources.length < 2 || !a.title || !a.content) throw new ProcessError('merge needs ≥ 2 memory_ids, a title and content', 'BAD_REQUEST')
      const base = sources[0]!
      const scope = a.scope ?? base.scope
      const item: KnowledgeItem = { ...base, id: `know_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`, title: a.title, content: a.content, scope, owner: scope === 'instance' ? base.owner : scope === 'shared' ? (base.owner ? base.owner.split(':')[0] : base.created_by.split(':')[0]) : undefined, significance: a.significance ?? Math.max(...sources.map(s => s.significance)), source: 'psychiatrist', origin: { merged_from: sources.map(s => s.id), by }, created_by: by, created_at: now, last_reviewed_at: now, review_count: 0, tags: [...new Set(sources.flatMap(s => s.tags))], status: 'active' }
      this.store.knowledge.put(item, await this.core.embeddings.embed(`${item.title}\n${item.content}`))
      for (const s of sources) { this.store.knowledge.save({ ...mark(s), status: 'retired', retired_reason: `merged into ${item.id}: ${a.reason}` }); audit('memory/retired', s, { merged_into: item.id }) }
      audit('memory/created', item, { source: 'merge', merged_from: sources.map(s => s.id) })
      return `merged ${sources.length} memories into ${item.id}`
    }
    const m = a.memory_id ? this.store.knowledge.get(a.memory_id) : undefined
    if (!m) throw new ProcessError(`memory ${a.memory_id ?? '(none)'} not found`, 'NOT_FOUND')
    switch (a.action) {
      case 'keep': { const next = this.store.knowledge.save({ ...mark(m), ...(a.significance !== undefined ? { significance: a.significance } : {}) }); audit('memory/kept', next, { significance: next.significance }); return `kept ${m.id}` }
      case 'update': {
        const next = { ...mark(m), ...(a.title ? { title: a.title } : {}), ...(a.content ? { content: a.content } : {}), ...(a.significance !== undefined ? { significance: a.significance } : {}) }
        this.store.knowledge.put(next, await this.core.embeddings.embed(`${next.title}\n${next.content}`))
        audit('memory/updated', next, { before: { title: m.title, content: m.content.slice(0, 300), significance: m.significance } }); return `updated ${m.id}`
      }
      case 'rescope': {
        if (!a.scope) throw new ProcessError('rescope needs a scope', 'BAD_REQUEST')
        const role = m.owner ? m.owner.split(':')[0] : m.created_by.split(':')[0]
        const next = this.store.knowledge.save({ ...mark(m), scope: a.scope, owner: a.scope === 'instance' ? (m.owner ?? m.created_by) : a.scope === 'shared' ? role : undefined as never })
        audit('memory/rescoped', next, { from: m.scope, to: a.scope }); return `rescoped ${m.id} to ${a.scope}`
      }
      case 'retire': { const next = this.store.knowledge.save({ ...mark(m), status: 'retired', retired_reason: a.reason }); audit('memory/retired', next); return `retired ${m.id}` }
    }
  }

  /** Gate effect for memory-review: promote the global candidates that still stand. */
  promoteMemoriesEffect = (run: ProcessRun, decidedBy: string): void => {
    const projectId = run.project_id!
    const candidates = this.cohortMemories(projectId).filter(m => m.tags.includes('global_candidate'))
    for (const m of candidates) {
      // A company-wide lesson is general by definition: it loses its stage/process binding.
      const next = this.store.knowledge.save({ ...m, scope: 'global', owner: undefined as never, specificity: 'general', stage_id: undefined as never, process_id: undefined as never, significance: Math.max(0.9, m.significance), source: 'promotion', tags: m.tags.filter(t => t !== 'global_candidate'), origin: { ...m.origin, promoted_by: decidedBy, promoted_in_run: run.id, promoted_from: m.scope, was_specific_to: { specificity: m.specificity, stage_id: m.stage_id ?? null, process_id: m.process_id ?? null } }, last_reviewed_at: Date.now() })
      this.core.record('memory/promoted-global', decidedBy, { memory_id: next.id, title: next.title, from_scope: m.scope, significance: next.significance, run_id: run.id }, { kind: 'persona', id: m.owner ?? m.created_by })
    }
    this.core.record('memory/review-completed', decidedBy, { run_id: run.id, project_id: projectId, promoted: candidates.map(c => c.id) }, { kind: 'project', id: projectId })
  }

  // -- human control ------------------------------------------------------------------------------
  list(filter: { owner?: string; project_id?: string; scope?: KnowledgeItem['scope']; status?: 'active' | 'retired' | 'any'; created_by?: string; persona?: string } = {}, limit = 200): KnowledgeItem[] {
    // A persona's memories are what it owns personally plus what it wrote into a role, project or global scope
    // (those carry the role or nothing as owner). `memory_count` counts every remember() call, so the page has to too.
    if (filter.persona) {
      const status = filter.status ?? 'active'
      const own = this.store.knowledge.list({ scopes: [{ scope: 'instance', owner: filter.persona }], status, ...(filter.project_id ? { project_id: filter.project_id } : {}) }, limit)
      const wrote = this.store.knowledge.list({ created_by: filter.persona, status, ...(filter.project_id ? { project_id: filter.project_id } : {}) }, limit)
      const seen = new Set<string>()
      return [...own, ...wrote].filter(m => !seen.has(m.id) && seen.add(m.id)).sort((a, b) => b.created_at - a.created_at).slice(0, limit)
    }
    return this.store.knowledge.list({ ...(filter.scope ? { scopes: [{ scope: filter.scope, ...(filter.owner ? { owner: filter.owner } : {}) }] } : filter.owner ? { scopes: [{ scope: 'instance', owner: filter.owner }] } : {}), ...(filter.project_id ? { project_id: filter.project_id } : {}), status: filter.status ?? 'active', ...(filter.created_by ? { created_by: filter.created_by } : {}) }, limit)
  }
}
