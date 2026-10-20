/**
 * ProcessEngine — the only mutator of ProcessRun state.
 * Stage execution: every step is a real specialist agent run; artefacts are the only output that counts.
 * Gates: assembled management card + artefact pack + requirements → DecisionChain.
 */
import { existsSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { defineTool, type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import {
  ArtefactKind, STEERABLE_STATES, canExecute, getStage, holdUntil, resolveLocalDateTime, ONCE_GRACE_MS, inferRisk, stageFingerprint, isHumanActor, newId, nextStageId, parseProcessYaml, renderAbstract, renderArtefactPack,
  renderManagementCard, renderProcessOverview, type Artefact, type GateRequirement, type Priority, type Process, type ProcessRun, type Stage, type StageRun, type Step, type StepRun, shortName, CompanyRole, hasCompanyRole, legacyCompanyProcessId , type Project, deliverableKey, sameDeliverable, artefactTitleKey, sha256, compareSemver } from '@companai/domain'
import type { Job } from '@companai/store'
import { BudgetExceededError, UsageExceededError, type Companai } from './core.ts'
import type { DecisionChain } from './decisions.ts'
import { KeyedMutex, mapLimit } from './mutex.ts'
import * as read from './readmodels.ts'
import { digestTool } from './worker.ts'
import * as runctx from './runcontext.ts'
import * as policy from './steppolicy.ts'
import type { OpenQuestion } from './runcontext.ts'

export { STEP_TRANSIENT_RETRIES, transientError } from './steppolicy.ts'

/** A step run as the policy sees it. */
function asStepOutcome(r: StepRun): policy.StepOutcome {
  return { state: r.state, ...(r.error ? { error: r.error } : {}), artefacts: r.artefact_ids.length, toolCalls: r.tool_calls }
}

export class ProcessError extends Error {
  constructor(message: string, readonly code = 'PROCESS_ERROR') { super(message); this.name = 'ProcessError' }
}

/**
 * A piece of work an actor does inside a run, for `ProcessEngine.actorTools`. Either a step of the process, or a
 * worker that runs in the run's context without being one (a gate discussion's deep-think or visual worker, a
 * meeting worker on a linked run). `id` names it in audit and in messages the worker sends.
 */
export type ActorWork =
  & { run: ProcessRun; proc: Process; stage: Stage; actor: string; published: string[] }
  & (
    | { kind: 'step'; step: Step; stepRun?: StepRun }
    | { kind: 'worker'; id: string; task: string; budgetMs?: number }
  )

const STEP_RESULT_SCHEMA: ObjectJsonSchema = {
  type: 'object', additionalProperties: false, required: ['summary', 'artefact_ids'],
  properties: {
    summary: { type: 'string', description: '2-4 sentences: what you did, what you found, what remains uncertain.' },
    artefact_ids: { type: 'array', items: { type: 'string' }, description: 'Ids returned by companai_publish_artefact for every artefact you published.' },
    open_questions: { type: 'array', items: { type: 'string' }, description: 'Only questions nobody in the company can answer (a human fact or decision). Ask colleagues with companai_send_message instead. These go through a triage by management and the scientific lead before they reach the human; state your assumption and continue.' },
  },
} as unknown as ObjectJsonSchema

export interface RequirementEvaluation { id: string; kind: string; description: string; blocking: boolean; human_supplied: boolean; artefact_type?: string; satisfied: boolean; evidence: string }

export type ToolSetFactory = (ctx: { run: ProcessRun; proc: Process; stage: Stage; step: Step; actor: string; stepRun?: StepRun; onPublished?: (artefactId: string) => void }) => ToolDefinition[]
/** After a step's agent returns: a sentence naming work the tool set can see is still undone, or undefined when the step is complete. */
export type ToolSetCheck = (ctx: { run: ProcessRun; proc: Process; stage: Stage; step: Step; actor: string }) => string | undefined

/** How a run parked by a deploy says so, and what recovery matches on to bring it back. */
export const DEPLOY_PARK_REASON = 'paused for deploy'

/** One stage a deploy would interrupt: see `ProcessEngine.inflight`. */
export interface InflightStage {
  run_id: string; process_id: string; project_id: string | null; stage_id: string; attempt: number
  /** Since the stage attempt began. */
  stage_age_ms: number
  step_id: string | null; actor: string | null
  /** Since the current step began; null when the stage is between steps. */
  step_age_ms: number | null
}

/** How many runs a list returns when the caller names no number. Above this, a console wants a filter, not more rows. */
export const LIST_RUNS_LIMIT = 200

/** How many other runs of the same process a run's header mentions. It names one and counts the rest. */
export const SIBLING_RUNS_LIMIT = 25

export class ProcessEngine {
  private readonly locks = new KeyedMutex()
  decisions!: DecisionChain

  constructor(private readonly ctx: Context, private readonly core: Companai) {}

  private get store() { return this.core.store }

  // -- definitions ---------------------------------------------------------------------
  loadProcessDir(dir = this.core.paths.processesDir): { loaded: string[]; errors: { file: string; error: string }[] } {
    const loaded: string[] = []
    const errors: { file: string; error: string }[] = []
    if (!existsSync(dir)) return { loaded, errors }
    const files: string[] = []
    const walk = (d: string) => { for (const f of readdirSync(d).sort()) { const path = join(d, f); if (statSync(path).isDirectory()) walk(path); else if (/\.ya?ml$/.test(f) && f !== 'template.yaml' && !f.startsWith('_template')) files.push(path) } }
    walk(dir)
    for (const path of files) {
      const f = relative(dir, path)
      try {
        const yaml = readFileSync(path, 'utf8')
        const warnings: string[] = []
        const proc = parseProcessYaml(yaml, { onWarning: w => warnings.push(w) })
        // A definition written before ADR 0007 loads, minus the requirements that waited for a person. Saying so once
        // per load is how the author learns their gate changed shape; silence would look like the file was accepted as written.
        warnings.push(...this.pastOneOffs(proc))
        for (const w of warnings) this.core.record('process/definition-warning', 'system', { process_id: proc.id, version: proc.version, path, warning: w }, { kind: 'process', id: proc.id })
        // Folder on disk doubles as the library folder unless the YAML names one.
        if (!proc.category) { const folder = relative(dir, dirname(path)).split('\\').join('/'); if (folder && folder !== '.') proc.category = folder }
        const existing = this.store.processes.get(proc.id, proc.version)
        const unknownSets = this.unknownToolSets(proc)
        if (unknownSets.length) this.core.record('process/definition-warning', 'system', { process_id: proc.id, version: proc.version, path, warning: `unknown tool set(s): ${unknownSets.join(', ')}` }, { kind: 'process', id: proc.id })
        // The folder seeds a process; it does not roll back what the company approved since. A version registered later
        // (a process change, processes.register) outranks an older file, which every boot used to re-promote: on
        // 2026-10-19 a deploy put experiment-series back from 1.41.0 to the 1.2.1 seed. The file's version is kept as an
        // older row; a newer file still becomes current, which is how a deployed seed update takes effect.
        const current = this.store.processes.get(proc.id)
        const outranked = current !== undefined && compareSemver(current.version, proc.version) > 0
        if (!existing || JSON.stringify(existing) !== JSON.stringify(proc)) {
          this.store.processes.put(proc, path, yaml, { current: !outranked })
          this.core.record('process/definition-loaded', 'system', { process_id: proc.id, version: proc.version, path, stages: proc.stages.length, ...(outranked ? { current: current.version } : {}) }, { kind: 'process', id: proc.id })
        }
        loaded.push(`${proc.id}@${proc.version}`)
      } catch (error) {
        errors.push({ file: f, error: error instanceof Error ? error.message : String(error) })
        this.ctx.logger.warn('companai: failed to load process %s: %s', f, String(error))
      }
    }
    return { loaded, errors }
  }

  /** One-off timetable entries already past the day a missed one-off may still start: they will never fire. */
  private pastOneOffs(proc: Process, now = Date.now()): string[] {
    return proc.timetable.flatMap(e => {
      if (e.at === undefined) return []
      const due = resolveLocalDateTime(e.at, e.time_zone ?? this.core.config.companyTimeZone)
      return now - due > ONCE_GRACE_MS ? [`timetable entry ${e.id} is due once at ${e.at}, which has already passed: it will never fire`] : []
    })
  }

  registerProcess(yaml: string, source: string, actor: string): Process {
    const warnings: string[] = []
    const proc = parseProcessYaml(yaml, { onWarning: w => warnings.push(w) })
    warnings.push(...this.pastOneOffs(proc))
    const current = this.store.processes.get(proc.id)
    if (current && current.version === proc.version && JSON.stringify(current) !== JSON.stringify(proc)) throw new ProcessError(`Process ${proc.id} v${proc.version} already exists with different content — bump the version`, 'VERSION_CONFLICT')
    this.store.processes.put(proc, source, yaml)
    for (const w of warnings) this.core.record('process/definition-warning', actor, { process_id: proc.id, version: proc.version, source, warning: w }, { kind: 'process', id: proc.id })
    this.core.record('process/definition-registered', actor, { process_id: proc.id, version: proc.version, source }, { kind: 'process', id: proc.id })
    return proc
  }

  /** The company process that starts a project of this kind: `leit-start` for a Leitprojekt, `project-start` otherwise. */
  startRoleFor(projectId: string): CompanyRole { return this.store.projects.get(projectId)?.kind === 'leit' ? 'leit_start' : 'project_start' }

  /** One start run per project; it staffs the team, sets up the folder and proposes the topology the chairman gates. */
  ensureProjectStart(projectId: string, forProcess?: Process): ProcessRun {
    const role = this.startRoleFor(projectId)
    const existing = this.store.runs.list({ process_id: this.companyProcessId(role), project_id: projectId }).find(r => !['completed', 'aborted'].includes(r.state))
    if (existing) return existing
    const suggested = this.core.collaboration.suggestedChannels(projectId, forProcess)
    const project = this.store.projects.get(projectId)
    const brief = [
      `# Project start for ${role === 'leit_start' ? 'Leitprojekt ' : ''}\`${projectId}\``, '',
      ...(role === 'leit_start' ? [renderLeitCharter(project), ''] : []),
      forProcess ? `The project begins with process **${forProcess.display_name}** (\`${forProcess.id}\`):\n${forProcess.stages.map(st => `- stage \`${st.id}\` owned by ${st.owner}${st.steps.length ? `; step roles: ${[...new Set(st.steps.map(x => x.agent_role ?? st.owner))].join(', ')}` : ''}`).join('\n')}` : 'No process is known yet.',
      '', `Roles available in the company: ${this.core.specialists.listRoles().map(r => `${r.role} (${r.display_name})`).join(', ')}.`,
      '', '## Suggested starting topology (edit freely)', ...suggested.map(c => `- ${c.id} | ${c.name} | ${c.kind} | ${c.members.join(', ')} | ${c.purpose}`),
    ].join('\n')
    const run = this.createRun({ process_id: this.companyProcessId(role), initiator: 'system', project_id: projectId, run_context: { topic: brief, project_id: projectId, for_process: forProcess?.id ?? null } })
    this.core.record('project/start-scheduled', 'system', { run_id: run.id, project_id: projectId, for_process: forProcess?.id ?? null }, { kind: 'project', id: projectId })
    return run
  }

  /** After a restart: runs that should be progressing continue on their own. */
  resumeAutonomous(opts: { recover?: boolean; skip?: Set<string> } = {}): number {
    let n = 0
    if (opts.recover) {
      // Runs the restart itself marked failed go straight back to work; jury gates that were being voted on are re-fired.
      for (const r of this.store.runs.list({ state: 'failed' })) {
        if (!r.last_error?.startsWith('stage execution interrupted by restart') || !r.current_stage_id) continue
        const proc = this.store.processes.get(r.process_id, r.process_version)
        if (!proc || !this.autonomous(proc)) continue
        this.save({ ...r, state: 'running', last_error: undefined as never })
        this.core.record('process/resumed', 'system', { run_id: r.id, from: 'failed', reason: 'restart recovery' }, { kind: 'run', id: r.id })
      }
      for (const p of this.decisions.pending()) {
        const gate = p.payload.gate as { decided_by?: string } | undefined
        if ((gate?.decided_by !== 'jury' && gate?.decided_by !== 'jury_only') || p.jury) continue
        this.core.record('decision/jury-refired', 'system', { proposal_id: p.id, run_id: p.run_id, reason: 'restart recovery' }, { kind: 'proposal', id: p.id })
        setTimeout(() => { this.decisions.juryDecide(p.id).catch(error => this.ctx.logger.warn('companai jury decision failed for %s: %o', p.id, error)) }, 0)
        n++
      }
    }
    for (const r of this.store.runs.list({ state: 'running' })) {
      if (opts.skip?.has(r.id) || r.waiting_proposal_id || !r.current_stage_id || r.run_context.deferred === true) continue
      const proc = this.store.processes.get(r.process_id, r.process_version)
      if (!proc || !this.autonomous(proc)) continue
      // a stage with artefacts but no gate yet → propose; otherwise execute. A stage the gate sent back is owed a
      // rework, whatever it has published: the artefacts there are the ones the gate refused. On the box a block
      // landed during a drain (so its auto-execute was skipped), and the boot after the deploy proposed the gate
      // again on the same bytes instead of running the rework.
      const reworking = r.run_context.rework_stage === r.current_stage_id
      const hasArtefacts = this.store.artefacts.list({ run_id: r.id, stage_id: r.current_stage_id }).some(a => !a.meeting_id && a.step_id !== 'reflection')
      const done = this.store.stageRuns.list({ run_id: r.id, stage_id: r.current_stage_id }).some(sr => sr.state === 'done')
      setTimeout(() => { if (hasArtefacts && done && !reworking) void this.autoAdvance(r.id); else this.autoExecute(r.id) }, 0)
      n++
    }
    for (const r of this.store.runs.list({ state: 'waiting_project_start' })) if (r.project_id && this.core.collaboration.approved(r.project_id)) this.releaseWaitingRuns(r.project_id, 'topology present at restart')
    return n
  }

  /** Company processes always run on their own; project processes do unless `autonomy` is switched off. */
  private autonomous(proc: Process): boolean { return proc.auto_execute || this.core.config.autonomy }

  /**
   * The `Hold` a stage asks for, if the run is about to make its first Attempt at it and the moment has not come.
   * A rework is never held: what a Hold waits for is the world, not the author.
   */
  private holdFor(run: ProcessRun, stage: Stage, from: number): { stage_id: string; until: number } | undefined {
    if (!stage.hold || (run.stage_attempt[stage.id] ?? 0) > 0) return undefined
    const until = holdUntil(stage.hold, from, this.core.config.companyTimeZone)
    return until > from ? { stage_id: stage.id, until } : undefined
  }

  /** Held runs whose moment has come go back to work. Called by the timetable tick, with the same boot and drain guards. */
  releaseDueHolds(now = Date.now()): string[] {
    const out: string[] = []
    for (const r of this.store.runs.list({ state: 'held' })) {
      if ((r.run_context.hold?.until ?? 0) > now) continue
      this.releaseHeld(r, 'system', 'the hold ran out')
      out.push(r.id)
    }
    return out
  }

  /** A person starts a held stage now rather than at the moment its hold names. */
  releaseHold(runId: string, actor: string): ProcessRun {
    const run = this.run(runId)
    if (run.state !== 'held') throw new ProcessError(`run ${runId} is not held (state ${run.state})`, 'BAD_STATE')
    return this.releaseHeld(run, actor, 'released early')
  }

  private releaseHeld(run: ProcessRun, actor: string, reason: string): ProcessRun {
    const { hold, ...ctx } = run.run_context
    const released = this.save({ ...run, state: 'running', run_context: ctx })
    this.core.record('process/hold-released', actor, { run_id: run.id, stage_id: hold?.stage_id ?? run.current_stage_id, until: hold?.until ?? null, reason }, { kind: 'run', id: run.id })
    if (ctx.deferred !== true && this.autonomous(this.process(run.process_id, run.process_version))) setTimeout(() => this.autoExecute(run.id), 0)
    return released
  }

  /** Called when a project's first topology becomes active: waiting runs start. */
  releaseWaitingRuns(projectId: string, reason: string): ProcessRun[] {
    const out: ProcessRun[] = []
    for (const r of this.store.runs.list({ project_id: projectId, state: 'waiting_project_start' })) {
      if (r.run_context.hold && r.run_context.hold.until > Date.now()) { out.push(this.save({ ...r, state: 'held' })); continue }
      out.push(this.save({ ...r, state: 'running' }))
      this.core.record('process/released', 'system', { run_id: r.id, project_id: projectId, reason }, { kind: 'run', id: r.id })
      if (this.autonomous(this.process(r.process_id, r.process_version))) setTimeout(() => this.autoExecute(r.id), 0)
    }
    return out
  }

  /** Forget how many restarts this run has survived: the stage it was in the middle of is finished now. */
  clearRestartRecoveries(runId: string): void {
    const run = this.store.runs.get(runId)
    if (!run || (run.run_context.restart_recoveries === undefined && run.run_context.deploy_parks === undefined)) return
    const { restart_recoveries: _done, deploy_parks: _parked, ...ctx } = run.run_context
    this.store.runs.put({ ...run, run_context: ctx, updated_at: Date.now() })
  }

  /**
   * Company processes run without a human click: execute the current stage in the background.
   *
   * A draining company is not a failing one. The run keeps its state and starts when the process comes back, so
   * this is a pause rather than an error — recording it as `auto-execute-failed` would fill the log with a fault
   * nobody has, once per autonomous run, for as long as the drain lasts.
   */
  private autoExecute(runId: string): void {
    if (this.core.draining) return
    try { this.executeStage(runId, 'system') } catch (error) { this.core.record('process/auto-execute-failed', 'system', { run_id: runId, error: error instanceof Error ? error.message : String(error) }, { kind: 'run', id: runId }) }
  }

  /** After a stage of an auto-executing process finished: propose the gate; a `none` gate advances at once and the next stage starts. */
  private async autoAdvance(runId: string): Promise<void> {
    // Same reason `autoExecute` checks: a draining company is pausing, not failing, and proposing a gate now would
    // start a jury the restart is about to cut off. The next boot advances the run.
    if (this.core.draining) return
    try {
      const run0 = this.run(runId)
      // A run with no current stage has nothing to propose: it reached the end of its process. Asking anyway threw
      // `Stage undefined not found`, which the catch below then wrote onto the run as a failure.
      if (!run0.current_stage_id) return
      await this.proposeGate(runId, { proposer: run0.initiator ?? 'system' })
      const run = this.run(runId)
      if (run.state === 'running' && run.current_stage_id) this.autoExecute(runId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A gate held up by an unsatisfied requirement is not a failure: the stage did its work and the evidence is
      // missing, which the company fixes by reworking the stage (or, for a document only a person can supply, by
      // asking for it). Marking it `failed` put "Retry the stage or stop" in the inbox for a run that needs neither.
      const blocked = error instanceof ProcessError && error.code === 'REQUIREMENTS_BLOCKED'
      this.core.record('process/auto-advance-failed', 'system', { run_id: runId, error: message, waiting: blocked }, { kind: 'run', id: runId })
      // Without this the run sat in `running` with a finished stage and nothing to retry it; a state + reason puts it in the inbox.
      const run = this.store.runs.get(runId)
      if (run && run.state === 'running' && !run.waiting_proposal_id) this.save({ ...run, state: blocked ? 'waiting_requirements' : 'failed', last_error: blocked ? message : `could not propose the gate: ${message}` })
    }
  }

  process(id: string, version?: string): Process { return this.store.processes.require(id, version) }
  listProcesses(): Process[] { return this.store.processes.list() }

  /** Set by the service graph: the autonomy supervisor looks at the company as soon as a run is done. */
  onRunFinished?: (run: ProcessRun) => void

  // -- gate effects (registered by createCompanai) -------------------------------------------
  private readonly effects = new Map<string, (run: ProcessRun, decidedBy: string) => void>()
  registerEffect(name: string, fn: (run: ProcessRun, decidedBy: string) => void): void { this.effects.set(name, fn) }

  // -- tool sets: named bundles of step tools a process or stage asks for in its YAML (`tool_sets: [topology]`) ---------
  private readonly toolSets = new Map<string, { description: string; factory: ToolSetFactory; check?: ToolSetCheck }>()
  registerToolSet(name: string, description: string, factory: ToolSetFactory, check?: ToolSetCheck): void { this.toolSets.set(name, { description, factory, ...(check ? { check } : {}) }) }
  listToolSets(): { name: string; description: string; used_by: string[] }[] {
    const procs = this.store.processes.list()
    return [...this.toolSets].map(([name, t]) => ({ name, description: t.description, used_by: procs.filter(p => p.tool_sets.includes(name) || p.stages.some(st => st.tool_sets.includes(name) || st.steps.some(step => step.tool_sets.includes(name)))).map(p => p.id) }))
  }
  /**
   * Process-level sets plus the stage's and the step's own, deduplicated. A step that asks for nothing gets nothing
   * beyond the core: what a step may reach is what it declared or what its situation earned it (ADR 0035).
   */
  private toolSetsFor(proc: Process, stage: Stage, step?: Step): string[] {
    const names = [...new Set([...proc.tool_sets, ...stage.tool_sets, ...(step?.tool_sets ?? [])])]
    const unknown = names.filter(n => !this.toolSets.has(n))
    if (unknown.length) throw new ProcessError(`process ${proc.id}@${proc.version} asks for unknown tool set(s) ${unknown.join(', ')}; registered: ${[...this.toolSets.keys()].join(', ')}`, 'BAD_STATE')
    return names
  }
  // -- run and meeting removal -------------------------------------------------------------------------------------
  /**
   * Delete one run and everything that only exists because of it: its stage and step runs, its proposals, its
   * artefacts (rows and files), its jobs, and the housekeeping runs booked on it (a reflection, a question triage).
   * Kept, as with a project: the audit chain, the decision chain and the cost ledger. A debugging run leaves the
   * calendar; what it cost stays counted.
   *
   * Refuses while the run executes — interrupt it first. Only the human may do this.
   */
  removeRun(id: string, actor = 'human', reason = ''): { run_id: string; removed: Record<string, number> } {
    if (actor !== 'human' && !actor.startsWith('human:')) throw new ProcessError(`only the human may remove a run (asked by ${actor})`, 'NOT_AUTHORIZED')
    const run = this.store.runs.require(id)
    if (run.state === 'executing') throw new ProcessError(`run ${id} is executing; interrupt it first`, 'BAD_STATE')
    // A housekeeping run of this one is not work of its own, so it goes with its parent.
    const children = this.store.runs.list().filter(r => r.id !== id && read.parentRunId(r) === id)
    const executing = children.find(r => r.state === 'executing')
    if (executing) throw new ProcessError(`housekeeping run ${executing.id} of ${id} is executing; interrupt it first`, 'BAD_STATE')
    const removed: Record<string, number> = {}
    const count = (k: string, n = 1) => { removed[k] = (removed[k] ?? 0) + n }
    const files: string[] = []
    this.store.transaction(() => {
      for (const r of [run, ...children]) {
        for (const sr of this.store.stageRuns.list({ run_id: r.id })) { this.store.stageRuns.delete(sr.id); count('stage_runs') }
        for (const st of this.store.stepRuns.list({ run_id: r.id })) { this.store.stepRuns.delete(st.id); count('step_runs') }
        for (const p of this.store.proposals.list({ run_id: r.id })) { this.store.proposals.delete(p.id); count('proposals') }
        for (const a of this.store.artefacts.list({ run_id: r.id })) { if (a.file_path) files.push(a.file_path); this.store.artefacts.delete(a.id); count('artefacts') }
        for (const j of this.store.jobs.list({ run_id: r.id })) { this.store.jobs.delete(j.id); count('jobs') }
        this.store.runs.delete(r.id); count('runs')
      }
      this.core.record('run/removed', actor, { run_id: id, process_id: run.process_id, state: run.state, project_id: run.project_id ?? null, reason, housekeeping_runs: children.map(r => r.id), removed, kept: ['audit', 'decisions', 'ledger'] }, { kind: 'run', id })
    })
    for (const f of files) { try { rmSync(f, { force: true }) } catch { /* best effort */ } }
    return { run_id: id, removed }
  }

  /**
   * Stop a run for good and keep everything it made. A failed run otherwise has two ways out of the inbox, retry or
   * remove, and remove deletes artefacts that later runs still cite: on the box 35 superseded experiment runs waited
   * a week because neither fitted. Closing ends the run as `aborted`, the state a rejected gate leaves, so nothing
   * picks it up again. Only the human may close one, and only a run that is not working.
   */
  closeRun(id: string, actor = 'human', reason = ''): ProcessRun {
    if (actor !== 'human' && !actor.startsWith('human:')) throw new ProcessError(`only the human may close a run (asked by ${actor})`, 'NOT_AUTHORIZED')
    const run = this.run(id)
    if (!['failed', 'interrupted', 'blocked_budget', 'blocked_usage', 'waiting_requirements'].includes(run.state)) throw new ProcessError(`run ${id} is ${run.state}; only a stopped run can be closed`, 'BAD_STATE')
    const updated = this.save({ ...run, state: 'aborted', last_error: `closed by ${actor}${reason ? `: ${reason}` : ''} (was ${run.state}: ${run.last_error ?? 'no error recorded'})` })
    this.core.record('run/closed', actor, { run_id: id, process_id: run.process_id, from: run.state, reason, project_id: run.project_id ?? null }, { kind: 'run', id })
    return updated
  }

  /**
   * Delete one meeting with its turns, its guideline deltas, its artefacts (rows and files) and its jobs. Refuses
   * while the meeting is live, preparing or closing — cancel or close it first. Only the human may do this.
   */
  removeMeeting(id: string, actor = 'human', reason = ''): { meeting_id: string; removed: Record<string, number> } {
    if (actor !== 'human' && !actor.startsWith('human:')) throw new ProcessError(`only the human may remove a meeting (asked by ${actor})`, 'NOT_AUTHORIZED')
    const meeting = this.store.meetings.require(id)
    if (['live', 'preparing', 'closing'].includes(meeting.status)) throw new ProcessError(`meeting ${id} is ${meeting.status}; cancel or close it first`, 'BAD_STATE')
    const removed: Record<string, number> = {}
    const count = (k: string, n = 1) => { removed[k] = (removed[k] ?? 0) + n }
    const files: string[] = []
    this.store.transaction(() => {
      for (const t of this.store.turns.list({ meeting_id: id })) { this.store.turns.delete(t.id); count('turns') }
      for (const d of this.store.deltas.list({ meeting_id: id })) { this.store.deltas.delete(d.id); count('deltas') }
      for (const a of this.store.artefacts.list({ meeting_id: id })) { if (a.file_path) files.push(a.file_path); this.store.artefacts.delete(a.id); count('artefacts') }
      for (const j of this.store.jobs.list({ meeting_id: id })) { this.store.jobs.delete(j.id); count('jobs') }
      this.store.meetings.delete(id); count('meetings')
      this.core.record('meeting/removed', actor, { meeting_id: id, title: meeting.title, status: meeting.status, project_id: meeting.project_id ?? null, reason, removed, kept: ['audit', 'decisions', 'ledger'] }, { kind: 'meeting', id })
    })
    for (const f of files) { try { rmSync(f, { force: true }) } catch { /* best effort */ } }
    return { meeting_id: id, removed }
  }

  // -- project removal ----------------------------------------------------------------------------------------------
  /**
   * Delete a project and everything that only exists because of it: runs (stage/step runs, proposals), artefacts (rows and
   * files), meetings (turns, deltas), messages, topologies, personas and their memories, project templates, write requests,
   * model requests, jobs. Kept on purpose: the audit chain, the decision chain and the cost ledger — history is not
   * rewritten, and the removal itself is recorded. Refuses while a run executes or a meeting is live.
   * Only the human may do this: no persona, tool or process reaches it, whatever capabilities a role claims.
   */
  removeProject(id: string, actor = 'human', reason = ''): { project_id: string; removed: Record<string, number> } {
    if (actor !== 'human' && !actor.startsWith('human:')) throw new ProcessError(`only the human may remove a project (asked by ${actor})`, 'NOT_AUTHORIZED')
    const project = this.store.projects.require(id)
    const runs = this.store.runs.list({ project_id: id })
    if (runs.some(r => r.state === 'executing')) throw new ProcessError(`project ${id} has a run executing; interrupt it first`, 'BAD_STATE')
    const meetings = this.store.meetings.list({ project_id: id })
    if (meetings.some(m => ['live', 'preparing', 'closing'].includes(m.status))) throw new ProcessError(`project ${id} has a meeting in progress; close or cancel it first`, 'BAD_STATE')
    const personas = this.store.personas.list({ project_id: id })
    const root = project.root_dir ?? this.core.workspace.rootFor(id) // before the rows go: rootFor would re-create the project
    const removed: Record<string, number> = {}
    const count = (k: string, n: number) => { removed[k] = (removed[k] ?? 0) + n }
    const files: string[] = []
    this.store.transaction(() => {
      for (const r of runs) {
        for (const sr of this.store.stageRuns.list({ run_id: r.id })) { this.store.stageRuns.delete(sr.id); count('stage_runs', 1) }
        for (const st of this.store.stepRuns.list({ run_id: r.id })) { this.store.stepRuns.delete(st.id); count('step_runs', 1) }
        for (const p of this.store.proposals.list({ run_id: r.id })) { this.store.proposals.delete(p.id); count('proposals', 1) }
        this.store.runs.delete(r.id); count('runs', 1)
      }
      const meetingIds = new Set(meetings.map(m => m.id))
      for (const m of meetings) {
        for (const t of this.store.turns.list({ meeting_id: m.id })) { this.store.turns.delete(t.id); count('turns', 1) }
        for (const d of this.store.deltas.list({ meeting_id: m.id })) { this.store.deltas.delete(d.id); count('deltas', 1) }
        this.store.meetings.delete(m.id); count('meetings', 1)
      }
      const arts = [...this.store.artefacts.list({ project_id: id }), ...meetings.flatMap(m => this.store.artefacts.list({ meeting_id: m.id }))]
      for (const a of new Map(arts.map(a => [a.id, a])).values()) { if (a.file_path) files.push(a.file_path); this.store.artefacts.delete(a.id); count('artefacts', 1) }
      for (const m of this.store.messages.list({ project_id: id })) { this.store.messages.delete(m.id); count('messages', 1) }
      for (const t of this.store.topologies.list({ project_id: id })) { this.store.topologies.delete(t.id); count('topologies', 1) }
      for (const w of this.store.writeRequests.list({ project_id: id })) { this.store.writeRequests.delete(w.id); count('write_requests', 1) }
      for (const t of this.store.templates.list({ scope_key: id })) { this.store.templates.delete(t.id); count('templates', 1) }
      for (const p of personas) {
        for (const mr of this.store.modelRequests.list({ instance_id: p.id })) { this.store.modelRequests.delete(mr.id); count('model_requests', 1) }
        this.store.personas.delete(p.id); count('personas', 1)
      }
      count('memories', this.store.knowledge.deleteForProject(id, personas.map(p => p.id)))
      // Jobs of this project: its own, plus everything booked on one of its runs or meetings.
      const jobs = new Map(([] as Job[]).concat(
        this.store.jobs.list({ project_id: id }),
        this.store.jobs.list({ run_id: runs.map(r => r.id) }),
        this.store.jobs.list({ meeting_id: [...meetingIds] }),
      ).map(j => [j.id, j]))
      for (const j of jobs.values()) { this.store.jobs.delete(j.id); count('jobs', 1) }
      this.store.projects.delete(id); count('projects', 1)
      this.core.record('project/removed', actor, { project_id: id, display_name: project.display_name, reason, removed, root_dir: project.root_dir ?? null, kept: ['audit', 'decisions', 'ledger'] }, { kind: 'project', id })
    })
    // Files after the rows: a failed unlink must not roll back the database.
    for (const f of files) { try { rmSync(f, { force: true }) } catch { /* best effort */ } }
    if (root && existsSync(root) && resolve(root).startsWith(resolve(this.core.paths.projectsDir) + sep)) { try { rmSync(root, { recursive: true, force: true }); removed.folders = 1 } catch (error) { this.ctx.logger.warn('companai: could not remove project folder %s: %o', root, error) } }
    return { project_id: id, removed }
  }

  // -- company roles: which process answers which company event (declared in YAML as `company_role`) --------------
  /** The current process holding a company role; older definitions are matched by their historical id. */
  companyProcess(role: CompanyRole): Process | undefined {
    const all = this.store.processes.list()
    return all.find(p => p.company_role === role) ?? all.find(p => !p.company_role && p.id === legacyCompanyProcessId(role))
  }
  /** Process id for a role; falls back to the historical id so a missing definition fails loudly at run creation, not here. */
  companyProcessId(role: CompanyRole): string { return this.companyProcess(role)?.id ?? legacyCompanyProcessId(role) }
  /** Is this run an instance of the process holding the role? */
  runHasRole(run: Pick<ProcessRun, 'process_id' | 'process_version'>, role: CompanyRole): boolean {
    const proc = this.store.processes.get(run.process_id, run.process_version)
    return proc ? hasCompanyRole(proc, role) : run.process_id === legacyCompanyProcessId(role)
  }
  listCompanyRoles(): { role: CompanyRole; process_id: string | null; version: string | null; trigger: string | null }[] {
    return CompanyRole.options.map(role => { const p = this.companyProcess(role); return { role, process_id: p?.id ?? null, version: p?.version ?? null, trigger: p?.trigger ?? null } })
  }

  /** Names a definition uses that nothing registered (checked when loading and when a run starts). */
  unknownToolSets(proc: Process): string[] {
    const names = new Set([...proc.tool_sets, ...proc.stages.flatMap(st => [...st.tool_sets, ...st.steps.flatMap(step => step.tool_sets)])])
    return [...names].filter(n => !this.toolSets.has(n))
  }
  /** One abort controller per executing run: `interrupt()` cancels the step agents instead of letting them finish silently. */
  private readonly aborts = new Map<string, AbortController>()

  // -- runs ------------------------------------------------------------------------------
  /**
   * Who gave this step its task, for questions the worker cannot settle alone: the stage owner (another role), else a
   * persona that initiated the run, else the project's hub (management). Never the worker itself.
   */
  private assignerFor(run: ProcessRun, stage: Stage, actor: string): { actor: string; why: string } | undefined {
    const role = actor.split(':')[0]
    const project = run.project_id
    try {
      if (stage.owner && stage.owner !== role) return { actor: this.core.specialists.resolveActor(stage.owner, project).actor, why: `owner of stage \`${stage.id}\`` }
      if (run.initiator && run.initiator.includes(':') && run.initiator.split(':')[0] !== role) return { actor: run.initiator, why: 'started this run' }
      const hub = this.core.specialists.listInstances({ project_id: project! }).find(i => i.id.split(':')[0] !== role && this.core.specialists.hasCapability(i.id, 'topology_core'))
      return hub ? { actor: hub.id, why: 'management of this project' } : undefined
    } catch { return undefined }
  }

  /** What the previous Occurrence of a scheduled run published, newest version of each title, bounded. */
  private previousOccurrenceArtefacts(run: ProcessRun): Artefact[] | undefined {
    const prev = run.run_context.occurrence?.previous_run_id
    if (!prev) return undefined
    const seen = new Set<string>()
    return this.store.artefacts.list({ run_id: prev }, { orderBy: 'created_at DESC' }).filter(a => !a.meeting_id && a.step_id !== 'reflection' && !seen.has(a.title) && seen.add(a.title)).slice(0, 20)
  }

  createRun(input: { process_id: string; initiator?: string; project_id?: string; run_context?: Record<string, unknown>; budget_cap_usd?: number; usage_cap_tokens?: number; deferred?: boolean }): ProcessRun {
    const proc = this.process(input.process_id)
    const unknownSets = this.unknownToolSets(proc)
    if (unknownSets.length) throw new ProcessError(`process ${proc.id}@${proc.version} asks for unknown tool set(s) ${unknownSets.join(', ')}; registered: ${[...this.toolSets.keys()].join(', ')}`, 'BAD_STATE')
    const projectId = input.project_id ?? proc.project_id ?? (typeof input.run_context?.project_id === 'string' ? input.run_context.project_id : undefined)
    if (projectId) this.core.specialists.ensureProject(projectId)
    const now = Date.now()
    const run: ProcessRun = {
      id: newId('run'), process_id: proc.id, process_version: proc.version, state: 'running', current_stage_id: proc.stages[0]!.id,
      completed_stages: [], participants: input.initiator && input.initiator.includes(':') ? [input.initiator] : [], run_context: input.run_context ?? {}, stage_attempt: {},
      created_at: now, updated_at: now, ...(projectId ? { project_id: projectId } : {}), ...(input.initiator ? { initiator: input.initiator } : {}),
      ...(input.budget_cap_usd !== undefined ? { budget_cap_usd: input.budget_cap_usd } : {}),
      ...(input.usage_cap_tokens !== undefined ? { usage_cap_tokens: input.usage_cap_tokens } : {}),
    }
    // A first stage that holds counts from the run's creation; the hold travels with the run through a wait for the
    // project's start, so `releaseWaitingRuns` can put it back.
    const firstHold = this.holdFor(run, proc.stages[0]!, now)
    if (firstHold) run.run_context = { ...run.run_context, hold: firstHold }
    this.store.runs.put(run)
    this.core.record('process/run-created', input.initiator ?? 'human', { run_id: run.id, process_id: proc.id, version: proc.version, project_id: projectId, stage: run.current_stage_id, run_context: run.run_context }, { kind: 'run', id: run.id })
    // Project processes wait until the project has a decided message topology, which the start process produces
    // (`project-start`; `leit-start` for a Leitprojekt). The default topology every staffed project carries does not count.
    if (proc.kind === 'project' && projectId && !this.core.collaboration.approved(projectId)) {
      const startable = Boolean(this.companyProcess(this.startRoleFor(projectId)))
      if (startable) {
        const waiting = this.save({ ...run, state: 'waiting_project_start' })
        this.core.record('process/waiting-project-start', 'system', { run_id: run.id, project_id: projectId }, { kind: 'run', id: run.id })
        this.ensureProjectStart(projectId, proc)
        return waiting
      }
      this.ctx.logger.warn('companai: the start process for %s is not defined; %s runs without a topology', projectId, run.id)
    }
    if (firstHold) {
      // A run that also waits for an idle company keeps saying so: when the hold runs out it goes to a housekeeping
      // lane, not straight to work.
      const held = this.save({ ...run, state: 'held', ...(input.deferred ? { run_context: { ...run.run_context, deferred: true } } : {}) })
      this.core.record('process/held', 'system', { run_id: run.id, stage_id: firstHold.stage_id, until: firstHold.until }, { kind: 'run', id: run.id })
      return held
    }
    if (input.deferred) {
      // Runs the idle scheduler picks up later (reflection): created now, executed when no stage or meeting is live.
      const deferred = this.save({ ...run, run_context: { ...run.run_context, deferred: true } })
      this.core.record('process/deferred', 'system', { run_id: run.id, process_id: proc.id, reason: 'waits for an idle moment' }, { kind: 'run', id: run.id })
      return deferred
    }
    if (this.autonomous(proc)) this.autoExecute(run.id)
    return run
  }

  /** Deferred runs that nobody executed yet. */
  deferredRuns(): ProcessRun[] {
    return this.store.runs.list({ state: 'running' }).filter(r => r.run_context.deferred === true && !r.waiting_proposal_id)
  }
  /**
   * Give up a deferred run nobody started: the moment it waited for an idle company has passed, and a newer run has
   * taken its place. It never ran, so nothing of it is lost.
   */
  withdrawDeferred(runId: string, reason: string): ProcessRun {
    const run = this.run(runId)
    if (run.run_context.deferred !== true || run.state !== 'running') throw new ProcessError(`run ${runId} is not a deferred run waiting to start`, 'BAD_STATE')
    const { deferred: _d, ...ctx } = run.run_context
    const withdrawn = this.save({ ...run, state: 'aborted', run_context: ctx, last_error: `withdrawn before it started: ${reason}` })
    this.core.record('process/deferred-withdrawn', 'system', { run_id: runId, reason }, { kind: 'run', id: runId })
    return withdrawn
  }

  /** Start a deferred run now (idle scheduler). */
  startDeferred(runId: string, reason: string): void {
    const run = this.run(runId)
    if (run.run_context.deferred !== true || run.state !== 'running') return
    const { deferred: _d, ...ctx } = run.run_context
    this.save({ ...run, run_context: ctx })
    this.core.record('process/deferred-started', 'system', { run_id: runId, reason }, { kind: 'run', id: runId })
    this.autoExecute(runId)
  }

  run(id: string): ProcessRun { return this.store.runs.require(id) }
  /**
   * Runs with everything on them, newest first. The inbox reads `run_context` off these — the interrupt reason,
   * the open questions, the requirements — so this one keeps the working state.
   */
  listRuns(filter: { process_id?: string; project_id?: string; state?: string } = {}, limit?: number): read.RunRow[] {
    // Unbounded unless a caller says otherwise, deliberately: the inbox reads every run to decide what is the
    // human's turn, and a default limit here would quietly drop the oldest failed run off the list of things
    // somebody has to deal with. The limit belongs on the view that shows rows, not on the one that reasons.
    return this.store.runs.list(filter, { orderBy: 'created_at DESC', ...(limit === undefined ? {} : { limit }) }).map(read.runRow)
  }

  /**
   * Runs for a list view: the same rows without the working state each one accumulated (`read.RunListRow`).
   *
   * `run_context` grows without bound — brief, steers, gate feedback, abstracts, whatever a stage put there. On
   * the box it was 69% of a 6.7 MB `runs.list` response whose largest run was 349 KB, and no list view reads any
   * of it: what they want is `topic`, which the flags already carry. A caller that needs one run's full record
   * asks `runDetail`.
   *
   * The limit is real and defaulted rather than accepted and ignored, which is what the API was doing while
   * returning all 277 runs the company had ever started.
   */
  listRunSummaries(filter: { process_id?: string; project_id?: string; state?: string } = {}, limit = LIST_RUNS_LIMIT): read.RunListRow[] {
    return this.store.runs.list(filter, { orderBy: 'created_at DESC', limit }).map(read.runListRow)
  }
  currentStage(run: ProcessRun): Stage | undefined { return run.current_stage_id ? getStage(this.process(run.process_id, run.process_version), run.current_stage_id) : undefined }

  private save(run: ProcessRun): ProcessRun { return this.store.runs.put({ ...run, updated_at: Date.now() }) }

  /** How the engine waits between retries. Injectable so the retry path can be exercised without real seconds. */
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); (t as unknown as { unref?: () => void }).unref?.() })

  /** Serialize all mutations of one run. */
  withRun<T>(runId: string, fn: (run: ProcessRun) => Promise<T>): Promise<T> {
    return this.locks.run(runId, () => fn(this.run(runId)))
  }

  // -- stage execution ---------------------------------------------------------------------
  /** Execute the current stage in the background; returns the job immediately. */
  executeStage(runId: string, requestedBy = 'human'): { job: Job; done: Promise<Job> } {
    const run = this.run(runId)
    if (!canExecute(run)) throw new ProcessError(`Run ${runId} cannot execute (state=${run.state}${run.waiting_proposal_id ? `, waiting on ${run.waiting_proposal_id}` : ''})`, 'NOT_RUNNABLE')
    const stage = this.currentStage(run)!
    return this.core.startJob('stage-execution', `Execute ${stage.display_name} for ${run.process_id}`, requestedBy, { run_id: runId, stage_id: stage.id }, async job => {
      const stageRun = await this.executeStageNow(runId, job.id)
      return { stage_run_id: stageRun.id, state: stageRun.state, artefact_ids: stageRun.artefact_ids, cost_usd: stageRun.cost_usd }
    })
  }

  async executeStageNow(runId: string, jobId?: string): Promise<StageRun> {
    const { run, proc, stage, stageRun, reworking } = await this.withRun(runId, async run => {
      if (!canExecute(run)) throw new ProcessError(`Run ${runId} cannot execute (state=${run.state})`, 'NOT_RUNNABLE')
      const proc = this.process(run.process_id, run.process_version)
      const stage = getStage(proc, run.current_stage_id!)
      // The tokens are read before the attempt counter moves. The check inside the try below is for a cap reached
      // while the stage runs; reaching here already over the cap — which is what resuming a `blocked_usage` run
      // without raising it does — used to bump `stage_attempt`, write a `StageRun` that never ran a step, cancel it
      // and write another `process/blocked-usage` record, every time. `stage_attempt` is load-bearing for the
      // training data: an Attempt is one `stage_run_id`, so an attempt with execution facts and no work behind it
      // is a lie in the export. The run keeps the block it already had and says so instead.
      const overCap = this.usageBlock(run, stage.id)
      if (overCap) {
        this.save({ ...run, state: 'blocked_usage', last_error: overCap.message, run_context: { ...run.run_context, usage_block: overCap.details } as never })
        this.core.record('process/blocked-usage', 'system', { run_id: run.id, stage_id: stage.id, ...overCap.details, before_attempt: true }, { kind: 'run', id: run.id })
        throw overCap
      }
      const attempt = (run.stage_attempt[stage.id] ?? 0) + 1
      const stageRun: StageRun = { id: newId('stg'), run_id: run.id, stage_id: stage.id, attempt, state: 'running', artefact_ids: [], cost_usd: 0, started_at: Date.now() }
      this.store.stageRuns.put(stageRun)
      // The gate's rework marker is spent here, by the execution it asked for: a rework that itself falls over is
      // resumed like any other failure, and that resume must keep the steps this attempt got through.
      const reworking = (run.run_context.rework_stage as string | undefined) === stage.id
      const { rework_stage: _spent, ...restContext } = run.run_context
      // The reason the run stopped last time goes with the attempt that answers it. It used to be cleared only by
      // `resume`, so a run executed again from the console kept displaying the error that killed it days earlier —
      // one of them named a `Requirement` that had been removed from the process in the meantime, and read as a
      // live block on a stage that nothing was blocking.
      run = this.save({ ...run, state: 'executing', last_error: undefined as never, stage_attempt: { ...run.stage_attempt, [stage.id]: attempt }, ...(reworking ? { run_context: restContext } : {}) })
      this.core.record('process/stage-started', run.initiator ?? 'system', { run_id: run.id, stage_id: stage.id, attempt, stage_run_id: stageRun.id, job_id: jobId }, { kind: 'run', id: run.id })
      return { run, proc, stage, stageRun, reworking }
    })

    // A rework starts from a digest of what the stage has produced so far, not from fifty listed versions.
    if (reworking) { try { await this.digestStageArtefacts(run.id, stage.id) } catch (error) { this.ctx.logger.warn('companai: stage digest failed for %s/%s: %o', run.id, stage.id, error) } }
    const abort = new AbortController()
    this.aborts.set(runId, abort)
    // Declared out here so the catch below can keep them: a stage stopped by a Usage cap published its work before
    // it stopped, and a stage run that forgot the artefacts would throw that away (ADR 0016).
    const produced: string[] = []
    let cost = 0
    try {
      // Budget bites first: pessimistic pre-flight for the whole worker batch.
      const promptChars = renderManagementCard(stage).length + (proc.global_context?.length ?? 0) + 4000
      // Pre-flight on the most expensive tier any step of this stage will run on.
      const routes = (stage.steps.length ? stage.steps : [{ agent_role: stage.owner }]).map(st => this.core.specialists.routeFor(this.core.specialists.resolveActor((st as Step).agent_role ?? stage.owner, run.project_id), this.core.route()))
      const dearest = routes.sort((a, b) => this.core.tokenPrice(b) - this.core.tokenPrice(a))[0] ?? this.core.route()
      this.core.preflight(run.id, dearest, Math.max(1, stage.steps.length), promptChars, stage.id)
      // And the tokens. Unlike Spend this is read, not reserved: what the stage already spent is known exactly, and
      // a stage admitted with room left overshoots by at most the turn in flight (ADR 0016).
      const blockedBefore = this.usageBlock(run, stage.id)
      if (blockedBefore) throw blockedBefore

      // A stage with no steps of its own runs as one step, `work`, and gets what a declared step gets by default: no
      // clock. It kept the first rewrite's ten minutes long after steps lost theirs (see `timeout_seconds` in the
      // domain), and an experiment-series full-run stage written without steps was cut off at 600 s mid-training on
      // the box, publishing nothing. A stage that needs a deadline declares a step and sets one.
      const declared = stage.steps.length ? stage.steps : [{ id: 'work', name: stage.display_name, description: stage.metadata.description, inputs: [], outputs: [], timeout_seconds: 0, max_continuations: 0, allowed_tools: [], tool_sets: [], expected_artefact_kinds: [], expected_artefact_types: [], agent_role: stage.owner } as Step]
      // `for_each: participants` fans a step out to every actor named in run_context.participants (parallel).
      const participants = (run.run_context.participants as string[] | undefined) ?? []
      // Which fanned-out step came from which declared step: what makes the branches of one fan-out siblings below.
      const fanOf = new Map<string, string>()
      const steps = declared.flatMap(st => st.for_each === 'participants'
        ? participants.map(a => { const id = `${st.id}@${a}`; fanOf.set(id, st.id); return { ...st, id, agent_role: a as never, parallel_group: st.parallel_group ?? `foreach-${st.id}` } })
        : [st])
      if (declared.some(st => st.for_each) && !participants.length) throw new ProcessError(`stage ${stage.id} fans out over participants but run_context.participants is empty`, 'BAD_REQUEST')
      // A stage executed again after it fell over keeps the steps that had already succeeded: their work is done and
      // their artefacts are published, so running them again spends a persona's turn to produce the same thing twice.
      // A rework after a blocked gate is the other case and re-runs everything: there the feedback is binding on the
      // stage as a whole, and a step that passed under the old reading of the work may not pass under the new one.
      // A rework skips the steps whose deliverables the jury has already accepted: their publish would be
      // refused anyway (the type is frozen), so the turn would buy nothing. "Their deliverables" are what the step
      // actually published (latest of each), not the one key its declaration owes: on the box a step with one kind
      // and no type published a fact sheet the jury accepted and the deliverable it blocked, the fact sheet took the
      // step's own id as its key, the key was frozen, and the step was skipped with its blocked work unreworked.
      const frozenKeys = new Set(Object.keys((run.run_context.accepted_deliverables ?? {})[stage.id] ?? {}))
      const published = reworking ? read.latestPerTitle(this.typeUntyped(stage, this.store.artefacts.list({ run_id: run.id, stage_id: stage.id })).filter(a => !a.meeting_id && a.step_id !== 'reflection' && !a.tags.includes('salvage') && !a.tags.includes('superseded'))) : []
      const settledByFreeze = (st: Step): boolean => { const mine = published.filter(a => a.step_id === st.id); return mine.length > 0 && mine.every(a => frozenKeys.has(deliverableKey(a))) }
      const settled = reworking ? new Set(steps.filter(settledByFreeze).map(st => st.id)) : this.stepsSettled(run, stage.id, stageRun.id)
      const pending = steps.filter(st => !settled.has(st.id))
      if (settled.size) this.core.record('process/steps-kept', 'system', { run_id: run.id, stage_id: stage.id, stage_run_id: stageRun.id, kept: [...settled], rerunning: pending.map(st => st.id) }, { kind: 'run', id: run.id })
      const groups = groupSteps(pending)
      const outcomes: StepRun[] = []
      // The stage takes its personas: while it runs, each of them answers at most a few messages per gap between
      // groups, so a busy inbox cannot eat the stage. Leaving gives them back and releases whatever was parked.
      const leaveStage = this.core.scheduler.enterStage(steps.map(st => this.core.specialists.resolveActor(st.agent_role ?? stage.owner, run.project_id).actor))
      try {
        for (const group of groups) {
          const results = await mapLimit(group, this.core.config.agents.maxParallel, step => {
            // One persona does one thing at a time: steps of the same persona (and its message replies) serialise on its lock.
            const actor = this.core.specialists.resolveActor(step.agent_role ?? stage.owner, run.project_id)
            return this.core.scheduler.actorLock.run(actor.actor, waitedMs => this.runStep(run, proc, stage, stageRun, step, actor, produced, abort.signal, waitedMs))
          })
          for (const r of results) { produced.push(...r.artefact_ids); cost += r.cost_usd }
          outcomes.push(...results)
          if (abort.signal.aborted) break
          // Between groups: the turns that just ran may have spent the last of the run's tokens. They wrapped up and
          // published; what stops here is the next group.
          const out = this.usageBlock(this.run(runId), stage.id)
          if (out) throw out
        }
      } finally { leaveStage() }
      // A fan-out is a poll, not a chain. One persona that could not answer does not throw away the answers the
      // others gave: as long as a branch of the same fan-out published something, the stage has its look-back and
      // the branches that fell over are recorded rather than fatal. A step that stands alone is fatal as before.
      const failed: string[] = []
      const partial: string[] = []
      for (const r of outcomes) {
        if (r.state !== 'failed') continue
        const fan = fanOf.get(r.step_id)
        const answered = fan !== undefined && outcomes.some(o => fanOf.get(o.step_id) === fan && o.artefact_ids.length > 0)
        ;(answered ? partial : failed).push(`${r.step_id}: ${r.error ?? 'failed'}`)
      }
      if (partial.length) this.core.record('process/stage-partial', 'system', { run_id: run.id, stage_id: stage.id, stage_run_id: stageRun.id, tolerated: partial, fatal: failed }, { kind: 'run', id: run.id })
      // What the stage learned before it stopped, written down while it is known. A stage that fails hands the next
      // attempt a starting point instead of an error string; without this the work of every step that did finish is
      // reachable only by reading the run's step rows.
      if (failed.length || partial.length) {
        const salvaged = this.salvage(run, proc, stage, stageRun, outcomes, failed, partial)
        if (salvaged) produced.push(salvaged)
      }
      const finished = await this.withRun(runId, async run => {
        // A human interrupt (or abort) that arrived while the steps ran wins over the stage outcome.
        const halted = run.state === 'interrupted' || run.state === 'aborted' || abort.signal.aborted
        // The company going down is not the stage failing — the same reading the catch below applies, needed here
        // too because a turn cut off by the teardown does not always throw: the agent reports `aborted
        // ({"kind":"disposed"})` as its result, the step records it as an ordinary failure, and the stage used to
        // aggregate that into a failed run. On the box a restart left the `reflect` stage of a live project marked
        // failed for exactly this. Every fatal step has to be the shutdown for this to hold: one real failure
        // beside it is a stage that failed, whatever else happened at the same moment.
        const shutdown = !halted && failed.length > 0 && failed.every(f => policy.shuttingDown(f))
        // So does the run having moved on. A stage execution can outlive the gate that judged its stage — a restart
        // re-executes a stage whose earlier attempt is still in flight, and the straggler lands after the gate was
        // approved and the run advanced or completed. Its artefacts are kept on its own stage run, but it may not
        // write the run back to `running`: doing so resurrected a completed run, and the auto-advance that followed
        // then failed it for having no current stage, so a run that did its job and was approved read as broken.
        const late = !halted && (run.current_stage_id !== stage.id || run.state === 'completed')
        const sr = this.store.stageRuns.put({ ...stageRun, state: halted || late || shutdown ? 'cancelled' : failed.length ? 'failed' : 'done', artefact_ids: produced, cost_usd: cost, ended_at: Date.now(), ...(halted ? { error: `stage ${run.state} before it finished` } : late ? { error: `the run had already moved on to ${run.current_stage_id ?? 'the end of its process'}` } : shutdown ? { error: `stopped while the company was shutting down: ${failed.join('; ')}` } : failed.length ? { error: failed.join('; ') } : {}) })
        // A run stopped by the teardown is left `executing`, which is what `recovery.ts` looks for on the next
        // boot; writing `failed` here is what made a deploy leave a page of runs reading as broken work.
        if (!halted && !late && !shutdown) this.save({ ...run, state: failed.length ? 'failed' : 'running', ...(failed.length ? { last_error: failed.join('; ') } : {}) })
        if (late) this.core.record('process/stage-late', 'system', { run_id: run.id, stage_id: stage.id, stage_run_id: sr.id, artefact_ids: produced, cost_usd: cost, run_state: run.state, current_stage_id: run.current_stage_id ?? null }, { kind: 'run', id: run.id })
        else this.core.record(halted ? 'process/stage-halted' : shutdown ? 'process/stage-stopped' : failed.length ? 'process/stage-failed' : 'process/stage-executed', 'system', { run_id: run.id, stage_id: stage.id, stage_run_id: sr.id, artefact_ids: produced, cost_usd: cost, errors: failed, state: halted ? run.state : undefined }, { kind: 'run', id: run.id })
        return sr
      })
      // A stage that got all the way through is the evidence the counter was waiting for. Without this reset the
      // "three restarts in a row" cap counts restarts over the run's whole life instead, so a long-lived run is
      // eventually failed for good by three unlucky deploys that were weeks apart and each recovered cleanly.
      if (finished.state === 'done') this.clearRestartRecoveries(runId)
      if (this.autonomous(proc) && finished.state === 'done') void this.autoAdvance(runId)
      return finished
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return this.withRun(runId, async run => {
        const blocked = error instanceof BudgetExceededError
        const outOfTokens = error instanceof UsageExceededError
        // The company going down is not the stage failing. A turn that asks for an agent while the plugin tree is
        // being torn down is told there is no agent factory, or that its scope is disposed, and that error used to
        // be written onto the run as its reason for failing — so every stop of the box left a page of runs that
        // read as broken work and had to be resumed by hand. The stage run records what happened; the run is left
        // `executing`, which is exactly what `recovery.ts` looks for on the next boot.
        const shutdown = policy.shuttingDown(message)
        const halted = run.state === 'interrupted' || run.state === 'aborted'
        // A stage stopped by a Usage cap keeps what its turns published — the wrap-up is why there is something there
        // — but it is `cancelled`, never `done`: later step groups never ran, and `done` is what tells a restart the
        // stage is ready to propose its gate.
        const sr = this.store.stageRuns.put({ ...stageRun, state: outOfTokens || shutdown ? 'cancelled' : 'failed', artefact_ids: [...stageRun.artefact_ids, ...produced], cost_usd: cost, ended_at: Date.now(), error: shutdown ? `stopped while the company was shutting down: ${message}` : message })
        if (!halted && !shutdown) this.save({ ...run, state: outOfTokens ? 'blocked_usage' : blocked ? 'blocked_budget' : 'failed', last_error: message, ...(outOfTokens ? { run_context: { ...run.run_context, usage_block: (error as UsageExceededError).details } as never } : {}) })
        if (shutdown) this.core.record('process/stage-stopped', 'system', { run_id: run.id, stage_id: stage.id, stage_run_id: sr.id, error: message, artefact_ids: produced }, { kind: 'run', id: run.id })
        else this.core.record(outOfTokens ? 'process/blocked-usage' : blocked ? 'process/blocked-budget' : 'process/stage-failed', 'system', { run_id: run.id, stage_id: stage.id, error: message, ...(blocked ? (error as BudgetExceededError).details : outOfTokens ? (error as UsageExceededError).details : {}) }, { kind: 'run', id: run.id })
        return sr
      })
    } finally {
      if (this.aborts.get(runId) === abort) this.aborts.delete(runId)
    }
  }

  /**
   * The steps of this stage that already finished in an earlier attempt at it. Their artefacts are published and
   * their work is in the run; what re-running them would buy is a second copy. Only `done` counts — a step that was
   * cancelled or failed is exactly the one the new attempt exists for.
   */
  /**
   * The steps of this stage that already finished, so a re-execution after a failure need not run them again.
   * Only attempts *after the last gate block* count: what a blocked attempt published is exactly what the gate
   * refused, and a resume that reused it would hand the jury the same bytes. On the box a rework was parked for a
   * deploy before its first turn; the resume kept the blocked attempt's `proposal`, ran nothing, and the gate blocked
   * byte-identical work twice more.
   */
  /**
   * The newest earlier attempt at this step that the engine refused on its deliverable contract (no artefact, or the
   * owed kind/type missing), with what it did publish. A model or provider error is not this: nothing to correct there.
   */
  private lastRefusedAttempt(runId: string, stage: Stage, stepId: string, exceptStepRunId: string): LastAttempt | undefined {
    const stageRuns = this.store.stageRuns.list({ run_id: runId, stage_id: stage.id })
    const byStageRun = new Map(stageRuns.map(sr => [sr.id, sr.attempt]))
    const prior = stageRuns.flatMap(sr => this.store.stepRuns.list({ stage_run_id: sr.id })).filter(st => st.step_id === stepId && st.id !== exceptStepRunId && st.state === 'failed' && !!st.error && /^(missing expected artefact|step produced no artefact)/.test(st.error)).sort((a, b) => a.started_at - b.started_at)
    const last = prior[prior.length - 1]
    if (!last) return undefined
    const artefacts = last.artefact_ids.map(id => this.store.artefacts.get(id)).filter((a): a is Artefact => !!a).map(a => ({ id: a.id, title: a.title, artefact_type: a.artefact_type, kind: a.kind }))
    return { error: last.error!, attempt: byStageRun.get(last.stage_run_id) ?? 0, artefacts }
  }

  private stepsSettled(run: ProcessRun, stageId: string, exceptStageRunId: string): Set<string> {
    const out = new Set<string>()
    const feedback = ((run.run_context.gate_feedback as Record<string, GateFeedbackEntry[]> | undefined) ?? {})[stageId] ?? []
    const blockedAttempt = feedback.length ? feedback[feedback.length - 1]!.attempt : 0
    for (const sr of this.store.stageRuns.list({ run_id: run.id, stage_id: stageId })) {
      if (sr.id === exceptStageRunId || sr.attempt <= blockedAttempt) continue
      for (const st of this.store.stepRuns.list({ stage_run_id: sr.id })) if (st.state === 'done') out.add(st.step_id)
    }
    return out
  }

  /**
   * What a stage learned before it stopped, as an artefact the next attempt (and the next stage) can read.
   *
   * A failed stage used to leave a single error string on the run, so everything the steps that did finish found was
   * reachable only by reading step rows nobody reads. The salvage note is the stage's own account of itself: which
   * steps got through and what they published, which fell over and why, and — for a fan-out — who answered and who
   * did not. It is published under the stage, so the gate and the next attempt see it with the rest of the work.
   */
  private salvage(run: ProcessRun, proc: Process, stage: Stage, stageRun: StageRun, outcomes: StepRun[], failed: string[], partial: string[]): string | undefined {
    try {
      const done = outcomes.filter(o => o.state === 'done')
      const lines = [
        `# What \`${stage.display_name}\` learned before it stopped`, '',
        `Attempt ${stageRun.attempt} of stage \`${stage.id}\` in run \`${run.id}\` (${proc.id}).`, '',
        '## Done', ...(done.length ? done.map(o => `- \`${o.step_id}\` by ${o.actor}: ${o.summary?.slice(0, 600) ?? 'no summary'}${o.artefact_ids.length ? ` — published ${o.artefact_ids.map(id => `\`${id}\``).join(', ')}` : ''}`) : ['- nothing finished']),
        '', '## Did not finish', ...(failed.length ? failed.map(f => `- ${f}`) : ['- none']),
        ...(partial.length ? ['', '## Missing from the fan-out (the stage carried on without them)', ...partial.map(f => `- ${f}`)] : []),
        '', '## For the next attempt',
        'The steps listed under **Done** have published their work and are not run again unless the gate blocks this stage.',
        'What is open is the list under **Did not finish**; start there rather than from the beginning.',
      ]
      const art = this.core.publishArtefact({
        process_id: proc.id, process_version: proc.version, stage_id: stage.id, step_id: 'salvage', run_id: run.id,
        kind: 'markdown', title: `Salvage — ${stage.display_name} (attempt ${stageRun.attempt})`, content: lines.join('\n'),
        created_by: 'system', participants: [], lineage: [...stageRun.artefact_ids], tags: ['salvage'],
        ...(run.project_id ? { project_id: run.project_id } : {}),
      })
      this.core.record('process/stage-salvaged', 'system', { run_id: run.id, stage_id: stage.id, stage_run_id: stageRun.id, artefact_id: art.id, done: done.length, failed: failed.length, partial: partial.length }, { kind: 'run', id: run.id })
      return art.id
    } catch (error) { this.ctx.logger.warn('companai: could not write the salvage note for %s/%s: %o', run.id, stage.id, error); return undefined }
  }

  /**
   * Run one step until the tool sets say it is done: one run of it, a bounded retry of a transient provider failure
   * that produced nothing, and continuations while a check still reports work outstanding. Every one of those
   * decisions is `steppolicy`'s; this method does the I/O around them. The actor arrives resolved, because the
   * caller needed it to take the persona's lock.
   */
  private async runStep(run: ProcessRun, proc: Process, stage: Stage, stageRun: StageRun, step: Step, actor: ReturnType<Companai['specialists']['resolveActor']>, priorInStage: string[], signal?: AbortSignal, waitedMs = 0): Promise<StepRun> {
    if (signal?.aborted) return this.store.stepRuns.put({ id: newId('stp'), stage_run_id: stageRun.id, run_id: run.id, step_id: step.id, actor: actor.actor, state: 'failed', artefact_ids: [], cost_usd: 0, input_tokens: 0, output_tokens: 0, tool_calls: 0, tools_used: {}, tool_errors: 0, tools_failed: {}, tool_refusals: 0, started_at: Date.now(), ended_at: Date.now(), error: 'run interrupted before the step started' })
    if (actor.instance) actor.instance = await this.core.staffing.ensureStaffed(actor.instance, run)
    // Re-read the run: steers and answered questions that arrived while earlier steps of this stage ran must be visible.
    run = this.store.runs.get(run.id) ?? run
    this.core.scheduler.beginStep(actor.actor, `step ${step.id} of ${run.process_id} (run ${run.id})`)
    try {
      // Continuations: the agent said it was finished (or stopped without publishing), a tool set can see whether the work
      // is done (deterministic check). While the check reports progress the step is run again — same step, same persona,
      // the message in the prompt, its own step run — bounded by the step's max_continuations. A step run that moved the
      // check but published nothing is progress, not a failure: the tool set's rows are the work product.
      const sets = this.toolSetsFor(proc, stage, step).map(name => this.toolSets.get(name)!)
      const hasCheck = sets.some(t => t.check)
      // On the run as it is now, not as it was when the stage started: a check that reads `run_context` (the
      // process-change tool set looks for `proposed_process`) saw the stale copy and sent a step back for work its
      // last turn had just recorded.
      const check = () => { const fresh = this.store.runs.get(run.id) ?? run; return sets.map(t => t.check?.({ run: fresh, proc, stage, step, actor: actor.actor })).find(Boolean) }
      let before = check()
      // A provider hiccup (LM Studio 500 on a malformed tool call, a dropped stream, an idle timeout) before any progress
      // is retried with a fresh agent a bounded number of times; the human is asked only when the error persists.
      const withRetries = async (prior: string[], continuation?: { n: number; reason: string }): Promise<StepRun> => {
        let out = await this.runStepTurn(run, proc, stage, stageRun, step, prior, actor, signal, continuation, continuation ? 0 : waitedMs)
        for (let retry = 1; policy.retryStep(asStepOutcome(out), retry, signal?.aborted); retry++) {
          // `failed_step_run_id` is what ties the repeat to the run of the step it repeats: each try writes its own
          // StepRun and its own Traces, so without this link a retried step reads as several independent tries.
          this.core.record('process/step-retried', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, failed_step_run_id: out.id, retry, of: policy.STEP_TRANSIENT_RETRIES, error: out.error }, { kind: 'run', id: run.id })
          await this.sleep(policy.retryDelayMs(retry))
          run = this.store.runs.get(run.id) ?? run
          out = await this.runStepTurn(run, proc, stage, stageRun, step, prior, actor, signal, continuation, 0)
        }
        return out
      }
      let done = await withRetries(priorInStage)
      for (let n = 1; !signal?.aborted; n++) {
        const after = check()
        // Any failure after real progress (no artefact, a model or provider error mid-way) keeps what was done and continues;
        // a failure with no progress stays a failure for the human to resume. Progress is judged only where a tool set can
        // judge it (a check exists): the check moved, or the agent worked the tools.
        if (policy.progressDespiteFailure(asStepOutcome(done), { has: hasCheck, before, after })) {
          done = this.store.stepRuns.put({ ...done, state: 'done', error: undefined as never, summary: `${done.summary ? `${done.summary} ` : ''}(progress despite: ${done.error ?? 'no artefact'}; ${after ?? 'the tool set reports the work complete'})` })
          this.core.record('process/step-progress', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, step_run_id: done.id, before, after: after ?? null, error: done.error ?? null }, { kind: 'run', id: run.id })
        }
        if (!after || !policy.continues(asStepOutcome(done), { after, n, maxContinuations: step.max_continuations })) break
        this.core.record('process/step-continued', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, previous_step_run_id: done.id, continuation: n, reason: after }, { kind: 'run', id: run.id })
        run = this.store.runs.get(run.id) ?? run
        before = after
        done = await withRetries([...priorInStage, ...done.artefact_ids], { n, reason: after })
      }
      return done
    } finally { this.core.scheduler.endStep(actor.actor) }
  }

  /** One turn of one step: this persona, this prompt, one agent turn, whatever it published. */
  private async runStepTurn(run: ProcessRun, proc: Process, stage: Stage, stageRun: StageRun, step: Step, priorInStage: string[], actor: ReturnType<Companai['specialists']['resolveActor']>, signal?: AbortSignal, continuation?: { n: number; reason: string }, waitedMs = 0): Promise<StepRun> {
    const stepRun: StepRun = { id: newId('stp'), stage_run_id: stageRun.id, run_id: run.id, step_id: step.id, actor: actor.actor, state: 'running', artefact_ids: [], cost_usd: 0, input_tokens: 0, output_tokens: 0, tool_calls: 0, tools_used: {}, tool_errors: 0, tools_failed: {}, tool_refusals: 0, waited_ms: waitedMs, max_tokens: this.core.maxTokensFor(this.core.specialists.routeFor(actor, this.core.route())), started_at: Date.now() }
    this.store.stepRuns.put(stepRun)
    this.core.emitEphemeral('process/step-started', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, step_run_id: stepRun.id }, { kind: 'run', id: run.id })
    const published: string[] = []
    const tools = this.stepTools(run, proc, stage, step, actor.actor, published, stepRun)
    const recall = actor.instance ? this.core.specialists.renderRecall(await this.core.specialists.recall(actor.instance.id, `${stage.metadata.description} ${step.name} ${step.description ?? ''}`, this.core.config.memory.maxPerScope, { process_id: proc.id, stage_id: stage.id }), this.core.config.memory.promptChars) : ''
    const priorArtefacts = this.store.artefacts.list({ run_id: run.id }, { orderBy: 'created_at ASC' })
    const leitCharter = run.project_id ? renderLeitCharter(this.store.projects.get(run.project_id)) : ''
    const persona = this.core.specialists.prompt(actor, [
      { title: 'Process', text: renderProcessOverview(proc) },
      { title: 'Current stage (management card)', text: renderManagementCard(stage) },
      ...(recall ? [{ title: 'Your relevant memory', text: recall }] : []),
      ...(this.core.guidelines.onDemandNote() ? [{ title: 'Guidelines available on demand', text: this.core.guidelines.onDemandNote() }] : []),
      ...(this.core.templates.promptSection({ ...(run.project_id ? { project_id: run.project_id } : {}), process_id: proc.id, stage_id: stage.id, step_id: step.id }) ? [{ title: 'Templates', text: this.core.templates.promptSection({ ...(run.project_id ? { project_id: run.project_id } : {}), process_id: proc.id, stage_id: stage.id, step_id: step.id }) }] : []),
      ...(run.project_id ? [{ title: 'Project folder', text: `Project root: \`${this.core.workspace.rootFor(run.project_id)}\` — this is your cwd; relative paths resolve against it. Your personal workspace for notes and scratch files is \`${actor.actor.includes(':') ? relative(this.core.workspace.rootFor(run.project_id), this.core.workspace.personaDir(run.project_id, actor.actor)) : '.'}/\`. Working files, data, code and results live there per the project-folder-structure guideline. A write outside the project folder does not happen and asks nobody: you are told so in the tool's own result, and you either write inside the folder or call companai_request_write with the path and why the work needs it.` }] : []),
      ...(run.project_id && this.core.workspace.protectionBriefing(run.project_id, run.id) ? [{ title: 'Protected folders', text: this.core.workspace.protectionBriefing(run.project_id, run.id) }] : []),
      ...(leitCharter ? [{ title: 'Leitprojekt charter', text: leitCharter }] : []),
    ], undefined, { process_id: proc.id, stage_id: stage.id, explicit: [...proc.guidelines, ...stage.guidelines] })
    const cwd = run.project_id ? this.core.workspace.cwdFor(run.project_id, actor.actor) : undefined
    const guard = run.project_id ? this.core.workspace.guardFor({ project_id: run.project_id, actor: actor.actor, cwd: cwd!, run_id: run.id, step_run_id: stepRun.id }) : undefined
    const readOnlyRoots = run.project_id ? this.core.workspace.readOnlyRootsFor(run.project_id, run.id) : []
    if (run.project_id) this.core.collaboration.ensureTopology(run.project_id)
    const inbox = run.project_id ? this.core.collaboration.inboxDigest(run.project_id, actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, step_run_id: stepRun.id }) : ''
    const prompt = buildStepPrompt(run, stage, step, priorArtefacts, priorInStage, inbox, continuation, run.project_id ? this.assignerFor(run, stage, actor.actor) : undefined, continuation ? undefined : this.lastRefusedAttempt(run.id, stage, step.id, stepRun.id), this.previousOccurrenceArtefacts(run))
    const route = this.core.specialists.routeFor(actor, this.core.route())
    // What the model behind this route can write in one answer. Nobody staffs it (ADR 0016).
    const maxTokens = this.core.maxTokensFor(route)
    const before = this.core.store.ledger.sum({ step_run_id: stepRun.id })
    const result = await this.core.runAgent(
      { label: `${run.id}/${stage.id}/${step.id}`, persona, route, ...(this.core.specialists.tierNameFor(actor) ? { tier: this.core.specialists.tierNameFor(actor)! } : {}), allowTools: [...new Set([...actor.role.tools, ...step.allowed_tools])], scopedTools: tools, outputSchema: STEP_RESULT_SCHEMA, parentSession: undefined as never, priority: this.core.priorityOf(run), maxTokens, ...(cwd ? { cwd } : {}), ...(guard ? { guard } : {}), ...(readOnlyRoots.length ? { readOnlyRoots } : {}),
        // The tokens this stage may spend, watched from inside the turn: an answer that crosses the cap closes the
        // turn's tools, so the step publishes what it has and the run stops before the *next* turn (ADR 0016).
        outOfTokens: this.outOfTokensFor(run, stage.id),
        // A `Raise` lasts as long as the agent that asked for it. It is only ever offered where the Endpoint reports
        // no maximum of its own; where it reports one, the persona is already writing at the model's own ceiling.
        onCeilingRaise: (next, reason) => {
          this.core.record('budget/answer-ceiling-raised', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, step_run_id: stepRun.id, from: maxTokens, to: next, reason: reason.slice(0, 400) }, { kind: 'run', id: run.id })
        },
      },
      prompt, { run_id: run.id, stage_id: stage.id, stage_run_id: stageRun.id, step_run_id: stepRun.id, actor: actor.actor },
      {
        // 0 seconds is a step with no clock — the default. `timeoutMs` 0 reaches the runner as "untimed".
        timeoutMs: step.timeout_seconds * 1000, ...(signal ? { signal } : {}),
        onText: delta => this.core.emitEphemeral('process/step-delta', actor.actor, { run_id: run.id, step_id: step.id, delta }, { kind: 'run', id: run.id }),
        // What the persona is doing, while it does it. A tool-using model writes no prose until it is finished, so a
        // console watching only the text saw an empty panel for the whole stage and a summary at the end.
        onToolCall: (name: string, args: string) => this.core.emitEphemeral('process/step-tool', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, tool: name, detail: toolDetail(args) }, { kind: 'run', id: run.id }),
        onEvent: event => {
          const e = event as unknown as { type: string; data?: Record<string, unknown> }
          if (e.type !== 'tool/result') return
          const d = e.data ?? {}
          const msg = d.message as { content?: unknown } | undefined
          const blocks = Array.isArray(msg?.content) ? msg.content as { content?: unknown }[] : []
          const text = blocks.flatMap(b => Array.isArray(b.content) ? (b.content as { text?: string }[]).map(x => x.text ?? '') : []).join(' ').replace(/\s+/g, ' ').trim()
          this.core.emitEphemeral('process/step-tool-result', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, tool: String(d.name ?? ''), detail: text.slice(0, 300), chars: text.length }, { kind: 'run', id: run.id })
        },
      },
    )
    const structured = result.structured as { summary?: string; artefact_ids?: string[]; open_questions?: string[] } | undefined
    const spent = this.core.store.ledger.sum({ step_run_id: stepRun.id }).cost_usd - before.cost_usd
    const artefactIds = [...new Set([...published, ...(structured?.artefact_ids ?? []).filter(id => this.store.artefacts.has(id))])]
    let error = result.error
    // What the jury has already accepted from this stage, which the publish tool refuses to let a step publish
    // again. Read once: both the no-artefact guard and the type check below turn on it.
    const frozenHere = (this.run(run.id).run_context.accepted_deliverables ?? {})[stage.id] ?? {}
    // A step that owes only deliverables the jury froze has nothing left to publish, and publishing nothing is the
    // correct outcome rather than an empty-handed one. Without this it was failed for producing no artefact — the
    // guard ran before the type check that knows about freezing — and it is reachable whenever the frozen
    // deliverable was published by a *different* step of the stage, because then the rework does not skip this one.
    const owesOnlyFrozen = step.expected_artefact_types.length > 0 && step.expected_artefact_types.every(t => frozenHere[t])
    if (!error && artefactIds.length === 0 && !owesOnlyFrozen) error = 'step produced no artefact (findings must be published with companai_publish_artefact)'
    if (step.expected_artefact_kinds.length && !error) {
      const kinds = new Set(artefactIds.map(id => this.store.artefacts.require(id).kind))
      const missing = step.expected_artefact_kinds.filter(k => !kinds.has(k as ArtefactKind))
      if (missing.length) error = `missing expected artefact kinds: ${missing.join(', ')}`
    }
    // The format is not the thing: a step that owes a feasibility memo has not delivered it by publishing some markdown.
    // A type the jury already accepted is delivered: it is frozen, the publish tool refuses it, and a step that owed it
    // and one other thing could satisfy neither rule at once — the box's `implement` was failed four attempts running
    // for not republishing the note the gate had frozen.
    if (step.expected_artefact_types.length && !error) {
      const types = new Set(artefactIds.map(id => this.store.artefacts.require(id).artefact_type).filter(Boolean))
      const missing = step.expected_artefact_types.filter(t => !types.has(t) && !frozenHere[t])
      if (missing.length) error = `missing expected artefact types: ${missing.join(', ')}`
    }
    const done: StepRun = {
      ...stepRun, state: error ? 'failed' : 'done', artefact_ids: artefactIds, cost_usd: spent, input_tokens: result.usage.input_tokens, output_tokens: result.usage.output_tokens, tool_calls: result.toolCalls.length, tools_used: result.toolCalls.reduce<Record<string, number>>((acc, c) => { acc[c.name] = (acc[c.name] ?? 0) + 1; return acc }, {}),
      tool_errors: result.toolErrors, tools_failed: result.toolsFailed, tool_refusals: result.toolRefusals, ...(result.submitSchemaValid !== undefined ? { submit_schema_valid: result.submitSchemaValid } : {}),
      agent_session_id: result.sessionId, ended_at: Date.now(), max_tokens: maxTokens, ...(result.turnEnd === 'max-tokens' ? { truncated: true } : {}), ...(result.queuedMs !== undefined ? { queued_ms: result.queuedMs } : {}), ...(structured?.summary ? { summary: structured.summary } : result.text ? { summary: result.text.slice(0, 2000) } : {}), ...(error ? { error } : {}),
    }
    this.store.stepRuns.put(done)
    if (actor.instance && !run.participants.includes(actor.actor)) this.store.runs.update(run.id, r => ({ ...r, participants: [...r.participants, actor.actor] }))
    if (structured?.open_questions?.length) {
      const asked = structured.open_questions.map(q => ({ id: newId('job').replace('job_', 'q_'), text: q, stage_id: stage.id, step_id: step.id, actor: actor.actor, asked_at: Date.now() }))
      runctx.patch(this.store, run.id, c => ({ open_questions: [...runctx.questions(c), ...asked] }))
      this.core.record('process/questions-asked', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, questions: asked.map(q => ({ id: q.id, text: q.text })) }, { kind: 'run', id: run.id })
      if (!hasCompanyRole(proc, 'human_question')) { try { this.triageQuestions(run, asked, actor.actor) } catch (error) { this.ctx.logger.warn('companai: question triage failed: %o', error) } }
    }
    this.core.record(error ? 'process/step-failed' : 'process/step-done', actor.actor, { run_id: run.id, stage_id: stage.id, step_id: step.id, step_run_id: done.id, artefact_ids: artefactIds, cost_usd: spent, tokens: result.usage, tool_calls: result.toolCalls.length, turn_end: result.turnEnd, error: error ?? null, summary: done.summary }, { kind: 'run', id: run.id }, result.sessionId)
    return done
  }

  /**
   * The tool surface an actor holds while it works inside a run.
   *
   * A step is the ordinary case, but a gate discussion's worker and a meeting worker do the same kind of work in
   * the same run without being a step; they say so here instead of fabricating a `Step` of their own. This is the
   * one door: `stepTools` stays private so no caller has to know that a synthetic step is what carries the
   * request inwards.
   */
  actorTools(work: ActorWork): ToolDefinition[] {
    const { run, proc, stage, actor, published } = work
    if (work.kind === 'step') return this.stepTools(run, proc, stage, work.step, actor, published, work.stepRun)
    const step: Step = {
      id: work.id, name: work.task, inputs: [], outputs: [],
      timeout_seconds: Math.round((work.budgetMs ?? this.core.config.agents.workerTimeoutMs) / 1000),
      max_continuations: 0, allowed_tools: [], tool_sets: [], expected_artefact_kinds: [], expected_artefact_types: [],
    }
    return this.stepTools(run, proc, stage, step, actor, published)
  }

  /** CompanAI tools registered on the step agent's own scope. */
  private stepTools(run: ProcessRun, proc: Process, stage: Stage, step: Step, actor: string, published: string[], stepRun?: StepRun): ToolDefinition[] {
    const self = this
    const core = this.core
    const participants = this.participantSnapshots(run, actor)
    const collab = this.core.collaboration
    const projectId = run.project_id
    // A worker has no step run of its own; it is named by the work it was spawned for (`meeting-worker`, `gate-visual`).
    const stepRunId = stepRun?.id ?? step.id
    const companyTools: ToolDefinition[] = this.toolSetsFor(proc, stage, step).flatMap(name => this.toolSets.get(name)!.factory({ run, proc, stage, step, actor, ...(stepRun ? { stepRun } : {}), onPublished: id => { if (!published.includes(id)) published.push(id) } }))
    // Whether a persona is shown the messaging tools is a question about who else is there, not about what the step
    // said: no step definition in the company names a messaging action, and a solo-persona project has nobody to
    // write to whatever its YAML declares (ADR 0035). The topology is ensured first because this is the earliest
    // thing in a step that asks it who the colleagues are.
    if (projectId) collab.ensureTopology(projectId)
    const hasColleagues = projectId ? collab.contacts(projectId, actor).length > 0 : false
    const tools: ToolDefinition[] = [
      ...companyTools,
      ...this.core.workspace.escalationTools(run, actor, stepRunId),
      ...this.core.timetables.tools(run, actor),
      this.core.guidelines.readTool(),
      ...this.core.templates.readTools(projectId),
      ...(companyTools.some(t => t.name === 'companai_catalogue_search') ? [] : [this.core.catalogue.searchTool(), this.core.catalogue.indexTool()]),
      ...this.core.documents.tools(projectId ? { projectRoot: this.core.workspace.rootFor(projectId) } : {}),
      defineTool({
        name: 'companai_publish_artefact',
        description: 'Publish an artefact for this stage. The ONLY way your findings enter the company. Returns the artefact id.',
        parameters: {
          kind: { type: 'string', enum: ['markdown', 'table', 'mermaid', 'json', 'text', 'html'], required: true, description: 'Format it is written in.' },
          artefact_type: { type: 'string', description: 'What it is, e.g. "feasibility-memo" — the type your step was asked for.' },
          title: { type: 'string', required: true, description: 'Short human title, e.g. "Problem canvas".' },
          content: { type: 'string', required: true, description: 'Full content, in the format named by kind.' },
          lineage: { type: 'array', items: { type: 'string' }, description: 'Ids of artefacts this one builds on.' },
          template_id: { type: 'string', description: 'The template it follows (see Templates), or "none" with a reason in the content.' },
          deviation: { type: 'string', description: 'Deviated from the template? What and why, one line.' },
          confirm_new_type: { type: 'boolean', description: 'Set true to publish under an artefact_type your step was not asked for. It will be judged as a new deliverable.' },
        },
        output: { schema: { type: 'object', additionalProperties: false, properties: { artefact_id: { type: 'string' }, hash: { type: 'string' }, refused: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: v.refused ? `Not published: ${v.refused}` : `Published artefact ${v.artefact_id} (hash ${v.hash}).` }] },
        async execute(args, exec) {
          const tpl = args.template_id && args.template_id !== 'none' ? core.templates.current(args.template_id, run.project_id) : undefined
          const tags = [...(tpl ? [`template:${tpl.template_id}@${tpl.version}${tpl.scope === 'project' ? `@${tpl.project_id}` : ''}`] : args.template_id === 'none' ? ['template:none'] : []), ...(args.deviation ? [`deviation:${String(args.deviation).slice(0, 200)}`] : [])]
          // A step that owes exactly one type gets it for free on its first publish: the declaration is in its prompt,
          // and a forgotten field should not fail the step. Only the first — a step that owes one memo and also
          // publishes its working tables must not have three artefacts claiming to be the memo.
          const claimed = step.expected_artefact_types.length === 1 && !published.some(id => core.store.artefacts.get(id)?.artefact_type === step.expected_artefact_types[0])
          const artefactType = args.artefact_type ?? (claimed ? step.expected_artefact_types[0] : undefined)
          // A frozen deliverable is frozen. Refusing here rather than warning is the point: the jury will not be
          // shown it again, so a rework that rewrote it would put unreviewed work behind an approval.
          const frozen = (run.run_context.accepted_deliverables ?? {})[stage.id] ?? {}
          const key = deliverableKey({ ...(artefactType ? { artefact_type: artefactType } : {}), title: args.title })
          // Matched by family, not by string: `implementation-note-rework` is the frozen `implementation-note` with a
          // suffix, and on the box that suffix was how a second copy of an accepted deliverable reached the jury.
          const frozenKey = Object.keys(frozen).find(k => sameDeliverable(k, key))
          if (frozenKey) return { refused: `\`${key}\` is \`${frozenKey}\`, which was accepted by the jury (${frozen[frozenKey]!.artefact_id}) and is frozen; the accepted version stands${frozenKey === key ? '' : ', and a renamed copy does not replace it'}. Publish only what the gate sent back; if it genuinely has to change, say so in your result and the gate decides.` }
          // A type this step was not asked for, and that nothing in the stage has published yet, is a new deliverable
          // the jury will judge as such. It is asked about once, because the usual reason for one is a persona
          // reaching for a new name when the one it wanted was refused. A step that declares no types asked for
          // nothing in particular, so nothing it publishes is a surprise.
          if (artefactType && args.confirm_new_type !== true && step.expected_artefact_types.length && !step.expected_artefact_types.some(t => sameDeliverable(t, artefactType))) {
            const seen = core.store.artefacts.list({ run_id: run.id, stage_id: stage.id }).some(a => !a.meeting_id && a.artefact_type && sameDeliverable(a.artefact_type, artefactType))
            if (!seen) return { refused: `\`${artefactType}\` is not a type this step was asked for (${step.expected_artefact_types.map(t => `\`${t}\``).join(', ')}) and nothing in this stage has published one. The jury would judge it as a new deliverable. If that is what you mean, publish again with confirm_new_type: true; if you meant a deliverable that was refused as frozen, the accepted version stands and there is nothing to publish.` }
          }
          const art = core.publishArtefact({ tags, process_id: proc.id, process_version: proc.version, stage_id: stage.id, step_id: step.id, run_id: run.id, kind: args.kind as ArtefactKind, title: args.title, content: args.content, created_by: actor, participants, lineage: args.lineage ?? [], ...(artefactType ? { artefact_type: artefactType } : {}), ...(run.project_id ? { project_id: run.project_id } : {}), ...(exec.agent ? { agent_session_id: String(exec.agent.id) } : {}) })
          published.push(art.id)
          return { artefact_id: art.id, hash: art.content_hash }
        },
      }),
      defineTool({
        name: 'companai_request_model_change',
        description: 'Change the model tier you run on. down applies at once, for routine work a smaller model handles. up files a request your manager decides.',
        parameters: { direction: { type: 'string', enum: ['up', 'down'], required: true }, reason: { type: 'string', required: true, description: 'Why this task needs more (or less) model capability.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!actor.includes(':')) return 'model changes require a persona instance'
          const r = core.staffing.request(actor, args.direction as 'up' | 'down', args.reason, actor, run.id)
          return r.status === 'applied' ? `Demoted to tier ${r.to_tier}; it applies from your next task. ${r.budget_view}` : `Promotion to tier ${r.to_tier} requested (${r.id}); ${r.decider} decides. ${r.budget_view} Continue on the current model for now.`
        },
      }),
      // Delegation is a persona working with itself in a fresh context, so it turns on the step run it needs and
      // nothing else. Messaging turns on whether there is anybody to message.
      defineTool({
        name: 'companai_spawn_worker',
        description: `Spawn a short, specialised worker (your own persona, fresh context) for ONE narrow sub-task, e.g. "extract the table from artefact X" or "check prior art for Y". The worker inherits YOUR tools in a fresh context (${self.core.specialists.toolsFor(actor).join(', ') || 'none'}) plus artefact publish/read tools — only delegate work those tools can actually do (a software engineer worker writes code and uses skills; other roles stay within theirs). Use it to keep your own context small; you remain responsible for the step. Returns a job id; collect the result with companai_await_worker.`,
        parameters: { title: { type: 'string', required: true }, brief: { type: 'string', required: true, description: 'Exact sub-task, inputs (artefact ids) and the expected output.' }, expected: { type: 'string', required: true, description: 'What the worker must hand back (summary, a table artefact, ...).' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!stepRun) return 'workers are only available inside a process step'
          // A worker has fewer tools than the step that spawns it. A brief that tells it to call one it does not have
          // ("companai_digest", before workers got it) spends the worker's whole turn finding that out; the names
          // are known here, so the persona is told before anything is spawned.
          const known = new Set(collab.workerToolNames({ actor, run, stage_id: stage.id, step_id: step.id, process_id: proc.id, process_version: proc.version }))
          const unknown = [...new Set(`${args.brief} ${args.expected}`.match(/companai_[a-z0-9_]+/g) ?? [])].filter(n => !known.has(n))
          if (unknown.length) return `not spawned: the brief names ${unknown.join(', ')}, which the worker does not have. A worker's tools: ${[...known].filter(n => n.startsWith('companai_')).sort().join(', ')} plus your role's harness tools. Rewrite the brief with these, or do that part yourself.`
          // A refusal here is the company pausing for a deploy, not a fault in the step. Told plainly, the persona
          // finishes the step itself and the stage completes — which is exactly what the drain is waiting for.
          // Thrown instead, the drain would break the work it is politely waiting on.
          let job
          try {
            job = collab.spawnWorker({ actor, run, stage_id: stage.id, step_id: step.id, step_run_id: stepRun.id, stage_run_id: stepRun.stage_run_id, process_id: proc.id, process_version: proc.version, title: args.title, brief: args.brief, expected: args.expected, allowTools: [] })
          } catch {
            return 'the company is pausing and is not starting new workers; do this part yourself and finish the step'
          }
          return `worker ${job.id} started; call companai_await_worker with this id when you need the result`
        },
      }),
      defineTool({
        name: 'companai_await_worker',
        description: 'Wait for a worker you spawned and get its summary and artefact ids.',
        parameters: { job_id: { type: 'string', required: true }, timeout_seconds: { type: 'integer', description: 'give up after this long; omit to wait until the worker is done' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const j = await collab.awaitWorker(args.job_id, Math.max(0, args.timeout_seconds ?? 0) * 1000)
          if (j.status === 'done') return `worker ${j.id} done.\nSummary: ${String(j.result?.summary ?? '')}\nArtefacts: ${((j.result?.artefact_ids as string[] | undefined) ?? []).join(', ') || 'none'}`
          if (j.status === 'failed') return `worker ${j.id} failed: ${j.error ?? 'unknown error'}`
          return `worker ${j.id} still ${j.status}; wait again or continue without it`
        },
      }),
      ...(hasColleagues ? [
      defineTool({
        name: 'companai_send_message',
        description: 'Message a colleague along the message topology (the prompt lists whom you can reach). kind=request/handoff schedules them to answer; info/finding are read in their next task. Which kind? Read guideline message-types. To wait for the answer, use companai_await_reply.',
        parameters: {
          to: { type: 'string', required: true, description: 'Persona id (e.g. engineering:proj:default) or "human".' },
          kind: { type: 'string', enum: ['info', 'finding', 'request', 'answer', 'handoff'], required: true },
          text: { type: 'string', required: true, description: 'Short and concrete: what, why, what you need back.' },
          artefact_ids: { type: 'array', items: { type: 'string' }, description: 'Artefacts the message points at.' },
          in_reply_to: { type: 'string', description: 'Message id you are answering.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!projectId) return 'this run has no project, so there is no message topology'
          try {
            const m = collab.send({ project_id: projectId, from: actor, to: args.to, kind: args.kind as never, text: args.text, artefact_ids: args.artefact_ids ?? [], run_id: run.id, stage_id: stage.id, step_run_id: stepRunId, ...(args.in_reply_to ? { in_reply_to: args.in_reply_to } : {}) })
            const busy = (args.kind === 'request' || args.kind === 'handoff') ? self.core.scheduler.busyInStep(args.to) : undefined
            return `sent ${m.id} to ${args.to} via channel "${m.channel_id}"${busy ? `. ${shortName(args.to)} is busy right now (${busy.label}) and will answer after that task; continue with other work instead of waiting.` : ''}`
          } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
      defineTool({
        name: 'companai_read_messages',
        description: 'Read messages addressed to you or posted in your channels on this project (newest last). Use unread_only=true to poll for answers from colleagues working in parallel.',
        parameters: { unread_only: { type: 'boolean' }, limit: { type: 'integer', description: 'default 20' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!projectId) return 'this run has no project, so there are no messages'
          const list = collab.visible(projectId, actor, { unreadOnly: Boolean(args.unread_only), limit: args.limit ?? 20 })
          collab.markRead(actor, list, 'tool', { run_id: run.id, step_run_id: stepRunId })
          return list.length ? list.map(m => `- ${m.id} [${m.kind}] ${m.from}${m.to ? ` → ${m.to}` : ''} (${new Date(m.created_at).toISOString()}): ${m.text}${m.artefact_ids.length ? ` [artefacts: ${m.artefact_ids.join(', ')}]` : ''}`).join('\n') : 'no messages'
        },
      }),
      defineTool({
        name: 'companai_request_topology_change',
        description: 'Request a change of the project message topology, e.g. a channel to a colleague you cannot reach. Management and budget decide. Give the complete new channel list.',
        parameters: {
          rationale: { type: 'string', required: true },
          channels: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, name: { type: 'string', required: true }, kind: { type: 'string', enum: ['pair', 'group', 'report', 'broadcast'], required: true }, members: { type: 'array', items: { type: 'string' }, required: true }, purpose: { type: 'string' } } }, description: 'The whole topology: keep the channels you still need.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!projectId) return 'this run has no project, so there is no topology'
          try {
            const change = collab.requestChange({ project_id: projectId, requested_by: actor, rationale: args.rationale, channels: (args.channels as never[]) })
            return `topology-change run ${change.id} started; budget assesses, management and budget decide. You will see the new channels in your next task if approved. Continue with the channels you have.`
          } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
        // Waiting for an answer belongs with the messaging that asks for one.
        core.scheduler.awaitReplyTool(),
      ] : []),
      digestTool(core, run.project_id),
      defineTool({
        name: 'companai_read_artefact',
        description: 'Read a prior artefact of this run (or any artefact by id). A superseded version returns its opening and points at the current version and the stage digest; `full: true` returns it whole.',
        parameters: { artefact_id: { type: 'string', required: true }, full: { type: 'boolean', description: 'Return a superseded version in full instead of its opening.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const a = core.store.artefacts.get(args.artefact_id)
          if (!a) return `artefact ${args.artefact_id} not found`
          const head = `# ${a.title} [${a.kind}] by ${a.created_by} (hash ${a.content_hash})`
          if (!a.tags.includes('superseded') || args.full === true) return `${head}\n\n${a.content}`
          // An older version: say so, point at the current one and the digest, and hand over only the opening.
          const siblings = a.run_id ? core.store.artefacts.list({ run_id: a.run_id, stage_id: a.stage_id }, { orderBy: 'created_at ASC' }) : []
          const current = read.latestPerTitle(siblings.filter(x => !x.tags.includes('salvage') && !x.meeting_id)).find(x => deliverableKey(x) === deliverableKey(a))
          const digest = siblings.find(x => x.artefact_type === 'stage-digest')
          return [`${head}`, `**This is a superseded version.** ${current && current.id !== a.id ? `The current version is \`${current.id}\` (${current.title.slice(0, 120)}).` : ''} ${digest ? `The stage digest \`${digest.id}\` summarizes every version.` : ''} Read those instead; pass \`full: true\` if you need this exact text.`, '', a.content.slice(0, 2000), a.content.length > 2000 ? `\n… (${a.content.length - 2000} more characters; full: true for all of it)` : ''].join('\n')
        },
      }),
      defineTool({
        name: 'companai_search_knowledge',
        description: 'Semantic search over company knowledge (prior findings, promoted insights, your own memory).',
        parameters: { query: { type: 'string', required: true }, top_k: { type: 'integer', description: 'default 5' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const q = await core.embeddings.embed(args.query)
          const hits = core.store.knowledge.search(q, { ...(run.project_id ? { project_id: run.project_id } : {}) }, args.top_k ?? 5)
          const globalHits = core.store.knowledge.search(q, { scopes: [{ scope: 'shared' }, { scope: 'global' }] }, args.top_k ?? 5)
          const all = [...hits, ...globalHits].filter((h, i, arr) => arr.findIndex(x => x.item.id === h.item.id) === i).sort((a, b) => b.score - a.score).slice(0, args.top_k ?? 5)
          return all.length ? all.map(h => `- (${h.score.toFixed(2)}) **${h.item.title}** [${h.item.scope}]: ${h.item.content.slice(0, 400)}`).join('\n') : 'no relevant knowledge found'
        },
      }),
      defineTool({
        name: 'companai_remember',
        description: 'Store a durable note in your private memory. specificity: stage = recalled only in this stage, process = in this process, general = whenever relevant. Keep memories few and sharp.',
        parameters: { title: { type: 'string', required: true }, content: { type: 'string', required: true }, tags: { type: 'array', items: { type: 'string' } }, significance: { type: 'number', description: '0..1, default 0.5' }, specificity: { type: 'string', enum: ['stage', 'process', 'general'], description: 'default general' }, scope: { type: 'string', enum: ['personal', 'role', 'project'], description: 'default personal; role = every persona of your role; project = everyone on this project' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!actor.includes(':')) return 'memory requires a persona instance (role-level actors have no private memory)'
          // Memories written during a reflection are about the source stage, not about the reflection process itself.
          const src = (run.run_context.source as { process_id?: string; stage_id?: string; run_id?: string } | undefined) ?? {}
          const about = hasCompanyRole(proc, 'reflection') ? { process_id: src.process_id ?? proc.id, stage_id: src.stage_id ?? stage.id, run_id: src.run_id ?? run.id } : { process_id: proc.id, stage_id: stage.id, run_id: run.id }
          const scope = args.scope === 'role' ? 'shared' : args.scope === 'project' ? 'project' : 'instance'
          const item = await core.specialists.remember(actor, { title: args.title, content: args.content, tags: args.tags ?? [], ...about, scope, ...(args.significance !== undefined ? { significance: args.significance } : {}), specificity: (args.specificity as never) ?? 'general', source: proc.id === 'reflection' ? 'reflection' : 'tool', origin: { run_id: run.id, stage_id: stage.id, step_id: step.id, ...(proc.id === 'reflection' ? { reflection_of: src } : {}) } })
          core.record('memory/created', actor, { memory_id: item.id, scope: item.scope, specificity: item.specificity, significance: item.significance, title: item.title, source: item.source, run_id: run.id, about }, { kind: 'persona', id: actor })
          return `remembered ${item.id}`
        },
      }),
    ]
    return tools
  }

  participantSnapshots(run: ProcessRun, actor?: string) {
    const ids = new Set([...run.participants, ...(actor ? [actor] : []), ...(run.initiator ? [run.initiator] : [])])
    return [...ids].map(id => {
      const inst = id.includes(':') ? this.core.specialists.getInstance(id) : undefined
      if (inst) return { instance_id: inst.id, role: inst.role, project_id: inst.project_id, character_id: inst.character_id, display_name: inst.display_name, persona_version: inst.persona_version, guideline_hash: inst.guideline_hash, seniority: inst.seniority, ...(inst.model ? { model: inst.model } : {}), ...(inst.provider ? { provider: inst.provider } : {}) }
      return { instance_id: id, role: id.split(':')[0]! }
    })
  }

  // -- gates ------------------------------------------------------------------------------------
  evaluateRequirements(stage: Stage, run: ProcessRun): RequirementEvaluation[] {
    return stage.gate.requires.map(req => this.evaluateRequirement(req, run))
  }

  private evaluateRequirement(req: GateRequirement, run: ProcessRun): RequirementEvaluation {
    const base = { id: req.id, kind: req.kind, description: req.description, blocking: req.blocking, human_supplied: req.human_supplied, ...(req.artefact_type ? { artefact_type: req.artefact_type } : {}) }
    try {
      switch (req.kind) {
        case 'artefact': {
          const filter: Record<string, string | undefined> = { process_id: req.process_id ?? run.process_id, stage_id: req.stage_id, kind: req.artefact_kind }
          if (req.scope === 'run') filter.run_id = run.id
          else if (req.scope === 'project' && run.project_id) filter.project_id = run.project_id
          if (req.artefact_type) filter.artefact_type = req.artefact_type
          let arts = this.store.artefacts.list(filter)
          if (req.cross_project) arts = arts.concat(this.store.artefacts.list({ process_id: req.cross_project, ...(req.stage_id ? { stage_id: req.stage_id } : {}), ...(req.artefact_type ? { artefact_type: req.artefact_type } : {}) }))
          // A human_supplied requirement is a fact from outside the company: only a document a person handed in answers it.
          if (req.human_supplied) arts = arts.filter(a => isHumanActor(a.created_by))
          const missing = req.human_supplied ? `nobody has supplied ${req.artefact_type ?? 'the document'} yet` : 'no matching artefact'
          return { ...base, satisfied: arts.length >= Math.max(1, req.min_hits), evidence: arts.length ? `found ${arts.length}: ${arts.slice(0, 3).map(a => `${a.title} (${a.id})`).join(', ')}` : missing }
        }
        case 'knowledge': {
          if (!req.query) return { ...base, satisfied: false, evidence: 'no query configured' }
          // Synchronous path uses the lexical index; the async embedder is used by the tool surface.
          const hits = this.store.knowledge.search(lexicalQuery(req.query), { ...(run.project_id ? { project_id: run.project_id } : {}) }, Math.max(req.min_hits, 3)).filter(h => h.score >= 0.15)
          return { ...base, satisfied: hits.length >= req.min_hits, evidence: hits.length ? hits.map(h => `${h.item.title} (${h.score.toFixed(2)})`).join(', ') : 'no relevant knowledge' }
        }
        case 'workspace': {
          const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
          if (!projectId) return { ...base, satisfied: false, evidence: 'run has no project' }
          const c = this.core.workspace.check(projectId, req.guideline_id)
          return { ...base, satisfied: c.ok, evidence: c.ok ? `layout complete per ${c.guideline ? `${c.guideline.id} v${c.guideline.version}` : 'built-in list'} at ${c.root}` : `missing at ${c.root}: ${c.missing.join(', ')}` }
        }
        case 'git': {
          const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
          if (!projectId) return { ...base, satisfied: false, evidence: 'run has no project' }
          const g = this.core.workspace.git(this.core.workspace.rootFor(projectId))
          return { ...base, satisfied: g.initialised && g.commits > 0 && !g.error, evidence: g.initialised ? `${g.commits} commit(s)${g.head ? ` at ${g.head}` : ''}${g.dirty ? ', uncommitted changes' : ''}${g.error ? `; ${g.error}` : ''}` : 'git not initialised' }
        }
        case 'templates': {
          const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
          if (!projectId) return { ...base, satisfied: false, evidence: 'run has no project' }
          const st = this.core.templates.reviewStatus(projectId)
          return { ...base, satisfied: st.ok, evidence: st.ok ? `${st.total} relevant templates decided (${Object.values(st.review).filter(r => r.action === 'adapted').length} adapted, ${Object.values(st.review).filter(r => r.action === 'inherit').length} inherited)` : st.total === 0 ? 'no templates exist' : `undecided: ${st.missing.join(', ')}` }
        }
        case 'file': {
          const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
          if (!projectId) return { ...base, satisfied: false, evidence: 'run has no project' }
          const f = this.core.workspace.filesExist(projectId, req.paths)
          return { ...base, satisfied: f.ok, evidence: f.ok ? `all ${req.paths.length} file(s) present` : `missing: ${f.missing.join(', ')}` }
        }
      }
    } catch (error) {
      return { ...base, satisfied: false, evidence: `evaluation failed: ${String(error)}` }
    }
  }

  /** Open questions go through the `human-question` company process before they reach the human. */
  private triageQuestions(run: ProcessRun, asked: OpenQuestion[], askedBy: string): ProcessRun | undefined {
    if (!this.companyProcess('human_question')) return undefined
    const brief = [`# Questions from ${askedBy} in ${run.process_id} / ${asked[0]!.stage_id} / ${asked[0]!.step_id} (run ${run.id})`, '',
      'Answer inside the company where possible (companai_answer_question); mark the rest for the human (companai_needs_human).', '',
      ...asked.map(q => `- \`${q.id}\` ${q.text}`), '',
      run.run_context.topic ? `## Run brief\n${String(run.run_context.topic).slice(0, 1500)}` : ''].join('\n')
    const triage = this.createRun({ process_id: this.companyProcessId('human_question'), initiator: askedBy, ...(run.project_id ? { project_id: run.project_id } : {}), run_context: { topic: brief, source_run_id: run.id, question_ids: asked.map(q => q.id), participants: [] } })
    this.core.record('process/question-triage-started', 'system', { triage_run_id: triage.id, source_run_id: run.id, question_ids: asked.map(q => q.id) }, { kind: 'run', id: run.id })
    return triage
  }

  /** Tools of the human-question triage stage. */
  triageTools(triage: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const sourceId = triage.run_context.source_run_id as string
    const ids = new Set((triage.run_context.question_ids as string[] | undefined) ?? [])
    return [
      defineTool({
        name: 'companai_answer_question',
        description: 'Answer one of the questions on the company\'s behalf (cite the artefact, document or message it rests on). The asker is notified; the human is not bothered.',
        parameters: { question_id: { type: 'string', required: true }, answer: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) { if (!ids.has(args.question_id)) return `question ${args.question_id} is not part of this triage`; try { self.answerQuestion(sourceId, args.question_id, args.answer, actor); return `answered ${args.question_id}` } catch (error) { return error instanceof Error ? error.message : String(error) } },
      }),
      defineTool({
        name: 'companai_needs_human',
        description: 'Mark a question as one only the human can answer (a fact or decision nobody in the company has). It reaches the human if the gate approves. A mark wins over an answer: if a seat also answered it, that answer reaches the human as the company\'s view, and the question is still the human\'s. So mark only what really needs the human.',
        parameters: { question_id: { type: 'string', required: true }, why: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!ids.has(args.question_id)) return `question ${args.question_id} is not part of this triage`
          runctx.patch(self.store, triage.id, c => ({ needs_human: { ...(c.needs_human ?? {}), [args.question_id]: `${actor.split(':')[0]}: ${args.why}` } }))
          return `marked ${args.question_id} for the human`
        },
      }),
    ]
  }

  /** Gate effect of human-question: the marked questions become visible to the human, answered in company or not (see `escalateMarked`). */
  escalateQuestionsEffect = (triage: ProcessRun, decidedBy: string, backfill = false): string[] => {
    const sourceId = triage.run_context.source_run_id as string
    const marked = (triage.run_context.needs_human as Record<string, string> | undefined) ?? {}
    const source = this.run(sourceId)
    const { questions, escalated } = runctx.escalateMarked(runctx.questions(source), marked, Date.now())
    if (backfill && !escalated.length) return escalated
    this.save({ ...source, run_context: { ...source.run_context, open_questions: questions } })
    this.core.record('process/questions-escalated', decidedBy, { run_id: sourceId, triage_run_id: triage.id, count: escalated.length, question_ids: Object.keys(marked), escalated_ids: escalated, ...(backfill ? { backfill: true } : {}) }, { kind: 'run', id: sourceId })
    return escalated
  }

  /**
   * Repair for the marks the escalation used to drop (a seat's answer settled a question another seat had marked):
   * apply the escalation again to every completed triage since `since`. `dry` lists what would reach the human.
   */
  reescalateMarked(since: number, dry: boolean, actor = 'human'): { run_id: string; triage_run_id: string; question_id: string; text: string; why: string }[] {
    const out: { run_id: string; triage_run_id: string; question_id: string; text: string; why: string }[] = []
    const triages = this.store.runs.list({ process_id: this.companyProcessId('human_question') }).filter(t => t.state === 'completed' && t.created_at >= since).sort((a, b) => a.created_at - b.created_at)
    for (const t of triages) {
      const marked = (t.run_context.needs_human as Record<string, string> | undefined) ?? {}
      const sourceId = t.run_context.source_run_id as string | undefined
      if (!sourceId || !Object.keys(marked).length || !this.store.runs.get(sourceId)) continue
      const ids = dry ? runctx.escalateMarked(runctx.questions(this.run(sourceId)), marked, Date.now()).escalated : this.escalateQuestionsEffect(t, actor, true)
      const qs = runctx.questions(this.run(sourceId))
      for (const id of ids) out.push({ run_id: sourceId, triage_run_id: t.id, question_id: id, text: qs.find(q => q.id === id)?.text ?? '', why: marked[id]! })
    }
    return out
  }

  /** The human sets a question aside without answering it: stale, or a duplicate of another. Nothing is sent to the asker. */
  dismissQuestion(runId: string, questionId: string, reason: string, actor = 'human'): ProcessRun {
    const run = this.run(runId)
    const qs = runctx.questions(run)
    if (!qs.some(x => x.id === questionId)) throw new ProcessError(`question ${questionId} not found on run ${runId}`, 'NOT_FOUND')
    const next = this.save({ ...run, run_context: { ...run.run_context, open_questions: qs.map(x => x.id === questionId ? { ...x, dismissed_at: Date.now(), dismissed_by: actor, ...(reason ? { dismiss_reason: reason } : {}) } : x) } })
    this.core.record('process/question-dismissed', actor, { run_id: runId, question_id: questionId, reason }, { kind: 'run', id: runId })
    return next
  }

  /** The human (or a triaging persona) answers a question an agent asked; the answer is binding for later steps and is messaged to the asker. */
  answerQuestion(runId: string, questionId: string, answer: string, actor = 'human'): ProcessRun {
    const run = this.run(runId)
    const qs = runctx.questions(run)
    let q = qs.find(x => x.id === questionId)
    if (!q) throw new ProcessError(`question ${questionId} not found on run ${runId}`, 'NOT_FOUND')
    if (q.actor === 'unknown') { const sr = this.store.stepRuns.list({ run_id: runId }).find(x => x.step_id === q!.step_id); if (sr) q = { ...q, actor: sr.actor } }
    const next = this.save({ ...run, run_context: { ...run.run_context, open_questions: qs.map(x => x.id === questionId ? { ...q!, answer, answered_by: actor, answered_at: Date.now() } : x) } })
    this.core.record('process/question-answered', actor, { run_id: runId, question_id: q.id, stage_id: q.stage_id, step_id: q.step_id, asked_by: q.actor, question: q.text, answer }, { kind: 'run', id: runId })
    if (run.project_id && q.actor.includes(':')) {
      try { this.core.collaboration.send({ project_id: run.project_id, from: actor, to: q.actor, kind: 'answer', text: `Answer to your question from ${q.stage_id}/${q.step_id} ("${q.text.slice(0, 120)}"): ${answer}`, run_id: runId, stage_id: q.stage_id }) } catch (error) { this.ctx.logger.debug('companai: could not message the asker: %s', String(error)) }
    }
    return next
  }

  /**
   * The human forwards an escalated question to a persona who answers on their behalf. The persona is scheduled
   * through the normal request path (reply / decline / defer); a reply becomes the binding answer, a decline hands
   * the question back to the human with the reason. Everything is a message plus audit events.
   */
  forwardQuestion(runId: string, questionId: string, to: string, note = '', actor = 'human'): ProcessRun {
    const run = this.run(runId)
    if (!run.project_id) throw new ProcessError(`run ${runId} has no project; forwarding needs a project topology`, 'BAD_STATE')
    const qs = runctx.questions(run)
    const q = qs.find(x => x.id === questionId)
    if (!q) throw new ProcessError(`question ${questionId} not found on run ${runId}`, 'NOT_FOUND')
    if (q.answer) throw new ProcessError(`question ${questionId} is already answered`, 'BAD_STATE')
    if (q.forwarded_to && !q.forward_declined) throw new ProcessError(`question ${questionId} is already with ${q.forwarded_to}`, 'BAD_STATE')
    const target = this.core.specialists.resolveActor(to, run.project_id).actor
    if (target === q.actor) throw new ProcessError(`${target} asked this question; forward it to someone else`, 'BAD_STATE')
    const text = [`Please answer this question on my behalf; your reply becomes the binding answer for run ${run.id} (${run.process_id}).`,
      `Asked by ${q.actor.split(':')[0]} in ${q.stage_id}/${q.step_id}: ${q.text}`, note ? `Note from ${actor}: ${note}` : ''].filter(Boolean).join('\n\n')
    const msg = this.core.collaboration.send({ project_id: run.project_id, from: actor, to: target, kind: 'request', text, run_id: run.id, stage_id: q.stage_id })
    const next = this.save({ ...run, run_context: { ...run.run_context, open_questions: qs.map(x => x.id === questionId ? { ...x, forwarded_to: target, forwarded_at: Date.now(), forward_message_id: msg.id, ...(note ? { forward_note: note } : {}), forward_declined: undefined } : x) } })
    this.core.record('process/question-forwarded', actor, { run_id: run.id, question_id: q.id, to: target, message_id: msg.id, note: note || null, question: q.text }, { kind: 'run', id: run.id })
    return next
  }

  /** Called by the scheduler when the addressee of a request finished: was that request a forwarded question? */
  onForwardOutcome(requestMessageId: string, action: 'reply' | 'decline' | 'defer' | 'failed', replyText: string | undefined, actor: string, reason?: string): void {
    const m = this.store.messages.get(requestMessageId)
    if (!m?.run_id) return
    let run: ProcessRun
    try { run = this.run(m.run_id) } catch { return }
    const qs = runctx.questions(run)
    const q = qs.find(x => x.forward_message_id === requestMessageId && !x.answer)
    if (!q) return
    if (action === 'reply' && replyText?.trim()) { this.answerQuestion(run.id, q.id, replyText.trim(), actor); return }
    if (action === 'defer') return // stays with the persona; it answers in its next step through companai_answer_question or a message
    const why = `${actor.split(':')[0]} ${action === 'decline' ? 'declined' : 'could not answer'}${reason ? `: ${reason}` : ''}`
    this.save({ ...run, run_context: { ...run.run_context, open_questions: qs.map(x => x.id === q.id ? { ...x, forward_declined: why } : x) } })
    this.core.record('process/question-forward-returned', actor, { run_id: run.id, question_id: q.id, action, reason: reason ?? null }, { kind: 'run', id: run.id })
  }

  /**
   * A person hands the company a fact it cannot observe for itself — a legal clearance, a signed form. It enters as an
   * artefact like every other finding, with its author and its timestamp, rather than as a boolean nobody can audit
   * (ADR 0007). A run parked on that document moves on by itself once nothing blocking is open: asking the person to
   * press resume as well is asking twice.
   */
  supplyArtefact(runId: string, input: { artefact_type: string; title: string; content: string; kind?: ArtefactKind; actor?: string }): { artefact: Artefact; run: ProcessRun } {
    const run = this.run(runId)
    const actor = input.actor ?? 'human'
    if (!isHumanActor(actor)) throw new ProcessError(`${actor} is a persona; only a person supplies an artefact the company cannot produce`, 'NOT_ALLOWED')
    const proc = this.process(run.process_id, run.process_version)
    const stage = run.current_stage_id ? getStage(proc, run.current_stage_id) : proc.stages[0]!
    const artefact = this.core.publishArtefact({
      process_id: proc.id, process_version: proc.version, stage_id: stage.id, run_id: run.id, kind: input.kind ?? 'markdown',
      artefact_type: input.artefact_type, title: input.title, content: input.content, created_by: actor, participants: [], lineage: [],
      tags: ['human-supplied'], ...(run.project_id ? { project_id: run.project_id } : {}),
    })
    // The document may arrive long after the company stopped waiting for it, so `interrupted` counts too: the reason it
    // was interrupted is exactly what just turned up.
    if (['waiting_requirements', 'interrupted'].includes(run.state) && run.current_stage_id) {
      const fresh = this.run(runId)
      if (!this.evaluateRequirements(stage, fresh).some(r => r.blocking && !r.satisfied)) {
        const { autonomy_stopped: _supplied, interrupt_reason: _was, ...ctx } = fresh.run_context
        const running = this.save({ ...fresh, state: 'running', last_error: undefined as never, run_context: ctx })
        this.core.record('process/resumed', actor, { run_id: runId, from: fresh.state, reason: `${input.artefact_type} supplied` }, { kind: 'run', id: runId })
        void this.proposeGate(runId, { proposer: running.initiator ?? 'system' }).catch(error => this.ctx.logger.warn('companai: gate proposal after a supplied artefact failed: %o', error))
        return { artefact, run: running }
      }
    }
    return { artefact, run: this.run(runId) }
  }

  /**
   * What a juror's `accept` entries name, as deliverable keys. Jurors were asked for the type and answered with
   * the type, the title, or the artefact id; on the box one juror accepted by the full title and another by the
   * type, and the intersection froze nothing. Anything that names the same deliverable is the same key.
   */
  deliverableKeysFor(runId: string, stageId: string, names: readonly string[]): string[] {
    const arts = this.store.artefacts.list({ run_id: runId, stage_id: stageId }).filter(a => !a.meeting_id && !a.tags.includes('salvage'))
    const out = new Set<string>()
    // "Experiment design", "experiment-design", "experiment_design" and "experiment-design-v2" name one type.
    for (const raw of names) {
      const name = raw.trim()
      if (!name) continue
      const byId = arts.find(a => a.id === name)
      const byType = arts.find(a => a.artefact_type && sameDeliverable(a.artefact_type, name))
      const byTitle = arts.find(a => a.title.trim() === name || artefactTitleKey(a.title) === artefactTitleKey(name) || sameDeliverable(artefactTitleKey(a.title), name))
      const hit = byId ?? byType ?? byTitle
      out.add(hit ? deliverableKey(hit) : name)
    }
    return [...out]
  }

  /**
   * A stage that was sent back many times leaves many versions of the same few deliverables — on the box, 53
   * artefacts for two. Past `artefactDigest.afterVersions` versions of one deliverable, the older versions are
   * tagged `superseded` and one digest artefact says what the deliverable is, how it moved from version to
   * version and what stays open, in at most `maxChars`. Step prompts and the gate pack show the latest version and
   * the digest; a reader who opens a superseded version is told where the current one is. The digest is redone
   * only when the set of versions changed; the summary is a `Direct call` on the utility tier.
   */
  async digestStageArtefacts(runId: string, stageId: string): Promise<Artefact | undefined> {
    const run = this.store.runs.get(runId)
    if (!run) return undefined
    const proc = this.process(run.process_id, run.process_version)
    const stage = getStage(proc, stageId)
    const cfg = this.core.config.artefactDigest
    const all = this.typeUntyped(stage, this.store.artefacts.list({ run_id: runId, stage_id: stageId }, { orderBy: 'created_at ASC' }).filter(a => !a.meeting_id && a.step_id !== 'reflection' && a.artefact_type !== 'stage-digest'))
    const deliverables = read.artefactVersions(all.filter(a => !a.tags.includes('salvage')))
    const salvage = all.filter(a => a.tags.includes('salvage'))
    // Older versions and older salvage notes step out of every default listing.
    const stale = [...deliverables.flatMap(g => g.superseded), ...salvage.slice(0, -1)].filter(a => !a.tags.includes('superseded'))
    for (const a of stale) this.store.artefacts.update(a.id, cur => ({ ...cur, tags: [...cur.tags, 'superseded'] }))
    if (stale.length) this.core.record('artefact/superseded', 'system', { run_id: runId, stage_id: stageId, artefact_ids: stale.map(a => a.id) }, { kind: 'run', id: runId })
    const crowded = deliverables.filter(g => g.superseded.length + 1 >= cfg.afterVersions)
    if (!crowded.length && salvage.length < cfg.afterVersions) return undefined
    const versionsHash = sha256(all.map(a => a.id).join(',')).slice(0, 16)
    const held = ((run.run_context.artefact_digests as Record<string, { artefact_id: string; versions_hash: string }> | undefined) ?? {})[stageId]
    if (held?.versions_hash === versionsHash && this.store.artefacts.get(held.artefact_id)) return this.store.artefacts.get(held.artefact_id)
    const rounds = (((run.run_context.gate_feedback as Record<string, GateFeedbackEntry[]> | undefined) ?? {})[stageId] ?? []).slice(-12)
    const clip = (t: string, n: number) => t.length > n ? `${t.slice(0, n).trimEnd()} …` : t
    const material = [
      `# Stage: ${stage.display_name} (${stage.id}) of ${proc.display_name}`, stage.metadata.purpose ?? stage.metadata.description, '',
      ...deliverables.flatMap(g => [`## Deliverable \`${g.title_key}\` — ${g.superseded.length + 1} versions, current: ${g.current.id}`,
        ...[...g.superseded].reverse().slice(-8).map(v => `### earlier version ${v.id} (${new Date(v.created_at).toISOString().slice(0, 16)}): ${clip(v.title, 200)}\n${clip(v.content, 700)}`),
        `### current version ${g.current.id}: ${clip(g.current.title, 200)}\n${clip(g.current.content, 2500)}`, '']),
      ...(rounds.length ? ['## What the gate said, round by round', ...rounds.map(r => `- round ${r.attempt}: ${(r.votes ?? []).map(v => `${v.role} ${v.vote}${v.finding ? ` — ${clip(v.finding, 160)}` : ''}`).join('; ') || clip(r.reason, 200)}`)] : []),
      ...(salvage.length ? ['', `## ${salvage.length} attempts stopped before finishing; the last one said:`, clip(salvage[salvage.length - 1]!.content, 1200)] : []),
    ].join('\n')
    const answer = await this.core.llm.text('utility',
      `You write the digest of a stage's artefacts for the colleague who continues the work. At most ${cfg.maxChars} characters of plain markdown. For each deliverable: one paragraph on what it is and what it now says (numbers, decisions, thresholds), one on how it changed across versions and why the gate sent it back, one line on what is still open. Drop everything repeated between versions. Do not invent; where the material is silent, say so. No preamble.`,
      material.slice(0, 60_000), { attribution: { run_id: runId, stage_id: stageId, actor: 'system' }, maxTokens: 1200, temperature: 0, reasoning: 'off', timeoutMs: 120_000 })
    const text = answer.text.trim()
    if (!text) return undefined
    const title = `Digest of ${stage.display_name}: ${deliverables.length} deliverable${deliverables.length === 1 ? '' : 's'} in ${all.length} artefacts`
    const digest = this.core.publishArtefact({ process_id: proc.id, process_version: proc.version, stage_id: stageId, step_id: 'digest', run_id: runId, kind: 'markdown', artefact_type: 'stage-digest', title, content: `${text}\n\n---\nCurrent versions: ${deliverables.map(g => `${g.title_key} → ${g.current.id}`).join('; ')}. Superseded: ${deliverables.reduce((n, g) => n + g.superseded.length, 0)} artefacts.`, created_by: 'system', tags: ['digest'], lineage: deliverables.map(g => g.current.id), ...(run.project_id ? { project_id: run.project_id } : {}), ...(held?.artefact_id ? { revise: held.artefact_id } : {}) })
    runctx.patch(this.store, runId, c => ({ artefact_digests: { ...((c.artefact_digests as Record<string, unknown> | undefined) ?? {}), [stageId]: { artefact_id: digest.id, versions_hash: versionsHash, at: Date.now() } } }))
    this.core.record('artefact/digested', 'system', { run_id: runId, stage_id: stageId, artefact_id: digest.id, versions: all.length, deliverables: deliverables.length, chars: text.length }, { kind: 'run', id: runId })
    return digest
  }

  /**
   * Give an untyped artefact the type its step owes. A step that declares one `expected_artefact_type` owes that;
   * a step that declares none and publishes one kind owes one deliverable, and the step's own id names it. This
   * is what lets 48 "Design re-issued (rework N): …" artefacts read as 48 versions of one thing rather than 48
   * things: `deliverableKey` falls back to the title only where no type can be known, and the type is written
   * back so every later reader agrees. Salvage notes and meeting artefacts are not deliverables and are left alone.
   */
  private typeUntyped(stage: Stage, artefacts: Artefact[]): Artefact[] {
    return artefacts.map(a => {
      if (a.artefact_type || a.meeting_id || a.tags.includes('salvage') || a.step_id === 'reflection' || !a.step_id) return a
      const stepId = a.step_id.split('@')[0]!
      const step = stage.steps.find(st => st.id === stepId)
      if (!step) return a
      const type = step.expected_artefact_types.length === 1 ? step.expected_artefact_types[0]! : !step.expected_artefact_types.length && step.expected_artefact_kinds.length === 1 ? step.id : undefined
      if (!type) return a
      const typed = this.store.artefacts.update(a.id, cur => ({ ...cur, artefact_type: type }))
      this.core.record('artefact/typed', 'system', { artefact_id: a.id, artefact_type: type, step_id: a.step_id, stage_id: stage.id, reason: 'the type its step owes, given after the fact' }, { kind: 'artefact', id: a.id })
      return typed
    })
  }

  /**
   * What the last gate round said and what changed since, for the juror. A juror who cannot see its own previous
   * verdict finds a new reason every round; the box's `design` stage got 23 of them.
   */
  private previousRound(run: ProcessRun, stageId: string, latest: Artefact[]): Record<string, unknown> | undefined {
    const fb = ((run.run_context.gate_feedback as Record<string, GateFeedbackEntry[]> | undefined) ?? {})[stageId] ?? []
    const last = fb[fb.length - 1]
    if (!last) return undefined
    // Entries written before votes and deliverables were kept on them: the proposal still has the votes, and its
    // payload names the artefacts it judged, whose keys and hashes the store still has.
    const proposal = this.store.proposals.get(last.proposal_id)
    const votes = last.votes ?? proposal?.jury?.votes.map(v => ({ role: v.role, vote: v.vote, finding: v.finding, fix: v.fix, missing: v.missing ?? [] })) ?? []
    const judged = last.deliverables ?? ((proposal?.payload.artefacts as { id: string }[] | undefined) ?? []).flatMap(x => { const a = this.store.artefacts.get(x.id); return a ? [{ key: deliverableKey(a), content_hash: a.content_hash }] : [] })
    const before = new Map(judged.map(d => [d.key, d.content_hash]))
    return {
      attempt: last.attempt, by: last.by, at: last.at,
      votes: votes.map(v => ({ role: v.role, vote: v.vote, finding: v.finding, fix: v.fix, missing: v.missing ?? [] })),
      deliverables: latest.filter(a => !a.tags.includes('salvage')).map(a => ({ key: deliverableKey(a), title: a.title, changed: before.get(deliverableKey(a)) !== a.content_hash })),
    }
  }

  /** For a run that triages another run's questions: those questions, with what this run did about each. */
  private sourceQuestions(run: ProcessRun): { text: string; answer?: string; needs_human?: string }[] | undefined {
    const sourceId = run.run_context.source_run_id
    const ids = run.run_context.question_ids
    if (typeof sourceId !== 'string' || !Array.isArray(ids)) return undefined
    const source = this.store.runs.get(sourceId)
    if (!source) return undefined
    const marked = (run.run_context.needs_human as Record<string, string> | undefined) ?? {}
    return runctx.questions(source).filter(q => (ids as string[]).includes(q.id)).map(q => ({ text: q.text, ...(q.answer ? { answer: q.answer } : {}), ...(marked[q.id] ? { needs_human: marked[q.id]! } : {}) }))
  }

  /** The stage's `on_approve` effect; when it fails the run is parked and `resume()` retries it before going on. */
  private applyOnApprove(run: ProcessRun, stage: Stage, reason: string, proposalId: string | undefined, decidedBy = 'system'): void {
    if (!stage.on_approve) return
    const fx = this.effects.get(stage.on_approve)
    try {
      if (!fx) throw new ProcessError(`no effect handler registered for ${stage.on_approve}`, 'BAD_STATE')
      fx(this.run(run.id), decidedBy)
      this.core.record('process/effect-applied', decidedBy, { run_id: run.id, stage_id: stage.id, effect: stage.on_approve, proposal_id: proposalId ?? null, reason }, { kind: 'run', id: run.id })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const fresh = this.run(run.id)
      this.save({ ...fresh, state: 'failed', last_error: `effect ${stage.on_approve} failed after ${stage.id}: ${message}`, run_context: { ...fresh.run_context, pending_effect: { effect: stage.on_approve, stage_id: stage.id, decided_by: decidedBy } } })
      this.core.record('process/effect-failed', decidedBy, { run_id: run.id, stage_id: stage.id, effect: stage.on_approve, error: message }, { kind: 'run', id: run.id })
    }
  }

  /** Assemble the gate proposal for the current stage. Returns the proposal (pending or auto-approved). */
  async proposeGate(runId: string, input: { confidence?: number; proposer?: string; notes?: string } = {}) {
    return this.withRun(runId, async run => {
      if (run.state !== 'running') throw new ProcessError(`Run ${runId} cannot propose a gate in state ${run.state}`, 'NOT_RUNNABLE')
      if (run.waiting_proposal_id) throw new ProcessError(`Run ${runId} already waits on proposal ${run.waiting_proposal_id}`, 'ALREADY_WAITING')
      const proc = this.process(run.process_id, run.process_version)
      const defined = getStage(proc, run.current_stage_id!)
      // A run may name the jury for its own gate. A `Write claim` needs it: whoever guarded a folder said who should
      // judge entry to it, and that is a property of the folder, not of the one process every claim runs through.
      const named = (Array.isArray(run.run_context.gate_jury) ? run.run_context.gate_jury as unknown[] : []).filter((x): x is string => typeof x === 'string' && x.length > 0)
      const stage = named.length ? { ...defined, gate: { ...defined.gate, reviewers: named, jury: named } } : defined
      // A reworked stage republishes its deliverables: the gate judges the latest artefact per title; older versions are listed as superseded.
      const allStageArtefacts = this.typeUntyped(stage, this.store.artefacts.list({ run_id: run.id, stage_id: stage.id }, { orderBy: 'created_at ASC' }).filter(a => !a.meeting_id && a.step_id !== 'reflection'))
      const stageArtefacts = read.latestPerTitle(allStageArtefacts)
      const superseded = allStageArtefacts.filter(a => !stageArtefacts.includes(a))
      if (stage.gate.type === 'none') {
        this.advance(run, proc, stage, 'no gate', stageArtefacts)
        // A stage without a gate still has its effect: `human-question` escalates what its steps marked for the
        // human without a jury judging two notes it cannot verify.
        this.applyOnApprove(this.run(run.id), stage, 'no gate', undefined)
        return undefined
      }
      // "Did this stage do its work" is not answered by a document a person handed in, so the check counts what the company produced.
      if (stage.gate.require_artefact && !stageArtefacts.some(a => !isHumanActor(a.created_by))) throw new ProcessError(`Gate on stage ${stage.id} requires at least one artefact — execute the stage first`, 'NO_ARTEFACT')
      const evaluated = this.evaluateRequirements(stage, run)
      const blocking = evaluated.filter(e => e.blocking && !e.satisfied)
      if (blocking.length) throw new ProcessError(`Gate ${stage.id} blocked — unsatisfied requirement(s): ${blocking.map(b => `${b.id}: ${b.description} [${b.evidence}]`).join('; ')}`, 'REQUIREMENTS_BLOCKED')
      const stageRuns = this.store.stageRuns.list({ run_id: run.id, stage_id: stage.id })
      const stepRuns = stageRuns.flatMap(sr => this.store.stepRuns.list({ stage_run_id: sr.id }))
      const proposer = input.proposer ?? this.core.specialists.resolveActor(stage.owner, run.project_id).actor
      const payload = {
        process_id: proc.id, process_version: proc.version, project_id: run.project_id, stage_id: stage.id, stage_display: stage.display_name, run_id: run.id,
        management_card: renderManagementCard(stage), process_overview: renderProcessOverview(proc), artefact_pack: renderArtefactPack(stage.id, stageArtefacts),
        artefact_ids: stageArtefacts.map(a => a.id), artefacts: stageArtefacts.map(a => ({ id: a.id, title: a.title, kind: a.kind, hash: a.content_hash, created_by: a.created_by, session_id: a.agent_session_id, tags: a.tags })),
        superseded_artefact_ids: superseded.map(a => a.id),
        requirements: evaluated, advisory_missing: evaluated.filter(e => !e.blocking && !e.satisfied).map(e => e.id),
        step_summaries: stepRuns.map(s => ({ step_id: s.step_id, actor: s.actor, state: s.state, summary: s.summary, session_id: s.agent_session_id, cost_usd: s.cost_usd, tools_used: s.tools_used })),
        open_questions: runctx.questions(run).filter(q => !q.answer).map(q => `[${q.stage_id}/${q.step_id}] ${q.text}`), answered_questions: runctx.questions(run).filter(q => q.answer).map(q => ({ question: q.text, answer: q.answer })), previous_abstracts: run.run_context.abstracts ?? {},
        participants: this.participantSnapshots(run), stage_cost_usd: stageRuns.reduce((s, r) => s + r.cost_usd, 0), run_cost_usd: this.core.runSpend(run.id), budget_cap_usd: this.core.runCap(run.id),
        notes: input.notes ?? '', gate: stage.gate,
        previous_round: this.previousRound(run, stage.id, stageArtefacts),
        source_questions: this.sourceQuestions(run),
      }
      const proposal = this.decisions.propose({ run, proc, stage, payload, confidence: input.confidence ?? 0.9, risk: inferRisk(stage.gate.type, this.core.gateTypes), proposer })
      if (proposal.status === 'pending') {
        this.save({ ...run, state: 'waiting_gate', waiting_proposal_id: proposal.id })
        this.core.record('process/waiting-gate', proposer, { run_id: run.id, stage_id: stage.id, proposal_id: proposal.id, gate: stage.gate.type, decided_by: stage.gate.decided_by, deadline_at: proposal.deadline_at }, { kind: 'run', id: run.id })
        // Jury-decided gates settle themselves once the reviewers have voted (after this lock is released).
        if (stage.gate.decided_by === 'jury' || stage.gate.decided_by === 'jury_only') setTimeout(() => { this.decisions.juryDecide(proposal.id).catch(error => this.ctx.logger.warn('companai jury decision failed for %s: %o', proposal.id, error)) }, 0)
      }
      return this.store.proposals.require(proposal.id)
    })
  }

  /** Called by the DecisionChain once a proposal is settled. Must run inside the run lock held by the caller or acquire it. */
  resolveGate(runId: string, proposalId: string, verdict: 'approved' | 'blocked' | 'rejected' | boolean, reason: string, amended: boolean, decidedBy: string, feedback: string[] = [], accepted: string[] = []): ProcessRun {
    const outcome = verdict === true ? 'approved' : verdict === false ? 'rejected' : verdict
    let run = this.run(runId)
    const proc = this.process(run.process_id, run.process_version)
    const stage = getStage(proc, run.current_stage_id!)
    if (run.waiting_proposal_id && run.waiting_proposal_id !== proposalId) throw new ProcessError(`Run ${runId} waits on ${run.waiting_proposal_id}, not ${proposalId}`, 'PROPOSAL_MISMATCH')
    run = this.save({ ...run, waiting_proposal_id: undefined as never })
    const artefacts = this.typeUntyped(stage, this.store.artefacts.list({ run_id: run.id, stage_id: stage.id }).filter(a => !a.meeting_id && a.step_id !== 'reflection'))
    if (outcome === 'blocked') {
      // Rework: the stage stays current, the feedback becomes binding for the rerun, and the stage executes again on its own.
      const prior = (run.run_context.gate_feedback ?? {})[stage.id] ?? []
      // What the stage is offering the gate this time, as content rather than as a count: title and content hash of
      // every deliverable, the salvage note excluded because it names its own attempt and would differ every time.
      // The latest per title, which is what the gate itself judges — a rework republishes rather than overwrites, so
      // counting every revision would make an unchanged rework look like a changed one.
      // What the jury is done with, kept across reworks: a deliverable frozen once stays frozen, because the
      // gate that accepted it will not be shown it again. The entry records which artefact and which bytes were
      // accepted, so a later reader can see what the freeze was a freeze *of*.
      const latest = read.latestPerTitle(artefacts)
      const frozenBefore = (run.run_context.accepted_deliverables ?? {})[stage.id] ?? {}
      const frozen = { ...frozenBefore }
      for (const key of accepted) {
        const art = latest.find(a => deliverableKey(a) === key)
        if (art) frozen[key] = { artefact_id: art.id, content_hash: art.content_hash, title: art.title, by: decidedBy, at: Date.now() }
      }
      // The fingerprint is about the work still in question. Including frozen deliverables would let an
      // unchanged rework of the open ones look like progress, which is the thing the stall check exists to see.
      const open = latest.filter(a => !frozen[deliverableKey(a)])
      const fingerprint = stageFingerprint(open)
      const votes = this.store.proposals.get(proposalId)?.jury?.votes ?? []
      const entry: GateFeedbackEntry = { at: Date.now(), by: decidedBy, proposal_id: proposalId, reason, feedback, attempt: run.stage_attempt[stage.id] ?? 1, fingerprint, accepted: Object.keys(frozen),
        votes: votes.map(v => ({ role: v.role, vote: v.vote, finding: v.finding, fix: v.fix, missing: v.missing ?? [] })),
        deliverables: latest.filter(a => !a.tags.includes('salvage')).map(a => ({ key: deliverableKey(a), artefact_id: a.id, title: a.title, content_hash: a.content_hash })) }
      const reworks = prior.length + 1
      // A block is not a reason to stop, but an unchanged answer is. The rework loop used to be bounded only by the
      // run's Usage cap, and once that default went to 0 nothing bounded it at all: a stage could be blocked, rerun
      // and blocked again on byte-identical deliverables until somebody noticed. If the personas hand the gate
      // exactly what it just refused, the loop is not converging and the next pass will not converge either, so it
      // goes to the human with both accounts rather than spending another turn. A rework that changed something —
      // anything — is the ordinary case and continues.
      const last = prior.length ? prior[prior.length - 1] : undefined
      const countedFrom = Number(((run.run_context.rework_counted_from as Record<string, number> | undefined) ?? {})[stage.id] ?? 0)
      // A block right after a person's rejudge is not a stall: nothing was reworked between the two verdicts, so
      // the bytes are the same by construction. The stall check compares reworks, and this was not one.
      const stalled = prior.length > countedFrom && !!last?.fingerprint && !!fingerprint && last.fingerprint === fingerprint
      const context = { ...run.run_context, gate_feedback: { ...(run.run_context.gate_feedback ?? {}), [stage.id]: [...prior, entry] }, accepted_deliverables: { ...(run.run_context.accepted_deliverables ?? {}), [stage.id]: frozen } }
      // And a bound on how often a stage may be sent back at all. The stall check catches the loop that stopped
      // changing; it does not catch the one that changes a date each round. `maxReworks` blocks are a stage the
      // jury and the author cannot settle between them, and the person is told so with the whole reason — the
      // 200-character cut that used to be stored here ended the inbox entry mid-sentence.
      const cap = this.core.config.maxReworks
      // Counted from the last time a person put the run back to work: what they resumed is a fresh try, not the
      // 24th of a loop they already stopped.
      const capped = cap > 0 && reworks - countedFrom >= cap
      if (stalled || capped) {
        const why = stalled ? `stage ${stage.id} was blocked ${reworks} times and the last rework changed nothing` : `stage ${stage.id} was blocked ${reworks} times, the most a stage may be sent back on its own`
        run = this.save({ ...run, state: 'failed', last_error: `${why}. Last verdict: ${reason}`, run_context: { ...context, autonomy_stopped: true } })
        this.core.record(stalled ? 'process/rework-stalled' : 'process/rework-capped', decidedBy, { run_id: run.id, stage_id: stage.id, proposal_id: proposalId, reason, feedback, rework: reworks, fingerprint, cap }, { kind: 'run', id: run.id })
        return run
      }
      // The marker the next execution reads: this one is a rework, so it re-runs the stage's steps whole.
      run = this.save({ ...run, state: 'running', run_context: { ...context, rework_stage: stage.id } })
      this.core.record('process/gate-blocked', decidedBy, { run_id: run.id, stage_id: stage.id, proposal_id: proposalId, reason, feedback, rework: reworks }, { kind: 'run', id: run.id })
      if (this.autonomous(proc)) setTimeout(() => this.autoExecute(runId), 0)
      return run
    }
    if (outcome === 'rejected' && hasCompanyRole(proc, 'guideline_change')) this.core.meetings?.settleDeltas(run.id, 'rejected', decidedBy)
    if (outcome === 'approved') {
      this.advance(run, proc, stage, reason, artefacts, amended, decidedBy)
      this.applyOnApprove(this.run(runId), stage, reason, proposalId, decidedBy)
      void this.digestStageArtefacts(runId, stage.id).catch(error => this.ctx.logger.warn('companai: stage digest after approval failed for %s/%s: %o', runId, stage.id, error))
      const advanced = this.run(runId)
      if (this.autonomous(proc) && advanced.state === 'running' && advanced.current_stage_id) setTimeout(() => this.autoExecute(runId), 0)
      return advanced
    }
    // Rejected: the flaw is fundamental; the whole process stops.
    run = this.save({ ...run, state: 'aborted', last_error: `gate rejected by ${decidedBy}: ${reason}` })
    this.core.record('process/gate-rejected', decidedBy, { run_id: run.id, stage_id: stage.id, proposal_id: proposalId, reason, feedback, aborted: true }, { kind: 'run', id: run.id })
    return run
  }

  private advance(run: ProcessRun, proc: Process, stage: Stage, reason: string, artefacts: Artefact[], amended = false, decidedBy = 'system'): ProcessRun {
    // The deliverables, once each: every version of every artefact used to be listed, and the design stage's
    // abstract ran to 17 000 characters of superseded titles in every later step's prompt.
    const abstract = renderAbstract(proc, stage, reason, read.latestPerTitle(artefacts.filter(a => !a.tags.includes('salvage'))).map(a => a.title), amended)
    const next = nextStageId(proc, stage.id)
    // A run that arrives at a stage with nothing after it has either finished or fallen off the end of its process,
    // and the engine cannot tell those apart on its own: both look like "no next stage". The stage says which by
    // declaring `ends_line`. Where it does not, the run still completes — the work is approved, and refusing to
    // finish it would strand it — but the gap is recorded and put in front of a person, because a line of work that
    // stops without saying what comes next is how a project quietly ends.
    const gap = !next && !stage.ends_line
    const hold = next ? this.holdFor(run, getStage(proc, next), Date.now()) : undefined
    const updated = this.save({
      ...run, completed_stages: [...run.completed_stages, stage.id], current_stage_id: next as never, state: next ? (hold ? 'held' : 'running') : 'completed', waiting_proposal_id: undefined as never,
      run_context: { ...run.run_context, abstracts: { ...((run.run_context.abstracts as Record<string, string> | undefined) ?? {}), [stage.id]: abstract }, ...(gap ? { continuation_gap: stage.id } : {}), ...(hold ? { hold } : {}) },
    })
    this.core.record(next ? 'process/advanced' : 'process/completed', decidedBy, { run_id: run.id, from_stage: stage.id, to_stage: next ?? null, reason, abstract, artefact_ids: artefacts.map(a => a.id) }, { kind: 'run', id: run.id })
    if (hold) this.core.record('process/held', 'system', { run_id: run.id, stage_id: hold.stage_id, until: hold.until }, { kind: 'run', id: run.id })
    if (gap) this.core.record('process/continuation-missing', decidedBy, { run_id: run.id, stage_id: stage.id, process_id: proc.id, reason: `stage ${stage.id} is the last of ${proc.id} and does not declare ends_line: the run stopped without saying what follows` }, { kind: 'run', id: run.id })
    // A finished run means free hands: whoever drives the company decides what comes next now, not at the next tick.
    if (!next) try { this.onRunFinished?.(updated) } catch (error) { this.ctx.logger.warn('companai: run-finished hook failed: %o', error) }
    return updated
  }

  // -- human intervention ---------------------------------------------------------------------------
  steer(runId: string, instruction: string, actor = 'human'): ProcessRun {
    let run = this.run(runId)
    const steers = [...(run.run_context.steers ?? []), { at: Date.now(), by: actor, text: instruction }]
    const unblock = STEERABLE_STATES.has(run.state)
    const { autonomy_stopped: _steered, ...ctx } = run.run_context
    run = this.save({ ...run, run_context: { ...(unblock ? ctx : run.run_context), steers }, ...(unblock ? { state: 'running', last_error: undefined as never } : {}) })
    this.core.record('process/steered', actor, { run_id: runId, instruction, unblocked: unblock, state: run.state }, { kind: 'run', id: runId })
    if (unblock && this.autonomous(this.process(run.process_id, run.process_version))) setTimeout(() => this.autoExecute(runId), 0)
    return run
  }
  /**
   * Stop a run because the process is about to be replaced, in a way the next boot can tell from a human interrupt.
   *
   * The difference matters in both directions. A person who interrupts a run wants it to stay stopped until they
   * say otherwise, so recovery must not touch it. A run parked for a deploy was stopped by the deploy and nobody
   * decided anything about it, so leaving it parked afterwards turns every deploy into a list of runs somebody has
   * to remember to restart. The reason string is the marker, and `DEPLOY_PARK_REASON` is what recovery looks for.
   */
  parkForDeploy(runId: string, note?: string): ProcessRun {
    return this.interrupt(runId, note ? `${DEPLOY_PARK_REASON}: ${note}` : DEPLOY_PARK_REASON, 'policy:deploy')
  }

  /**
   * What a deploy would interrupt right now: every stage being executed, with the step it is in and how long that
   * step has been running.
   *
   * Read before a drain, by the person about to deploy. The drain's own timeout is a default, and the default is
   * what bites: on the box four deploys in one afternoon each landed inside a persona step that needs 25 to 50
   * minutes, each one parked the run after 180 s, and the attempt was lost every time (issue #20). Whether to wait
   * for a step 36 minutes in, or to come back later, is a decision the deploy cannot make and the person can —
   * once it is shown what is there.
   */
  inflight(): InflightStage[] {
    const now = Date.now()
    const rows: InflightStage[] = []
    for (const job of this.store.jobs.list({ status: 'running' })) {
      if (job.kind !== 'stage-execution' || typeof job.ref.run_id !== 'string') continue
      const run = this.store.runs.get(job.ref.run_id)
      if (!run || !run.current_stage_id) continue
      const stageRun = this.store.stageRuns.list({ run_id: run.id, stage_id: run.current_stage_id }).filter(sr => sr.state === 'running').sort((a, b) => b.started_at - a.started_at)[0]
      const step = this.store.stepRuns.list({ run_id: run.id, state: 'running' }).filter(sr => !stageRun || sr.stage_run_id === stageRun.id).sort((a, b) => b.started_at - a.started_at)[0]
      rows.push({
        run_id: run.id, process_id: run.process_id, project_id: run.project_id ?? null, stage_id: run.current_stage_id,
        attempt: stageRun?.attempt ?? run.stage_attempt[run.current_stage_id] ?? 1,
        stage_age_ms: now - (stageRun?.started_at ?? job.created_at),
        step_id: step?.step_id ?? null, actor: step?.actor ?? null, step_age_ms: step ? now - step.started_at : null,
      })
    }
    return rows.sort((a, b) => (b.step_age_ms ?? b.stage_age_ms) - (a.step_age_ms ?? a.stage_age_ms))
  }

  interrupt(runId: string, reason = 'human interrupt', actor = 'human'): ProcessRun {
    const run = this.run(runId)
    if (run.state === 'waiting_gate') throw new ProcessError('Run is waiting at a gate — decide or steer instead of interrupting', 'WAITING_GATE')
    if (run.state === 'completed' || run.state === 'aborted') throw new ProcessError(`Run is ${run.state}`, 'TERMINAL')
    const updated = this.save({ ...run, state: 'interrupted', run_context: { ...run.run_context, interrupt_reason: reason, interrupted_by: actor } })
    this.aborts.get(runId)?.abort()
    this.core.record('process/interrupted', actor, { run_id: runId, reason, agents_cancelled: this.aborts.has(runId) }, { kind: 'run', id: runId })
    return updated
  }
  /**
   * Put a stopped run back to work. `rejudge`: do not run the stage again first — propose its gate on the
   * deliverables it already has, so a jury under new rules judges the work that is there before anybody spends a
   * turn rewriting it. What that jury accepts is frozen, and only what it sends back is reworked.
   */
  resume(runId: string, actor = 'human', opts: { rejudge?: boolean } = {}): ProcessRun {
    const run = this.run(runId)
    if (!['interrupted', 'failed', 'blocked_budget', 'blocked_usage', 'waiting_requirements'].includes(run.state)) throw new ProcessError(`Run ${runId} is ${run.state}; nothing to resume`, 'NOT_INTERRUPTED')
    const pending = run.run_context.pending_effect as { effect: string; stage_id: string; decided_by: string } | undefined
    if (pending) {
      const fx = this.effects.get(pending.effect)
      if (!fx) throw new ProcessError(`no effect handler registered for ${pending.effect}`, 'BAD_STATE')
      fx(run, pending.decided_by)
      this.core.record('process/effect-applied', actor, { run_id: runId, stage_id: pending.stage_id, effect: pending.effect, retried: true }, { kind: 'run', id: runId })
    }
    // Someone (or the supervisor) is putting this run back to work, so the company's "I have given up on it" flag goes:
    // keeping it would leave the run outside every recovery path for the rest of its life.
    // And whatever bound stopped this run is not stopping it any more: a stale `usage_block` would have the console
    // naming a cap that no longer applies, and the company raising the wrong one.
    // `restart_recoveries` goes too: a person putting the run back to work is not one of the restarts the cap is
    // counting, and leaving the tally behind means the next deploy inherits a run that is already two strikes down.
    // `deploy_parks` likewise: on the box a run resumed by hand after its third park was failed again by the very next
    // deploy, because the resume kept the tally and recovery counted that park as the fourth.
    const { pending_effect: _dropped, autonomy_stopped: _resumed, usage_block: _unblocked, restart_recoveries: _recovered, deploy_parks: _parked, ...ctx0 } = run.run_context
    // The rework cap counts from here: the blocks before this resume are the loop the person just stopped.
    const stageId = run.current_stage_id
    const priorBlocks = stageId ? (((ctx0.gate_feedback as Record<string, unknown[]> | undefined) ?? {})[stageId] ?? []).length : 0
    const ctx1 = stageId ? { ...ctx0, rework_counted_from: { ...((ctx0.rework_counted_from as Record<string, number> | undefined) ?? {}), [stageId]: priorBlocks } } : ctx0
    const proc = this.store.processes.get(run.process_id, run.process_version)
    const stage = proc && stageId ? getStage(proc, stageId) : undefined
    const rejudge = opts.rejudge === true && !!stage && stage.gate.type !== 'none' && this.store.artefacts.count({ run_id: run.id, stage_id: stageId!, meeting_id: null }) > 0
    if (opts.rejudge && !rejudge) throw new ProcessError(`Run ${runId} has nothing at ${stageId ?? 'its stage'} to judge again; resume without rejudge to run the stage`, 'BAD_REQUEST')
    const { rework_stage: _rework, ...ctx } = ctx1
    const updated = this.save({ ...run, state: 'running', last_error: undefined as never, run_context: rejudge ? ctx : ctx1 })
    this.core.record('process/resumed', actor, { run_id: runId, from: run.state, rejudge, rework_counted_from: priorBlocks }, { kind: 'run', id: runId })
    // A person acting on the run is a reason for autonomy to try its gates again (issue #24).
    this.decisions.reconsiderUndecidable({ run_id: runId }, `resumed by ${actor}`)
    if (rejudge) { setTimeout(() => { void this.proposeGate(runId, { proposer: run.initiator ?? 'system' }).catch(error => this.ctx.logger.warn('companai: gate proposal on rejudge failed: %o', error)) }, 0); return updated }
    // Resuming means the stage runs again: an autonomous process picks up at once, a manual one waits for execute.
    if (proc && this.autonomous(proc) && updated.current_stage_id && !updated.waiting_proposal_id) setTimeout(() => this.autoExecute(runId), 0)
    return updated
  }
  setBudgetCap(runId: string, capUsd: number, actor = 'human'): ProcessRun {
    const updated = this.save({ ...this.run(runId), budget_cap_usd: capUsd })
    this.core.record('budget/cap-set', actor, { run_id: runId, cap_usd: capUsd }, { kind: 'run', id: runId })
    return updated
  }

  // -- Usage caps ------------------------------------------------------------------------
  /**
   * `Usage` booked to one stage of this run, across every attempt at it. The ledger keys on the stage *run*, so a
   * stage that was retried is the sum of its attempts — which is what a `Stage split` bounds: the stage, not one try.
   */
  stageUsage(runId: string, stageId: string): number {
    return this.store.stageRuns.list({ run_id: runId, stage_id: stageId })
      .reduce((total, sr) => total + this.core.store.ledger.sum({ stage_run_id: sr.id }).usage_tokens, 0)
  }

  /** The `Stage split` in force for a stage, if this run reserved one. */
  stageUsageCap(run: ProcessRun, stageId: string): number | undefined {
    return (run.run_context.stage_usage_caps ?? {})[stageId]
  }

  /**
   * Whether this stage may still take a turn, and what it is told when it may not. A split binds before the run's
   * own cap: it is the tighter of the two by construction, and the message has to name the one that actually stopped
   * the work, because raising the other leaves the run exactly as stuck.
   */
  usageBlock(run: ProcessRun, stageId: string): UsageExceededError | undefined {
    const split = this.stageUsageCap(run, stageId)
    if (split !== undefined && split > 0) {
      const used = this.stageUsage(run.id, stageId)
      if (used >= split) return new UsageExceededError(`Stage ${stageId} spent its split of ${split.toLocaleString()} tokens (used ${used.toLocaleString()}); raise the split or drop it to let the stage draw on the run`, { scope: 'stage', stage_id: stageId, used_tokens: used, cap_tokens: split, run_id: run.id })
    }
    const cap = this.core.runUsageCap(run.id)
    if (cap <= 0) return undefined
    const used = this.core.runUsage(run.id)
    if (used < cap) return undefined
    return new UsageExceededError(`Run ${run.id} spent its Usage cap of ${cap.toLocaleString()} tokens (used ${used.toLocaleString()}); raise the cap to carry on`, { scope: 'run', used_tokens: used, cap_tokens: cap, run_id: run.id })
  }

  /**
   * What a turn of this stage is told mid-answer when the tokens run out: the sentence that closes its tools.
   *
   * Asked after every answer of every turn, and each ask is a ledger aggregate, so the answer is held for
   * {@link USAGE_WATCH_TTL_MS}. Being one answer late costs one turn's tokens; asking `maxParallel` times per
   * message would put a table scan on the hot path of every step.
   */
  private outOfTokensFor(run: ProcessRun, stageId: string): () => string | undefined {
    let checkedAt = 0
    let answer: string | undefined
    return () => {
      const now = Date.now()
      if (now - checkedAt < USAGE_WATCH_TTL_MS) return answer
      checkedAt = now
      answer = this.usageBlock(this.store.runs.get(run.id) ?? run, stageId)?.message
      return answer
    }
  }

  /** Give this run a `Usage cap` of its own. 0 is unlimited. */
  setUsageCap(runId: string, tokens: number, actor = 'human'): ProcessRun {
    const capped = Math.max(0, Math.round(tokens))
    const updated = this.save({ ...this.run(runId), usage_cap_tokens: capped })
    this.core.record('budget/usage-cap-set', actor, { run_id: runId, cap_tokens: capped, used_tokens: this.core.runUsage(runId) }, { kind: 'run', id: runId })
    return updated
  }

  /** Reserve part of this run's `Usage cap` for one stage, or drop the split with `undefined`. */
  setStageUsageCap(runId: string, stageId: string, tokens: number | undefined, actor = 'human'): ProcessRun {
    const run = this.run(runId)
    getStage(this.process(run.process_id, run.process_version), stageId)
    const current = { ...(run.run_context.stage_usage_caps ?? {}) }
    if (tokens === undefined) delete current[stageId]
    else current[stageId] = Math.max(1, Math.round(tokens))
    const updated = runctx.patch(this.store, runId, { stage_usage_caps: Object.keys(current).length ? current : undefined })
    this.core.record('budget/stage-split-set', actor, { run_id: runId, stage_id: stageId, cap_tokens: tokens ?? null, used_tokens: this.stageUsage(runId, stageId) }, { kind: 'run', id: runId })
    return updated
  }

  /**
   * What each stage has spent, and the `Stage split` bounding it where the run set one. One ledger read for the
   * whole run, summed per stage over its attempts; `stageRuns` may be passed by a caller that already holds them.
   */
  stageUsageViews(run: ProcessRun, proc: Process, stageRuns?: StageRun[]): Record<string, { used_tokens: number; cap_tokens?: number }> {
    const splits = run.run_context.stage_usage_caps ?? {}
    const byStageRun = this.core.store.ledger.usageByStageRun(run.id)
    const attempts = stageRuns ?? this.store.stageRuns.list({ run_id: run.id })
    return Object.fromEntries(proc.stages.map(st => {
      const split = splits[st.id]
      const used = attempts.filter(sr => sr.stage_id === st.id).reduce((n, sr) => n + (byStageRun[sr.id] ?? 0), 0)
      return [st.id, { used_tokens: used, ...(split !== undefined ? { cap_tokens: split } : {}) }]
    }))
  }

  /**
   * Override the Priority this run's process implies, or drop the override (`undefined`) and go back to it. The
   * one case that needs this: a company process the human wants now, ahead of the project work it would yield to.
   */
  setPriority(runId: string, priority: Priority | undefined, actor = 'human'): ProcessRun {
    this.run(runId)
    const updated = runctx.patch(this.store, runId, { priority })
    this.core.record('schedule/priority-set', actor, { run_id: runId, priority: priority ?? null, effective: this.core.priorityOf(updated) }, { kind: 'run', id: runId })
    return updated
  }

  /** Everything the UI needs for one run. */
  /**
   * Everything a run page paints. `timing` returns how long each read took, in ms, for measuring on a box whose
   * database nobody can open: the page was 3 s on one and nothing in the code said where.
   */
  runDetail(runId: string, opts: { timing?: boolean } = {}) {
    const timing: Record<string, number> = {}
    const timed = <T>(name: string, fn: () => T): T => { const t0 = performance.now(); const v = fn(); timing[name] = Math.round((performance.now() - t0) * 10) / 10; return v }
    const run = this.run(runId)
    const proc = this.process(run.process_id, run.process_version)
    const stage = this.currentStage(run)
    const stageRuns = timed('stage_runs', () => this.store.stageRuns.list({ run_id: runId }))
    const stepRuns = timed('step_runs', () => this.store.stepRuns.list({ run_id: runId }))
    const artefacts = timed('artefacts', () => this.store.artefacts.list({ run_id: runId }, { orderBy: 'created_at ASC' }).map(a => ({ ...a, content: a.content.length > 20000 ? a.content.slice(0, 20000) + '\n\n*… truncated*' : a.content })))
    const proposals = timed('proposals', () => this.store.proposals.list({ run_id: runId }, { orderBy: 'created_at ASC' }))
    const decisions = timed('decisions', () => this.store.decisions.list({ run_id: runId }))
    const spend = timed('ledger', () => this.core.store.ledger.sum({ run_id: runId }))
    // Once, for both `by_stage` and `usage`: built twice it was 840 ms of the page on the box.
    const perStage = timed('stage_usage', () => this.stageUsageViews(run, proc, stageRuns))
    // Questions: normalise old string entries and backfill the asker from the step records.
    const questions = runctx.questions(run).map(q => q.actor === 'unknown' ? { ...q, actor: stepRuns.find(sr => sr.step_id === q.step_id && this.store.stageRuns.get(sr.stage_run_id)?.stage_id === q.stage_id)?.actor ?? 'unknown', asked_at: q.asked_at || (stepRuns.find(sr => sr.step_id === q.step_id)?.ended_at ?? 0) } : q)
    return {
      run: { ...read.runRow(run), run_context: { ...runctx.view(run), open_questions: questions } }, process: proc, latest_version: this.store.processes.get(run.process_id)?.version ?? run.process_version, stage, management_card: stage ? renderManagementCard(stage) : '', requirements: stage ? this.evaluateRequirements(stage, run) : [],
      stage_runs: stageRuns, step_runs: stepRuns, artefacts, proposals, decisions,
      // Derived here rather than in the browser: one answer per question, one current version per deliverable,
      // one account of where each stage stands.
      questions: read.questionBuckets(questions),
      // The other runs of this process in this project, which the header shows as "a newer run exists" or the
      // list of older ones. It used to be a second call the browser could not start until this one answered —
      // `runs.list` needs `process_id`, which only arrives with the run — so opening a run cost two round trips
      // in series and refetched a whole process's runs on every event. Three fields each, decided here.
      siblings: this.store.runs
        .list({ process_id: run.process_id, ...(run.project_id ? { project_id: run.project_id } : {}) }, { orderBy: 'created_at DESC', limit: SIBLING_RUNS_LIMIT })
        .filter(r => r.id !== runId)
        .map(r => ({ id: r.id, state: r.state, created_at: r.created_at })),
      by_stage: timed('by_stage', () => read.stageViews({ run, stageIds: proc.stages.map(st => st.id), artefacts, stageRuns, stepRuns, proposals, stageUsage: perStage })),
      budget: { cap_usd: this.core.runCap(runId), spent_usd: spend.cost_usd, input_tokens: spend.input_tokens, output_tokens: spend.output_tokens, per_stage: Object.fromEntries(proc.stages.map(s => [s.id, stageRuns.filter(r => r.stage_id === s.id).reduce((a, r) => a + r.cost_usd, 0)])) },
      // The `Usage cap`: what this run may spend on the hardware, beside what it may spend in money.
      usage: timed('usage', () => ({ cap_tokens: this.core.runUsageCap(runId), used_tokens: spend.usage_tokens, ...(run.run_context.usage_block ? { block: run.run_context.usage_block } : {}), per_stage: perStage })),
      jobs: timed('jobs', () => this.store.jobs.list({ kind: 'stage-execution', run_id: runId }, { orderBy: 'created_at DESC' })),
      ...(opts.timing ? { timing } : {}),
    }
  }
}

/** How long the in-turn usage watch holds its answer before it asks the ledger again. */
const USAGE_WATCH_TTL_MS = 5_000

function groupSteps(steps: Step[]): Step[][] {
  const groups: Step[][] = []
  const byGroup = new Map<string, Step[]>()
  for (const s of steps) {
    if (s.parallel_group) {
      const g = byGroup.get(s.parallel_group)
      if (g) { g.push(s); continue }
      const fresh = [s]; byGroup.set(s.parallel_group, fresh); groups.push(fresh)
    } else groups.push([s])
  }
  return groups
}

/** One gate round a stage was sent back from, as `run_context.gate_feedback[stage]` keeps it. */
export type GateFeedbackEntry = {
  at: number; by: string; proposal_id: string; reason: string; feedback: string[]; attempt: number; fingerprint: string; accepted: string[]
  votes?: { role: string; vote: string; finding?: string | undefined; fix?: string | undefined; missing: string[] }[]
  deliverables?: { key: string; artefact_id: string; title: string; content_hash: string }[]
}

/**
 * The artefacts a step is shown. Not every artefact the run ever published: the latest version of each deliverable
 * of every earlier stage, the latest of each deliverable of this stage (so a rework sees what it is revising and
 * the salvage note of the attempt before, not fifty superseded revisions), and nothing a meeting or a reflection
 * wrote. On the box a step of the 35th attempt was listing 52 artefacts, 48 of them earlier versions of the two it
 * was about to write.
 */
export function stepArtefacts(all: Artefact[], stageId: string): { shown: Artefact[]; hidden: number } {
  const relevant = all.filter(a => !a.meeting_id && a.step_id !== 'reflection' && !a.tags.includes('superseded'))
  const deliverables = read.latestPerTitle(relevant.filter(a => !a.tags.includes('salvage')))
  const salvage = relevant.filter(a => a.tags.includes('salvage') && a.stage_id === stageId).slice(-1)
  const shown = [...deliverables, ...salvage].sort((a, b) => a.created_at - b.created_at)
  return { shown, hidden: relevant.length - shown.length }
}

/** What an earlier attempt at this step delivered and why the engine refused it: the binding correction for the next one. */
export type LastAttempt = { error: string; attempt: number; artefacts: { id: string; title: string; artefact_type?: string | undefined; kind: string }[] }

function buildStepPrompt(run: ProcessRun, stage: Stage, step: Step, prior: Artefact[], priorInStage: string[], inbox = '', continuation?: { n: number; reason: string }, assigner?: { actor: string; why: string }, lastAttempt?: LastAttempt, previousOccurrence?: Artefact[]): string {
  const lines: string[] = [`# Task: ${step.name} (step \`${step.id}\` of stage \`${stage.id}\`)`, '']
  if (assigner) lines.push(`## Assigned by`, `\`${assigner.actor}\` (${assigner.why}). Questions about scope, priorities and decisions go there: \`companai_send_message\` (kind request, numbered questions with your recommended answer each), then \`companai_await_reply\`. Facts you look up yourself. No answer (they declined, or nobody was scheduled): take your recommended answer and record the assumption in your artefact.`, '')
  // A step that failed on its deliverable contract used to be run again with the same prompt, and on the box the
  // same persona published the same three wrongly typed artefacts three attempts in a row. The refusal is now the
  // first thing the next attempt reads.
  if (lastAttempt) lines.push(`## Your last attempt at this step was refused (attempt ${lastAttempt.attempt}) — fix this first`, `The engine failed it: **${lastAttempt.error}**.`,
    ...(lastAttempt.artefacts.length ? ['It published:', ...lastAttempt.artefacts.map(a => `- \`${a.id}\` ${a.title} [${a.kind}${a.artefact_type ? `, artefact_type ${a.artefact_type}` : ', no artefact_type'}]`), 'Those are published and readable; do not republish them unchanged. Deliver exactly what the refusal names, with the required artefact_type set on the publish call.'] : ['It published nothing. Publish the deliverable this step owes.']), '')
  if (continuation) lines.push(`## Continuation ${continuation.n} of ${step.max_continuations}: the work is not finished`, `A check after your previous turn found: ${continuation.reason}`, 'Continue exactly there. Do not repeat what is done; publish a short artefact for this part when you finish.', '')
  if (step.description) lines.push(step.description, '')
  if (step.uses) lines.push(`Suggested approach/tool: \`${step.uses}\`.`, '')
  const topic = run.run_context.topic ?? run.run_context.prompt ?? run.run_context.goal
  if (topic) lines.push(`## Run brief`, String(topic), '')
  const occ = run.run_context.occurrence
  if (occ) {
    // A scheduled run is one of a series: what it is worth is mostly what changed since the last one.
    const which = occ.entry_id ? `Occurrence ${occ.number} of timetable entry \`${occ.entry_id}\`` : 'A one-off occurrence somebody booked'
    lines.push('## This run is scheduled', `${which}, due ${new Date(occ.due).toISOString()}.`,
      ...(occ.previous_run_id ? [`The previous occurrence was run \`${occ.previous_run_id}\`.${previousOccurrence?.length ? ' It published (read what you need with `companai_read_artefact`, then report what changed since):' : ' It published nothing.'}`, ...(previousOccurrence ?? []).map(a => `- \`${a.id}\` ${a.title}`)] : ['There was no earlier occurrence to compare with.']), '')
  }
  const steers = (run.run_context.steers as { text: string; by: string }[] | undefined) ?? []
  if (steers.length) lines.push('## Human steering (binding, latest last)', ...steers.map(s => `- (${s.by}) ${s.text}`), '')
  const fb = ((run.run_context.gate_feedback as Record<string, { at: number; by: string; reason: string; feedback: string[]; attempt: number }[]> | undefined) ?? {})[stage.id] ?? []
  if (fb.length) {
    const last = fb[fb.length - 1]!
    const earlier = (fb as GateFeedbackEntry[]).slice(0, -1)
    lines.push(`## Gate feedback to work in (rework ${fb.length}; this stage was BLOCKED at its gate — fix these points, then it is proposed again)`, `- Decision by ${last.by}: ${last.reason}`, ...last.feedback.map(f => `- ${f}`),
      ...((last as GateFeedbackEntry).deliverables?.length ? ['The versions the gate judged (revise these; do not start over):', ...(last as GateFeedbackEntry).deliverables!.map(d => `- ${d.title} — \`${d.artefact_id}\` (hash ${d.content_hash.slice(0, 12)})`)] : []),
      ...(earlier.length ? ['Earlier rounds, what each asked for:', ...earlier.map(x => `- round ${x.attempt}: ${(x.votes ?? []).filter(v => v.vote === 'block' || v.vote === 'reject').map(v => `${v.role}: ${v.fix ?? v.finding ?? v.missing.join('; ')}`).join(' | ') || x.reason.slice(0, 160)}`)] : []),
      'Build on the existing artefacts of this stage (read them); publish corrected versions and say what changed. Address the fix each juror asked for; what a juror approved, leave as it is.', '')
    // What the jury has finished with, and what is therefore still open. Named by deliverable key rather than by
    // title, because a rework that invents a new name for the same deliverable is how a stage loses track of what
    // it owes: 52 artefacts under 52 titles, none of them recognisable as a revision of another.
    const frozen = (run.run_context.accepted_deliverables ?? {})[stage.id] ?? {}
    const frozenKeys = Object.keys(frozen)
    if (frozenKeys.length) {
      lines.push('## Accepted already — do NOT touch these',
        ...frozenKeys.map(k => `- \`${k}\` — ${frozen[k]!.title} (${frozen[k]!.artefact_id}, hash ${frozen[k]!.content_hash.slice(0, 12)}), accepted by ${frozen[k]!.by}`),
        'The gate will not look at them again and publishing under these types is refused. Rework only what is listed below.', '')
    }
    const owed = stage.metadata.expected_artefacts.length ? stage.metadata.expected_artefacts : []
    lines.push('## What this rework owes',
      ...(owed.length ? owed.map(o => `- ${o}`) : ['- the deliverables named under Deliverables below']),
      'Republish each corrected deliverable under the SAME `artefact_type` as the version it replaces — a new title for the same thing makes it a new deliverable, which cannot be frozen and cannot be compared with what the gate refused.', '')
  }
  const qs = runctx.questions(run)
  const answered = qs.filter(q => q.answer).slice(-10)
  // Capped: ten triage answers ran to 27 000 characters in one prompt. The whole answer is on the message the asker got.
  const clip = (t: string, n: number) => t.length > n ? `${t.slice(0, n).trimEnd()} …` : t
  if (answered.length) lines.push('## Answers to earlier questions (binding; each cut to its first lines — the full answer is in the message you received)', ...answered.map(q => `- Q (${q.stage_id}/${q.step_id}, ${q.actor.split(':')[0]}): ${clip(q.text, 300)}\n  A (${q.answered_by ?? 'human'}): ${clip(q.answer!, 600)}`), '')
  const open = qs.filter(q => !q.answer).slice(-10)
  if (open.length) lines.push('## Earlier questions still unanswered (in triage or with the human; do not re-ask; proceed with stated assumptions)', ...open.map(q => `- (${q.stage_id}/${q.step_id}) ${clip(q.text, 300)}`), '')
  const abstracts = (run.run_context.abstracts as Record<string, string> | undefined) ?? {}
  if (Object.keys(abstracts).length) lines.push('## Abstracts from completed stages', ...Object.entries(abstracts).map(([k, v]) => `### ${k}\n${clip(v, 3000)}`), '')
  const { shown, hidden } = stepArtefacts(prior, stage.id)
  if (shown.length) {
    lines.push(`## Artefacts available in this run (latest version of each; read with companai_read_artefact${hidden ? `; ${hidden} earlier versions not listed` : ''})`)
    for (const a of shown) lines.push(`- \`${a.id}\` **${a.title}** [${a.kind}] stage ${a.stage_id} by ${a.created_by}${priorInStage.includes(a.id) ? ' (this attempt)' : a.stage_id === stage.id ? ' (this stage, previous attempt)' : ''} — ${a.content.slice(0, 160).replace(/\s+/g, ' ')}`)
    lines.push('')
  }
  if (inbox) lines.push(inbox)
  lines.push('## Deliverables',
    `Expected artefacts for this stage: ${stage.metadata.expected_artefacts.join('; ') || 'at least one markdown report'}.`,
    step.expected_artefact_kinds.length ? `This step MUST publish artefact kind(s): ${step.expected_artefact_kinds.join(', ')}.` : 'Publish at least one artefact.',
    ...(step.expected_artefact_types.length ? [`Set artefact_type on what you publish: ${step.expected_artefact_types.join(', ')}. The kind is the format; the type is what the artefact is.`] : []),
    'Checklist to satisfy before finishing:', ...stage.metadata.checklist.map(c => `- ${c}`),
    '', 'Work step by step. Do the work yourself; spawn a worker (`companai_spawn_worker`) only for a narrow sub-task that would flood your context. Share findings colleagues need with `companai_send_message`. Publish every deliverable with `companai_publish_artefact`, then finish by calling `companai_submit` with a summary and the artefact ids.')
  return lines.join('\n')
}

/**
 * One line of what a tool call is actually doing: the argument that says it (a path, a query, a title, an
 * addressee), not the whole JSON. What the console shows while a persona works.
 */
function toolDetail(args: string): string {
  try {
    const a = JSON.parse(args) as Record<string, unknown>
    const first = ['path', 'file_path', 'pattern', 'query', 'title', 'to', 'task', 'artefact_id', 'command', 'url', 'question']
      .map(k => (typeof a[k] === 'string' ? `${k}=${a[k] as string}` : undefined)).find(Boolean)
    return (first ?? JSON.stringify(a)).slice(0, 200)
  } catch { return args.slice(0, 200) }
}

function lexicalQuery(q: string): Float32Array {
  // Lazy import avoided: the domain lexical embedding is deterministic and cheap.
  return lexicalEmbed(q)
}
import { lexicalEmbedding as lexicalEmbed } from '@companai/domain'

/** The Leitprojekt's charter as a prompt section: mission, standing questions, the roots it may survey, this month's spend. */
function renderLeitCharter(p: Project | undefined): string {
  if (!p || p.kind !== 'leit') return ''
  const c = p.charter
  return [
    `This run belongs to the Leitprojekt **${p.display_name}** (\`${p.id}\`): umbrella work without a deliverable — strategic knowledge, basic research, keeping the company's library in order. A piece of Leitprojekt work is done when this run is done; whatever must be repeated later is a new run.`,
    c?.mission ? `Mission: ${c.mission}` : '',
    c?.standing_questions.length ? `Standing questions:\n${c.standing_questions.map(q => `- ${q}`).join('\n')}` : '',
    c?.roots.length ? `Roots you may survey (read-only; the catalogue scanner refuses anything else): ${c.roots.map(r => `\`${r}\``).join(', ')}` : 'The charter names no roots to survey.',
    p.monthly_cap_usd !== undefined ? `Monthly cap: $${p.monthly_cap_usd.toFixed(2)}.` : '',
  ].filter(Boolean).join('\n')
}

/** One artefact per title (case-insensitive): the latest wins; earlier versions from reworked attempts are superseded. */
