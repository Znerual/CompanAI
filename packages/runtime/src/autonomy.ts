/**
 * Autonomy — the company keeps working when nobody is watching.
 *
 * Three things stall a company that has no human in it, and this supervisor answers each on a tick:
 *
 * - **A gate nobody may decide.** A jury that is not unanimous, a jury whose author is its only reviewer, or a gate
 *   stays pending and the SLA ladder only doubles the deadline. After the grace period the chairman — the role that
 *   carries `final_authority` — reads the management card, the jury's votes and the artefacts, and decides. A block is
 *   not a stop: the stage reworks with the feedback and proposes again. The exception is a gate written
 *   `decided_by: human`, whose effects cannot be undone: the company may not take that decision, so the grace blocks it
 *   rather than approving it.
 * - **A stage that cannot propose its gate.** A blocking requirement it has not satisfied means the company owes itself
 *   evidence, so the stage reworks, bounded like a resume. The one requirement rework cannot fix is a document only a
 *   person can hand over: that waits for the grace and is then interrupted with a reason, never parked forever.
 * - **A run that fell over.** `failed` is resumed; `blocked_budget` gets one cap raise and `blocked_usage` one
 *   doubling of the bound that stopped it, all bounded and
 *   both recorded, so a crash loop costs a few attempts rather than a night of tokens. A run that fell over because
 *   its Endpoint did waits before each resume, longer each time: a dead model server is not back two minutes later.
 * - **A question waiting for a human who is not coming.** Triage marks what it cannot answer inside the company and
 *   escalates it; with nobody there it sits open while the work goes on around it, on stated assumptions nobody ever
 *   confirms. After `questionGraceMs` (days), management answers it in the human's place, and the asker is told the
 *   answer came from the company rather than from a person.
 * - **An idle company with work left to do.** A project with a `goal` and nothing running is the whole point of the
 *   machine standing still: management is asked which process comes next, with what brief and what cap, and that run
 *   is started. This is what "idle time is spent on the project" means in practice.
 *
 * Everything here is bounded and audited: every action has a counter, a ceiling and an event, and a project whose
 * ceilings are spent stops with a reason in the inbox rather than looping.
 */
import type { Context } from '@deepseek-ai/cordis'
import { type ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import * as read from './readmodels.ts'
import { hasCompanyRole, isAuthorizedDecider, type CompanyRole, type ProcessRun, type Project, type Proposal, type Stage } from '@companai/domain'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { juryInflightWindowMs, type DecisionChain } from './decisions.ts'
import * as runctx from './runcontext.ts'
import { classifyFailure } from './endpoints.ts'
import { transientError } from './steppolicy.ts'

/** Company work that says nothing about whether the project itself is making progress. */
const HOUSEKEEPING: CompanyRole[] = ['reflection', 'memory_review']

/** What one tick did, for the log, the console and the tests. */
export interface AutonomyAction {
  project_id?: string
  run_id?: string
  proposal_id?: string
  action: 'gate-decided' | 'gate-blocked' | 'gate-undecidable' | 'run-resumed' | 'cap-raised' | 'run-started' | 'goal-reached' | 'stopped' | 'question-answered' | 'usage-raised'
  detail: string
}

const CHAIRMAN_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['outcome', 'reason'],
  properties: {
    outcome: { type: 'string', enum: ['approved', 'blocked', 'rejected'], description: 'approved = the stage stands; blocked = it is reworked with your reasons; rejected = this process cannot continue.' },
    reason: { type: 'string', description: 'Two sentences at most: what decided it. On a block, exactly what must change.' },
  },
} as unknown as ObjectJsonSchema

const ANSWER_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['answer'],
  properties: {
    answer: { type: 'string', description: 'The binding answer, in two or three sentences. Decide; do not list options.' },
    assumption: { type: 'string', description: 'What you had to assume to answer it, if anything.' },
  },
} as unknown as ObjectJsonSchema

const NEXT_STEP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['start', 'goal_reached', 'wait'], description: 'start = run this process next; goal_reached = the project goal is met, start nothing; wait = there is nothing sensible to start right now.' },
    process_id: { type: 'string', description: 'For start: the process to run, exactly as listed.' },
    brief: { type: 'string', description: 'For start: what this run is for, in the words its first stage should work from.' },
    budget_cap_usd: { type: 'number', description: 'For start: what this run may spend.' },
    reason: { type: 'string', description: 'One sentence: why this is the next step (or why the goal is met).' },
  },
} as unknown as ObjectJsonSchema

export class Autonomy {
  engine!: ProcessEngine
  decisions!: DecisionChain
  /** Ticks overlap on a slow model (a chairman turn is minutes); one tick at a time, the next one sees what it did. */
  private running = false

  constructor(private readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }
  private get cfg() { return this.core.config.autonomyPolicy }

  /** Projects the company drives on its own: a goal to reach and autonomy not switched off for them. */
  goalProjects(): Project[] {
    return this.store.projects.list().filter(p => (p.goal ?? '').trim() && p.autonomy !== false)
  }

  /** Nothing is executing and no meeting is live: the company has hands free. */
  /**
   * Nothing of the company's project work is running. Housekeeping (a reflection, a memory review, a process
   * change) does not count: since it runs in lanes beside project work there is nearly always one going, and a
   * company that waits for its own bookkeeping to finish before starting the next run never starts one — the
   * box sat for five hours with a finished project and two reflections in flight.
   */
  /** Housekeeping: a company process, a process the supervisor never counts, or a run spawned by another run. */
  private isHousekeeping(run: ProcessRun): boolean {
    if (read.parentRunId(run) !== undefined) return true
    const proc = this.store.processes.get(run.process_id, run.process_version)
    return !!proc && (proc.kind === 'company' || HOUSEKEEPING.some(role => hasCompanyRole(proc, role)))
  }

  idle(): boolean {
    const projectWork = this.store.jobs.list({ status: 'running', kind: 'stage-execution' }).some(j => {
      const id = j.ref.run_id
      const run = typeof id === 'string' ? this.store.runs.get(id) : undefined
      return !run || !this.isHousekeeping(run)
    })
    return !projectWork
      && this.store.jobs.list({ status: 'running', kind: 'autonomy-next-step' }).length === 0
      && this.store.meetings.list({ status: 'live' }).length === 0
  }

  /**
   * Runs of a project that are still going somewhere, so the project needs no new work yet. Housekeeping does not
   * count: a reflection or a memory review after every gate would otherwise make a project look permanently busy,
   * and a deferred run is by definition waiting for an idle moment rather than using one.
   */
  private liveRuns(projectId: string): ProcessRun[] {
    return this.store.runs.list({ project_id: projectId }).filter(r => {
      if (!['held', 'running', 'executing', 'waiting_gate', 'waiting_project_start'].includes(r.state)) return false
      if (r.run_context.deferred) return false
      if (this.isHousekeeping(r)) return false
      // A gate the company could not close waits for a person; the project is not busy with it. On the box three
      // chairman gates on process changes held the project "live" for a day while nothing ran.
      if (r.state === 'waiting_gate' && r.waiting_proposal_id && this.store.proposals.get(r.waiting_proposal_id)?.payload.autonomy_undecidable !== undefined) return false
      return true
    })
  }

  private nudged: ReturnType<typeof setTimeout> | undefined
  /** project → when it is worth asking again what comes next. A company that has nothing to do must not pay to be asked every tick. */
  private readonly askAgainAt = new Map<string, number>()

  /**
   * Something freed the company's hands (a run finished). Look at it shortly — coalesced, so ten runs finishing
   * together are one look, and never inside the caller's own transaction.
   */
  nudge(delayMs = 1000, finished?: ProcessRun): void {
    if (!this.core.config.autonomy) return
    // A run of the project finishing is new information: whatever the company said last time, it is worth asking
    // again. A reflection or a triage finishing is not — those end every few minutes, and clearing the hold on
    // each one had management asked whether the goal was met 69 times in an hour, and told 69 times that it was.
    if (!finished || !this.isHousekeeping(finished)) this.askAgainAt.clear()
    if (this.nudged) return
    this.nudged = setTimeout(() => { this.nudged = undefined; void this.tick() }, delayMs)
    this.nudged.unref?.()
  }

  async tick(now = Date.now()): Promise<AutonomyAction[]> {
    // The company is pausing. Every action this loop takes starts an agent, and the restart would cut it off.
    if (this.core.draining) return []
    if (!this.core.config.autonomy || this.running) return []
    this.running = true
    const acted: AutonomyAction[] = []
    try {
      // Gates first: a decided gate frees a run, and a freed run may make the project busy again.
      acted.push(...await this.decideStaleGates(now))
      for (const project of this.goalProjects()) {
        acted.push(...this.unstickRuns(project, now))
        acted.push(...await this.answerEscalatedQuestions(project, now))
        if (this.liveRuns(project.id).length || !this.idle()) continue
        if ((this.askAgainAt.get(project.id) ?? 0) > now) continue
        const next = await this.nextStep(project)
        if (next) acted.push(next)
      }
    } catch (error) {
      this.ctx.logger.warn('companai autonomy tick failed: %o', error)
    } finally { this.running = false }
    for (const a of acted) this.core.record('autonomy/acted', 'policy:autonomy', { ...a }, a.run_id ? { kind: 'run', id: a.run_id } : a.project_id ? { kind: 'project', id: a.project_id } : undefined)
    return acted
  }

  // -- gates ---------------------------------------------------------------------------------

  /** A pending gate whose grace has passed and whose jury could not settle it. */
  private stale(p: Proposal, now: number): boolean {
    if (p.status !== 'pending') return false
    if (typeof p.payload.jury_inflight === 'number' && now - p.payload.jury_inflight < juryInflightWindowMs(this.core.config.agents.juryTimeoutMs)) return false
    const retryAt = p.payload.jury_retry_at
    if (typeof retryAt === 'number' && retryAt > now) return false
    return now - p.updated_at >= this.cfg.gateGraceMs
  }

  private async decideStaleGates(now: number): Promise<AutonomyAction[]> {
    const out: AutonomyAction[] = []
    const driven = new Set(this.goalProjects().map(x => x.id))
    for (const p of this.decisions.pending()) {
      if (!this.stale(p, now)) continue
      const run = this.store.runs.get(p.run_id)
      if (!run?.project_id || !driven.has(run.project_id)) continue
      const gate = p.payload.gate as Stage['gate'] | undefined
      // Two kinds of gate the company may not decide for itself: one a person must take, and one the named jury alone
      // may open. Both are closed on the safe side when the grace passes; neither reaches the chairman.
      if (gate?.decided_by === 'human' || gate?.decided_by === 'jury_only') { try { out.push(await this.blockUndecidable(p, gate.decided_by)) } catch (error) { this.ctx.logger.warn('companai autonomy could not close gate %s: %o', p.id, error) } continue }
      // A gate the company already failed to close once is left to the person it is in front of: retrying it every
      // tick cost an agent turn each time and wrote 390 identical audit rows on the box in one afternoon.
      if (p.payload.autonomy_undecidable !== undefined) continue
      try { out.push(await this.chairmanDecides(p)) } catch (error) { this.ctx.logger.warn('companai autonomy could not decide gate %s: %o', p.id, error) }
    }
    return out
  }

  /**
   * A gate whose effects cannot be undone (`decided_by: human`): the company may not take that decision in a person's
   * absence, and leaving it open forever is the stall this supervisor exists to end. So the grace closes it on the safe
   * side — blocked, by policy, saying why. A person who comes back reads the reason and proposes the stage again
   * (ADR 0007).
   */
  private async blockUndecidable(p: Proposal, decidedBy: 'human' | 'jury_only'): Promise<AutonomyAction> {
    const run = this.store.runs.require(p.run_id)
    const minutes = Math.round(this.cfg.gateGraceMs / 60_000)
    const reason = decidedBy === 'jury_only'
      ? `the jury named on this gate did not settle it within ${minutes} min, and nobody else may: a protection the company can lift by falling quiet is no protection. Blocked rather than approved.`
      : `nobody confirmed a decision that cannot be undone: this gate waits for a person, and none came within ${minutes} min. Blocked rather than approved on the company's word.`
    await this.decisions.decide(p.id, 'blocked', 'policy:autonomy', reason)
    // A block is normally an instruction to rework, but reworking cannot help here: the next proposal waits for the
    // same person and is blocked by the same rule. So the run stops and says why, instead of spending a stage of
    // agent work per grace period until the budget ends it.
    runctx.patch(this.store, run.id, { autonomy_stopped: true })
    try { this.engine.interrupt(run.id, reason, 'policy:autonomy') } catch (error) { this.ctx.logger.warn('companai autonomy could not stop %s after blocking its gate: %o', run.id, error) }
    return { project_id: run.project_id ?? '', run_id: run.id, proposal_id: p.id, action: 'gate-blocked', detail: reason.slice(0, 160) }
  }

  /**
   * The company's own last word on a gate the jury left open. Not a rubber stamp: the chairman gets the same
   * management card and artefact pack the human would see, plus every vote, and may block for rework or reject.
   */
  private async chairmanDecides(p: Proposal): Promise<AutonomyAction> {
    const run = this.store.runs.require(p.run_id)
    const gate = p.payload.gate as Stage['gate']
    const authority = { types: this.core.gateTypes, final_authority: this.core.specialists.rolesWith('final_authority') }
    const candidates = [...new Set([...this.core.specialists.rolesWith('final_authority'), this.core.config.roles.humanDecidesAs, 'management'])]
      .map(role => this.core.specialists.resolveActor(role, run.project_id))
      // Only someone the gate's own rules would let decide it: asking management to close a chairman gate was
      // refused after the turn was spent, every tick.
      .filter(a => !this.decisions.isAuthor(p, a.actor) && isAuthorizedDecider(a.actor, gate, authority))
    // Someone who did not sit on the jury is the better decider. But a juror deciding is still better than a gate that
    // never closes: it now has the whole picture — every vote, the card, the artefacts — which it did not have when it voted.
    const decider = candidates.find(a => !p.jury?.votes.some(v => v.instance_id === a.actor)) ?? candidates[0]
    if (!decider) {
      this.markUndecidable(p, 'every authority that may decide this gate wrote its work or already voted')
      return { project_id: run.project_id ?? '', run_id: run.id, proposal_id: p.id, action: 'gate-undecidable', detail: 'no authority left that may decide it and did not propose or vote on it; it waits for a person' }
    }
    const voted = Boolean(p.jury?.votes.some(v => v.instance_id === decider.actor))
    const votes = (p.jury?.votes ?? []).map(v => `- ${v.role}: ${v.vote} — ${v.rationale.slice(0, 300)}${v.missing?.length ? ` (missing: ${v.missing.join('; ')})` : ''}`).join('\n')
    const persona = this.core.specialists.prompt(decider, [
      { title: 'The gate', text: String(p.payload.management_card ?? '') },
      { title: 'What the stage produced', text: String(p.payload.artefact_pack ?? '').slice(0, 12000) },
      ...(votes ? [{ title: 'What the jury said', text: votes }] : []),
    ], '- Decide. Do not ask questions: there is nobody to answer them.')
    const prompt = [
      `This gate (${p.process_id} / ${p.stage_id}, ${gate.type}) has been open for ${Math.round((Date.now() - p.created_at) / 60_000)} minutes and the jury could not settle it${votes ? '' : ' (no jury voted)'}. There is no human to ask: you decide, as the company's final authority.`,
      ...(voted ? ['You voted on this gate yourself. You are deciding it now with everything in front of you — every other vote, the card and the artefacts — so weigh those, not only what you said before.'] : []),
      'Approve if the stage did its job well enough to build on. Block if it must be reworked — then your reason is the instruction the personas work from, so make it concrete. Reject only when this process cannot lead anywhere.',
      'Finish with companai_submit.',
    ].join('\n\n')
    const r = await this.core.runAgent(
      { label: `chairman/${p.id}`, persona, route: this.core.specialists.routeFor(decider, this.core.route()), ...(this.core.specialists.tierNameFor(decider) ? { tier: this.core.specialists.tierNameFor(decider)! } : {}), allowTools: [], outputSchema: CHAIRMAN_SCHEMA, priority: this.core.priorityOf(run) },
      prompt, { run_id: run.id, stage_id: p.stage_id, actor: decider.actor }, { timeoutMs: this.core.config.agents.juryTimeoutMs },
    )
    const s = (r.structured ?? {}) as { outcome?: string; reason?: string }
    const outcome = s.outcome === 'blocked' || s.outcome === 'rejected' ? s.outcome : 'approved'
    const reason = `${s.reason?.trim() || 'decided by the company: the jury left this gate open and there is no human to ask'} (${decider.role.role}, after ${Math.round(this.cfg.gateGraceMs / 60_000)} min without a decision)`
    try {
      await this.decisions.decide(p.id, outcome, decider.actor, reason)
    } catch (error) {
      // The gate's own rules may refuse this decider (author ≠ reviewer, a gate type it may not decide). That is one
      // gate the company cannot close, not a reason to abandon the tick: it is recorded and the human sees it.
      const why = error instanceof Error ? error.message : String(error)
      this.markUndecidable(p, `${decider.actor}: ${why}`)
      return { project_id: run.project_id ?? '', run_id: run.id, proposal_id: p.id, action: 'gate-undecidable', detail: `${decider.actor} may not decide it: ${why.slice(0, 160)}` }
    }
    return { project_id: run.project_id ?? '', run_id: run.id, proposal_id: p.id, action: 'gate-decided', detail: `${outcome} by ${decider.actor}: ${reason.slice(0, 160)}` }
  }

  /** Written once on the proposal: the company tried, could not, and leaves the gate to a person. */
  private markUndecidable(p: Proposal, why: string): void {
    this.core.record('autonomy/gate-undecidable', 'policy:autonomy', { proposal_id: p.id, run_id: p.run_id, reason: why }, { kind: 'proposal', id: p.id })
    const fresh = this.store.proposals.get(p.id)
    if (fresh && fresh.status === 'pending') this.store.proposals.put({ ...fresh, payload: { ...fresh.payload, autonomy_undecidable: { at: Date.now(), why: why.slice(0, 300) } }, updated_at: Date.now() })
  }

  // -- stuck runs ----------------------------------------------------------------------------

  /** A run that fell over is put back to work, and one that ran out of budget gets one raise — both bounded. */
  private unstickRuns(project: Project, now: number): AutonomyAction[] {
    const out: AutonomyAction[] = []
    for (const run of this.store.runs.list({ project_id: project.id })) {
      // A run the company has already given up on is left alone: it carries its reason and a task for the human.
      if (run.run_context.autonomy_stopped) continue
      if (run.state === 'waiting_requirements') {
        const stopped = this.unstickRequirements(run)
        if (stopped) out.push(stopped)
        continue
      }
      if (run.state === 'failed' || run.state === 'interrupted') {
        // A person who stopped a run stopped it. The supervisor resumes what fell over or what a deploy parked,
        // never what somebody interrupted on purpose; that run waits in the Inbox for the same person.
        if (run.state === 'interrupted' && typeof run.run_context.interrupted_by === 'string' && !String(run.run_context.interrupted_by).startsWith('policy:') && run.run_context.interrupted_by !== 'system') continue
        // A turn cut off at the answer ceiling fails the same way however often it is resumed: the stage needs more
        // room, not another attempt. One doubling, bounded, then the ordinary resume path.
        const tries = Number(run.run_context.autonomy_resumes ?? 0)
        if (tries >= this.cfg.maxRunResumes) continue
        // A run the Endpoint failed is resumed once the Endpoint has had time to come back. Resumed on the next tick,
        // a dead vLLM engine used up three resumes in four minutes on 2026-09-28.
        if (run.state === 'failed' && endpointSide(run.last_error) && now - run.updated_at < this.cfg.endpointResumeBackoffMs * 2 ** tries) continue
        runctx.patch(this.store, run.id, { autonomy_resumes: tries + 1 })
        try {
          this.engine.resume(run.id, 'policy:autonomy')
          out.push({ project_id: project.id, run_id: run.id, action: 'run-resumed', detail: `resume ${tries + 1}/${this.cfg.maxRunResumes} after: ${(run.last_error ?? run.state).slice(0, 160)}` })
        } catch (error) { this.ctx.logger.warn('companai autonomy could not resume %s: %o', run.id, error) }
        continue
      }
      if (run.state === 'blocked_usage') {
        const raised = this.raiseUsageCap(run)
        if (raised) { out.push({ project_id: project.id, run_id: run.id, ...raised }) }
        else if (!run.run_context.autonomy_stopped) {
          runctx.patch(this.store, run.id, { autonomy_stopped: true })
          out.push({ project_id: project.id, run_id: run.id, action: 'stopped', detail: `the run has had its ${Number(run.run_context.autonomy_usage_raises ?? 0)} usage raises` })
        }
        continue
      }
      if (run.state === 'blocked_budget') {
        const raises = Number(run.run_context.autonomy_cap_raises ?? 0)
        const cap = this.core.runCap(run.id)
        const monthLeft = project.monthly_cap_usd === undefined ? Infinity : project.monthly_cap_usd - this.core.projectSpend(project.id, monthStart())
        if (raises >= this.cfg.maxCapRaises || monthLeft <= 0) {
          if (!run.run_context.autonomy_stopped) {
            runctx.patch(this.store, run.id, { autonomy_stopped: true })
            out.push({ project_id: project.id, run_id: run.id, action: 'stopped', detail: raises >= this.cfg.maxCapRaises ? `the run has had its ${raises} cap raises` : 'the project has spent its month' })
          }
          continue
        }
        const next = Math.min(cap + this.cfg.capStepUsd, cap + Math.max(0, monthLeft))
        runctx.patch(this.store, run.id, { autonomy_cap_raises: raises + 1 })
        this.engine.setBudgetCap(run.id, next, 'policy:autonomy')
        this.engine.resume(run.id, 'policy:autonomy')
        out.push({ project_id: project.id, run_id: run.id, action: 'cap-raised', detail: `$${cap.toFixed(2)} → $${next.toFixed(2)} (raise ${raises + 1}/${this.cfg.maxCapRaises})` })
      }
    }
    return out
  }

  /**
   * A stage that did its work and still cannot propose its gate is missing evidence. Which kind decides what to do:
   * evidence the company produces itself means the stage did not finish its job, so it reworks, bounded like any other
   * resume; evidence only a person can hand over (a legal clearance) is not something rework can fix, so the run waits
   * for the grace and is then interrupted with a reason rather than parked forever (ADR 0007).
   */
  private unstickRequirements(run: ProcessRun): AutonomyAction | undefined {
    const project = run.project_id ?? ''
    let open: { id: string; description: string; human_supplied: boolean }[]
    try {
      const proc = this.engine.process(run.process_id, run.process_version)
      const stage = proc.stages.find(st => st.id === run.current_stage_id)
      if (!stage) return undefined
      const evaluated = this.engine.evaluateRequirements(stage, run)
      const bySupply = new Map(stage.gate.requires.map(r => [r.id, r.human_supplied]))
      open = evaluated.filter(e => e.blocking && !e.satisfied).map(e => ({ id: e.id, description: e.description, human_supplied: bySupply.get(e.id) ?? false }))
    } catch { return undefined }
    if (!open.length) {
      try {
        this.engine.resume(run.id, 'policy:autonomy')
        return { project_id: project, run_id: run.id, action: 'run-resumed', detail: 'every requirement is satisfied; the gate can be proposed' }
      } catch (error) { this.ctx.logger.warn('companai autonomy could not resume %s: %o', run.id, error); return undefined }
    }
    if (open.every(r => r.human_supplied)) {
      if (Date.now() - run.updated_at < this.cfg.gateGraceMs) return undefined
      runctx.patch(this.store, run.id, { autonomy_stopped: true })
      const what = open.map(r => r.description).join('; ')
      this.engine.interrupt(run.id, `nobody supplied what only a person can: ${what}`, 'policy:autonomy')
      return { project_id: project, run_id: run.id, action: 'stopped', detail: `waited ${Math.round(this.cfg.gateGraceMs / 60_000)} min for a person to supply: ${what.slice(0, 160)}` }
    }
    // Counted per stage: a run that needed two reworks at stage 1 must not arrive at stage 5 with its allowance spent.
    const counted = run.run_context.autonomy_requirement_reworks as { stage_id: string; count: number } | undefined
    const tries = counted && counted.stage_id === run.current_stage_id ? counted.count : 0
    if (tries >= this.cfg.maxRunResumes) {
      runctx.patch(this.store, run.id, { autonomy_stopped: true })
      return { project_id: project, run_id: run.id, action: 'stopped', detail: `${run.current_stage_id} reworked ${tries} times and still misses: ${open.map(r => r.id).join(', ')}` }
    }
    runctx.patch(this.store, run.id, { autonomy_requirement_reworks: { stage_id: run.current_stage_id!, count: tries + 1 } })
    try {
      this.engine.resume(run.id, 'policy:autonomy')
      return { project_id: project, run_id: run.id, action: 'run-resumed', detail: `rework ${tries + 1}/${this.cfg.maxRunResumes}: the company has not produced ${open.map(r => r.id).join(', ')}` }
    } catch (error) { this.ctx.logger.warn('companai autonomy could not rework %s: %o', run.id, error); return undefined }
  }

  /**
   * The run stopped because it spent its tokens: its `Usage cap`, or the `Stage split` in force. Resuming changes
   * nothing until the bound that stopped it is raised, so the company doubles that one — bounded, counted, and only
   * the one that actually bit (ADR 0016).
   *
   * Unless the bound is gone. A run whose `Usage cap` was cleared to unlimited — what a person or a deploy does to a
   * run parked by a cap nobody wants any more (ADR 0025) — has nothing to double, and doubling zero is zero. It is
   * plainly resumed instead, and that costs no raise: the raises exist to bound repeated spending against a wall, and
   * there is no wall. A `Stage split` is never zero (`setStageUsageCap` clamps it), so only the run's own cap gets here.
   */
  private raiseUsageCap(run: ProcessRun): { action: 'usage-raised' | 'run-resumed'; detail: string } | undefined {
    const block = run.run_context.usage_block
    const raises = Number(run.run_context.autonomy_usage_raises ?? 0)
    // A split a person dropped in the meantime is not the bound any more: the run's own cap is, and raising that is
    // what gets the work moving again. Abandoning a run over a bound that no longer exists is the worse error.
    const split = block?.scope === 'stage' && block.stage_id !== undefined ? (run.run_context.stage_usage_caps ?? {})[block.stage_id] : undefined
    const stage = split !== undefined ? block!.stage_id : undefined
    const current = stage !== undefined ? split! : this.core.runUsageCap(run.id)
    // Read before the raise counter, not after: a run whose bound is gone is not asking for a raise, and a run that
    // spent its raises against the old bound would otherwise stay parked behind a wall nobody can point at.
    if (current <= 0) {
      // The resume comes first. `resume` drops `usage_block` itself when it succeeds, and when it throws — the engine
      // refusing the run's state — clearing the block here first would have deleted the only record of which bound
      // stopped the run: the console could no longer name it, and the next pass could not tell this run apart from
      // one that was never usage-blocked.
      try { this.engine.resume(run.id, 'policy:autonomy') } catch (error) { this.ctx.logger.warn('companai autonomy could not resume %s: %o', run.id, error); return undefined }
      return { action: 'run-resumed', detail: 'the usage cap that stopped it is gone: nothing to raise, resumed' }
    }
    if (raises >= this.cfg.maxUsageRaises) return undefined
    const next = Math.min(current * 2, this.cfg.usageCeilingTokens)
    if (next <= current) return undefined
    // Raise the bound, then resume, and only count the raise once the run is moving: a resume the engine refuses
    // would otherwise spend one of the run's raises against a bound nobody can name any more.
    if (stage !== undefined) this.engine.setStageUsageCap(run.id, stage, next, 'policy:autonomy')
    else this.engine.setUsageCap(run.id, next, 'policy:autonomy')
    try { this.engine.resume(run.id, 'policy:autonomy') } catch (error) { this.ctx.logger.warn('companai autonomy could not resume %s: %o', run.id, error); return undefined }
    runctx.patch(this.store, run.id, { autonomy_usage_raises: raises + 1 })
    return { action: 'usage-raised', detail: `${stage !== undefined ? `stage ${stage} split` : 'usage cap'}: ${current.toLocaleString()} → ${next.toLocaleString()} tokens (raise ${raises + 1}/${this.cfg.maxUsageRaises}), then resumed` }
  }

  // -- questions nobody is coming to answer ----------------------------------------------------

  /**
   * A question triage escalated to the human, answered by the company once the grace has passed. The answer is
   * binding the way the human's would be, and is recorded as the company's own — a run that worked around an open
   * question for an hour is a run built on an assumption nobody ever checked.
   */
  private async answerEscalatedQuestions(project: Project, now: number): Promise<AutonomyAction[]> {
    const out: AutonomyAction[] = []
    for (const run of this.store.runs.list({ project_id: project.id })) {
      if (['completed', 'aborted'].includes(run.state)) continue
      for (const q of runctx.questions(run)) {
        if (q.answer || q.dismissed_at || !q.escalated_at || now - q.escalated_at < this.cfg.questionGraceMs) continue
        const manager = this.core.specialists.resolveActor(this.core.config.roles.defaultAddressee, project.id)
        if (manager.actor === q.actor) continue
        const proc = this.store.processes.get(run.process_id, run.process_version)
        const artefacts = this.store.artefacts.list({ run_id: run.id }, { orderBy: 'created_at DESC', limit: 10 })
          .map(a => `- \`${a.id}\` **${a.title}** — ${a.content.slice(0, 200).replace(/\s+/g, ' ')}`).join('\n') || '- nothing published yet'
        const persona = this.core.specialists.prompt(manager, [
          { title: 'The project goal', text: project.goal ?? '' },
          { title: 'The run', text: `${proc?.display_name ?? run.process_id} — stage ${q.stage_id}, step ${q.step_id}. ${String(run.run_context.topic ?? '')}` },
          { title: 'What the run has produced', text: artefacts },
          ...(q.escalation_reason ? [{ title: 'Why it was escalated', text: q.escalation_reason }] : []),
        ], '- Answer it. There is nobody else to ask, and an unanswered question is worked around on an assumption.')
        const r = await this.core.runAgent(
          { label: `question/${run.id}/${q.id}`, persona, route: this.core.specialists.routeFor(manager, this.core.route()), ...(this.core.specialists.tierNameFor(manager) ? { tier: this.core.specialists.tierNameFor(manager)! } : {}), allowTools: [], outputSchema: ANSWER_SCHEMA, priority: this.core.priorityOf(run) },
          [`\`${q.actor}\` asked this while working on ${q.stage_id}/${q.step_id} and it was escalated to the human ${graceText(now - q.escalated_at)} ago:`, '', q.text, '', 'Answer it on the company\'s behalf. Finish with companai_submit.'].join('\n'),
          { run_id: run.id, stage_id: q.stage_id, actor: manager.actor }, { timeoutMs: this.core.config.agents.askTimeoutMs },
        )
        const s = (r.structured ?? {}) as { answer?: string; assumption?: string }
        if (r.error) { this.ctx.logger.warn('companai autonomy: answering %s failed: %s', q.id, r.error); continue }
        const answer = s.answer?.trim()
        if (!answer) continue
        this.engine.answerQuestion(run.id, q.id, `${answer}${s.assumption ? `\n\nAssumed: ${s.assumption}` : ''}\n\n(Answered by the company: no human answered within ${graceText(this.cfg.questionGraceMs)}.)`, manager.actor)
        out.push({ project_id: project.id, run_id: run.id, action: 'question-answered', detail: `${q.text.slice(0, 100)} → ${answer.slice(0, 100)}` })
      }
    }
    return out
  }

  // -- what comes next -----------------------------------------------------------------------

  /**
   * The project has hands free and a goal that is not reached. Management picks what to run next from what the
   * project has already produced — or says the goal is met, which is the only way this loop ends by itself.
   */
  private async nextStep(project: Project): Promise<AutonomyAction | undefined> {
    const startedToday = this.store.runs.list({ project_id: project.id }).filter(r => r.created_at > Date.now() - 86_400_000 && r.initiator === 'policy:autonomy').length
    if (startedToday >= this.cfg.maxRunsPerDay) return undefined
    const monthLeft = project.monthly_cap_usd === undefined ? Infinity : project.monthly_cap_usd - this.core.projectSpend(project.id, monthStart())
    if (monthLeft <= 0) return { project_id: project.id, action: 'stopped', detail: 'the project has spent its month; nothing new is started' }
    const manager = this.core.specialists.resolveActor(this.core.config.roles.defaultAddressee, project.id)
    // What the project itself has done: its own runs and their stage abstracts, not the reflections, triages and
    // reviews around them. Shown the last twelve runs of everything, the box's manager saw twelve pieces of
    // housekeeping, concluded "only housekeeping has run so far", and started the experiment series the project had
    // completed that afternoon.
    const clip = (t: string, n: number) => t.length > n ? `${t.slice(0, n).trimEnd()} …` : t
    const done = this.store.runs.list({ project_id: project.id }).filter(r => ['completed', 'failed', 'aborted'].includes(r.state) && !this.isHousekeeping(r)).sort((a, b) => a.updated_at - b.updated_at)
    const history = done.slice(-8).map(r => {
      const abstracts = (r.run_context.abstracts as Record<string, string> | undefined) ?? {}
      const brief = typeof r.run_context.topic === 'string' ? `\n  brief: ${clip(r.run_context.topic.replace(/\s+/g, ' '), 240)}` : ''
      const outcome = Object.entries(abstracts).map(([stage, a]) => `\n  ${stage}: ${clip(a.replace(/\s+/g, ' '), 400)}`).join('')
      return `- ${r.process_id} \`${r.id}\` (${r.state}${r.last_error ? `: ${clip(r.last_error, 160)}` : ''}, ${new Date(r.updated_at).toISOString().slice(0, 10)})${brief}${outcome}`
    }).join('\n') || '- nothing yet'
    const projectRuns = new Set(done.map(r => r.id))
    const artefacts = read.latestPerTitle(this.store.artefacts.list({ project_id: project.id }, { orderBy: 'created_at DESC', limit: 400 })
      .filter(a => a.run_id && projectRuns.has(a.run_id) && !a.tags.includes('superseded') && !a.tags.includes('salvage') && !a.meeting_id))
      .slice(0, 20).map(a => `- \`${a.id}\` **${clip(a.title, 140)}** [${a.artefact_type ?? a.kind}, ${a.stage_id}] — ${a.content.slice(0, 160).replace(/\s+/g, ' ')}`).join('\n') || '- nothing published yet'
    const processes = this.engine.listProcesses().filter(p => p.kind !== 'company')
      .map(p => `- ${p.id}: ${p.display_name} — ${p.mission ?? p.description ?? ''}`.slice(0, 300)).join('\n')
    const persona = this.core.specialists.prompt(manager, [
      { title: 'The project goal', text: project.goal! },
      { title: 'What the project has run so far', text: history },
      { title: 'What it has produced', text: artefacts },
      { title: 'Processes you can start', text: processes },
      ...(project.monthly_cap_usd !== undefined ? [{ title: 'Budget', text: `$${monthLeft.toFixed(2)} left of this month's $${project.monthly_cap_usd.toFixed(2)}.` }] : []),
    ], '- Decide from what is in front of you. There is no human to ask.')
    const prompt = [
      'The company has nothing running on this project and there is no human watching. Decide what it does next.',
      'Start the process that moves the goal furthest from where the project actually stands — not the one that would have been first. If what has been produced already meets the goal, say so instead of starting more work.',
      'The brief you give is what the first stage works from: name the concrete thing this run must deliver, and the artefacts it should build on by id.',
      'Finish with companai_submit.',
    ].join('\n\n')
    const { done: job } = this.core.startJob('autonomy-next-step', `What ${project.display_name} does next`, 'policy:autonomy', { project_id: project.id }, async () => {
      const r = await this.core.runAgent(
        { label: `autonomy/${project.id}`, persona, route: this.core.specialists.routeFor(manager, this.core.route()), ...(this.core.specialists.tierNameFor(manager) ? { tier: this.core.specialists.tierNameFor(manager)! } : {}), allowTools: [], outputSchema: NEXT_STEP_SCHEMA, priority: 'background' },
        prompt, { project_id: project.id, actor: manager.actor } as never, { timeoutMs: this.core.config.agents.stepTimeoutMs },
      )
      return (r.structured ?? {}) as Record<string, unknown>
    })
    let s: { action?: string; process_id?: string; brief?: string; budget_cap_usd?: number; reason?: string } = {}
    try { s = ((await job).result ?? {}) as typeof s } catch (error) {
      // The turn that picks the next step failed (a Down Endpoint, a timeout). The next tick asks again; nothing is started.
      this.ctx.logger.warn('companai autonomy: %s could not say what comes next on %s: %o', manager.actor, project.id, error)
      this.askAgainAt.set(project.id, Date.now() + this.cfg.nextStepBackoffMs)
      return undefined
    }
    if (s.action === 'goal_reached') {
      this.core.record('autonomy/goal-reached', manager.actor, { project_id: project.id, reason: s.reason ?? '' }, { kind: 'project', id: project.id })
      // Met is met for a while: the question is asked again after the hold, or when a run of the project finishes.
      this.askAgainAt.set(project.id, Date.now() + this.cfg.goalReachedHoldMs)
      return { project_id: project.id, action: 'goal-reached', detail: s.reason ?? 'management says the goal is met' }
    }
    if (s.action !== 'start' || !s.process_id) {
      // "Nothing sensible right now" is an answer: hold off rather than paying for the same turn every tick.
      this.askAgainAt.set(project.id, Date.now() + this.cfg.nextStepBackoffMs)
      return undefined
    }
    if (!this.store.processes.get(s.process_id)) {
      this.ctx.logger.warn('companai autonomy: %s picked the unknown process %s', manager.actor, s.process_id)
      this.askAgainAt.set(project.id, Date.now() + this.cfg.nextStepBackoffMs)
      return undefined
    }
    const cap = Math.min(s.budget_cap_usd ?? this.core.config.budget.defaultRunCapUsd, monthLeft === Infinity ? Number.MAX_SAFE_INTEGER : monthLeft)
    const run = this.engine.createRun({
      process_id: s.process_id, initiator: 'policy:autonomy', project_id: project.id, budget_cap_usd: cap,
      run_context: { topic: s.brief ?? project.goal!, goal: project.goal!, started_by_autonomy: true, rationale: s.reason ?? '' },
    })
    // A run the company starts on its own has a `Usage cap` from the start; the supervisor may double it twice.
    if (this.cfg.defaultRunUsageTokens > 0) this.engine.setUsageCap(run.id, this.cfg.defaultRunUsageTokens, 'policy:autonomy')
    this.askAgainAt.delete(project.id)
    return { project_id: project.id, run_id: run.id, action: 'run-started', detail: `${run.process_id} (cap $${cap.toFixed(2)}): ${s.reason ?? ''}`.slice(0, 200) }
  }
}

/** A failure that says the Endpoint was down or broken, not that the work was wrong. */
function endpointSide(error: string | undefined): boolean {
  return !!error && (classifyFailure(error) !== 'ignored' || transientError(error))
}

function monthStart(): number {
  const d = new Date()
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
}

/** A wait as a person says it: minutes under two hours, hours under two days, days after that. */
function graceText(ms: number): string {
  const min = Math.round(ms / 60_000)
  return min < 120 ? `${min} minutes` : min < 2 * 1440 ? `${Math.round(min / 60)} hours` : `${Math.round(min / 1440)} days`
}
