/**
 * DecisionChain — proposals, policy routing, juries of specialist agents, human/management decisions,
 * short interactive Q&A at the gate, and SLA escalation. Every outcome is a hash-chained DecisionRecord.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ObjectJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_POLICY, JURY_VOTE_JSON_SCHEMA, JuryVote, acceptedDeliverables, deltaDiff, evaluatePolicy, isAuthorizedDecider, newId, proposalPromptHash, synthesizeVotes, violatesAuthorReviewer,
  type DecisionOutcome, type DecisionRecord, type Process, type ProcessRun, type Proposal, type RiskLevel, type Stage, getStage } from '@companai/domain'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { ProcessError } from './engine.ts'
import { mapLimit } from './mutex.ts'
import { runWorker } from './worker.ts'

const ASK_MAX_CHARS = 400

/** A crashed jury (provider error, timeout) is re-fired by the SLA tick: 1, 2, 4 minutes later; then it waits for the human. */
export const MAX_JURY_RETRIES = 3
export const JURY_RETRY_BACKOFF_MS = 60_000

/**
 * How long a jury is presumed to be still voting, so a later tick does not fire a second one. It used to be the
 * jury's own timeout plus a minute; a jury has no timeout any more, so an hour stands in — long enough for a local
 * model to work through a gate, short enough that a jury lost to a crash is re-fired the same afternoon.
 */
export const JURY_INFLIGHT_MS = 3_600_000

/** The in-flight window for a jury: its wall clock plus a minute, or {@link JURY_INFLIGHT_MS} when it has none. */
export function juryInflightWindowMs(juryTimeoutMs: number): number {
  return juryTimeoutMs > 0 ? juryTimeoutMs + 60_000 : JURY_INFLIGHT_MS
}

export class DecisionChain {
  engine!: ProcessEngine

  constructor(private readonly ctx: Context, private readonly core: Companai) {}

  private get store() { return this.core.store }

  propose(input: { run: ProcessRun; proc: Process; stage: Stage; payload: Record<string, unknown>; confidence: number; risk: RiskLevel; proposer: string }): Proposal {
    const { run, proc, stage } = input
    const now = Date.now()
    const gate = stage.gate
    if (gate.reviewers.length === 1 && gate.reviewers[0] === input.proposer) this.ctx.logger.warn('companai: proposer %s is the sole reviewer of gate %s/%s (author≠reviewer risk)', input.proposer, proc.id, stage.id)
    let proposal: Proposal = {
      id: newId('prop'), run_id: run.id, process_id: proc.id, process_version: proc.version, stage_id: stage.id, gate_type: gate.type, status: 'pending', proposer: input.proposer,
      confidence: input.confidence, risk: input.risk, payload: input.payload, prompt_hash: proposalPromptHash(input.payload, input.confidence, input.risk),
      sla_seconds: gate.sla_seconds, escalation: gate.escalation, escalated_level: 0, deadline_at: now + gate.sla_seconds * 1000, created_at: now, updated_at: now,
    }
    // A gate whose effects cannot be undone is never approved by policy — not on confidence, not on the clock (ADR 0007).
    // A `jury_only` gate is never approved by policy either: the jury it names is the only thing that may open it.
    const route = gate.decided_by === 'human' ? { action: 'needs_review' as const, reason: 'the decision cannot be undone: only a person may take it' }
      : gate.decided_by === 'jury_only' ? { action: 'needs_review' as const, reason: 'this gate is the jury\'s alone: no policy, clock or authority may open it' }
      : evaluatePolicy(proposal, DEFAULT_POLICY)
    if (route.action === 'auto_approve') {
      proposal = this.store.proposals.put({ ...proposal, status: 'auto_approved' })
      this.core.record('decision/proposed', input.proposer, { proposal_id: proposal.id, run_id: run.id, stage_id: stage.id, gate: gate.type, auto: true, reason: route.reason }, { kind: 'proposal', id: proposal.id })
      this.settle(proposal, 'auto_approved', 'policy', route.reason)
      return this.store.proposals.require(proposal.id)
    }
    this.store.proposals.put(proposal)
    this.core.record('decision/proposed', input.proposer, { proposal_id: proposal.id, run_id: run.id, stage_id: stage.id, gate: gate.type, risk: proposal.risk, confidence: proposal.confidence, sla_seconds: proposal.sla_seconds, reviewers: gate.reviewers, jury: gate.jury, reason: route.reason }, { kind: 'proposal', id: proposal.id })
    return proposal
  }

  proposal(id: string): Proposal { return this.store.proposals.require(id) }

  /**
   * The Attempt a gate's jury is judging: the newest `StageRun` of the stage that produced the proposal.
   *
   * The highest `attempt` rather than "the one running", because a gate is deliberated after its stage has closed —
   * the votes land two to four seconds behind it — and a proposal may be discussed again long after the run moved
   * on. Undefined when the stage has no run at all: a proposal raised outside a stage has no Attempt to judge.
   */
  /**
   * Whether `decidedBy` may not judge this proposal as one of its authors. The measure is the proposer, as it always
   * was — but only where the proposer did work in the stage (or nobody has yet). The proposer is the run's initiator,
   * and an initiator who filed the run and wrote nothing is not an author: on the box the chairman filed a process
   * change out of a reflection, management wrote the new version, the chairman was the gate's only reviewer, voted
   * approve, and was refused as the author of work it never did. The gate then waited 13 hours for a person,
   * because autonomy's fallback excluded the proposer too. Stage authors sitting on a jury are the roster's business
   * (`jury/authors-excluded`), not this check's: company processes have management judge management's staffing.
   */
  isAuthor(p: Proposal, decidedBy: string): boolean {
    const authors = this.stageAuthors(p.run_id, p.stage_id)
    const proposerWorked = !authors.length || authors.some(a => violatesAuthorReviewer(a, p.proposer))
    return proposerWorked && violatesAuthorReviewer(p.proposer, decidedBy)
  }
  /** The authors of the work a gate is about, for the record: the stage's, or the proposer where nobody worked yet. */
  authorsOf(p: Proposal): string[] {
    const authors = this.stageAuthors(p.run_id, p.stage_id)
    return authors.length ? authors : [p.proposer]
  }
  /** Who did the work the gate is about: the actors of the judged attempt's steps. */
  private stageAuthors(runId: string, stageId: string): string[] {
    // Every attempt, not the last one: a restart's attempt can have no steps at all (the box's attempt 36), and
    // whoever wrote the deliverables in attempt 22 is still their author when attempt 36 is judged.
    const actors = this.store.stageRuns.list({ run_id: runId, stage_id: stageId }).flatMap(sr => this.store.stepRuns.list({ stage_run_id: sr.id }).map(s => s.actor))
    const publishers = this.store.artefacts.list({ run_id: runId, stage_id: stageId }).map(a => a.created_by).filter(by => by !== 'system' && by.includes(':'))
    return [...new Set([...actors, ...publishers])]
  }
  private stageRunJudged(runId: string, stageId: string): string | undefined {
    const runs = this.store.stageRuns.list({ run_id: runId, stage_id: stageId })
    return runs.length ? runs.reduce((a, b) => (b.attempt > a.attempt ? b : a)).id : undefined
  }
  /** Gate-type policy from config plus roles with final authority (front matter). */
  private authority() { return { types: this.core.gateTypes, final_authority: this.core.specialists.rolesWith('final_authority') } }
  pending(): Proposal[] { return this.store.proposals.list({ status: 'pending' }, { orderBy: 'created_at ASC' }) }

  /**
   * Let autonomy try again on gates it had given up on.
   *
   * `autonomy_undecidable` is written when the chairman fallback finds no decider, so that the box does not retry a
   * hopeless gate every tick. It is not a verdict on the gate: the rule that made it undecidable may have changed
   * (on the box, the "initiator is the author" rule was fixed and the gate stayed skipped), a person may have put the
   * run back to work, or a new jury round may be about to vote. Each of those is a reason to try once more, so each
   * clears the mark — on the pending proposals of a run, or on one proposal by name. Returns what it cleared.
   */
  reconsiderUndecidable(scope: { run_id: string } | { proposal_id: string }, reason: string): string[] {
    const candidates = 'proposal_id' in scope ? [this.store.proposals.get(scope.proposal_id)].filter((p): p is Proposal => !!p) : this.store.proposals.list({ run_id: scope.run_id, status: 'pending' })
    const cleared: string[] = []
    for (const p of candidates) {
      if (p.status !== 'pending' || p.payload.autonomy_undecidable === undefined) continue
      const { autonomy_undecidable: was, ...payload } = p.payload
      this.store.proposals.put({ ...p, payload, updated_at: Date.now() })
      this.core.record('autonomy/gate-reconsidered', 'system', { proposal_id: p.id, run_id: p.run_id, reason, was }, { kind: 'proposal', id: p.id })
      cleared.push(p.id)
    }
    return cleared
  }

  /** Human or management decision. Idempotent guard: only a pending proposal can be decided. */
  async decide(proposalId: string, outcome: 'approved' | 'blocked' | 'rejected' | 'amended', decidedBy: string, reason: string, amendedPayload?: Record<string, unknown>): Promise<DecisionRecord> {
    const p0 = this.proposal(proposalId)
    return this.engine.withRun(p0.run_id, async () => {
      const p = this.proposal(proposalId)
      if (p.status !== 'pending') throw new ProcessError(`Proposal ${proposalId} is already ${p.status}`, 'ALREADY_DECIDED')
      if (this.isAuthor(p, decidedBy)) throw new ProcessError(`Author≠Reviewer: ${decidedBy} cannot decide a proposal made by ${p.proposer}`, 'AUTHOR_IS_REVIEWER')
      const gate = p.payload.gate as Stage['gate']
      // Closing an unrecoverable gate on the safe side is not an act of authority: the policy may block a gate nobody
      // came to decide, and may never approve one. Everything else goes through the gate's own ladder (ADR 0007).
      const safeSideBlock = decidedBy === 'policy:autonomy' && outcome === 'blocked' && (gate.decided_by === 'human' || gate.decided_by === 'jury_only')
      if (!safeSideBlock && !isAuthorizedDecider(decidedBy, gate, this.authority())) throw new ProcessError(`${decidedBy} is not authorized to decide a ${gate.type} gate (reviewers: ${gate.reviewers.join(', ') || 'ladder only'})`, 'NOT_AUTHORIZED')
      let delta: DecisionRecord['delta'] = []
      if (outcome === 'amended') {
        if (!amendedPayload) throw new ProcessError('amended outcome requires amended_payload', 'BAD_REQUEST')
        delta = deltaDiff(p.payload, amendedPayload)
        this.store.proposals.put({ ...p, payload: { ...p.payload, ...amendedPayload, _original_hash: p.prompt_hash } })
      }
      return this.settle(this.proposal(proposalId), outcome, decidedBy, reason, delta)
    })
  }

  private settle(p: Proposal, outcome: DecisionOutcome, decidedBy: string, reason: string, delta: DecisionRecord['delta'] = []): DecisionRecord {
    const approved = outcome === 'approved' || outcome === 'amended' || outcome === 'auto_approved'
    const blocked = outcome === 'blocked'
    const status = outcome === 'aborted' ? 'rejected' : outcome
    // One transaction: a decided proposal, its record in the decision chain, and the audit event are one fact. A
    // crash between them used to leave a settled proposal with nothing in the chain to say who settled it.
    const rec = this.store.transaction(() => {
      this.store.proposals.put({ ...p, status: status as Proposal['status'], updated_at: Date.now() })
      // Which Attempt this verdict is about, named here rather than reconstructed later. At this moment it is not
      // in doubt: the run is waiting on this gate, so the stage's newest `StageRun` is the work being judged. A
      // reader coming back to it months later has only timestamps, and two gates on one stage in the same
      // millisecond would attach the label to the wrong Attempt with nothing downstream able to tell (ADR 0021).
      const judgedAttempt = this.stageRunJudged(p.run_id, p.stage_id)
      const record = this.store.decisions.append({
        proposal_id: p.id, run_id: p.run_id, process_id: p.process_id, stage_id: p.stage_id, outcome, decided_by: decidedBy, reason, delta,
        ...(judgedAttempt ? { stage_run_id: judgedAttempt } : {}),
        approved_payload_hash: approved ? proposalPromptHash(p.payload, p.confidence, p.risk) : undefined as never, jury: p.jury ?? undefined as never,
      })
      this.core.record(approved ? 'decision/approved' : blocked ? 'decision/blocked' : 'decision/rejected', decidedBy, { proposal_id: p.id, run_id: p.run_id, stage_id: p.stage_id, outcome, reason, decision_id: record.id, hash: record.hash, delta_ops: delta.length, jury: p.jury?.synthesis.recommendation ?? null }, { kind: 'proposal', id: p.id })
      return record
    })
    // The run moves outside that transaction: advancing a stage starts jobs and emits events, which no rollback undoes.
    try {
      this.engine.resolveGate(p.run_id, p.id, approved ? 'approved' : blocked ? 'blocked' : 'rejected', reason, outcome === 'amended', decidedBy, p.jury ? reworkFeedback(p.jury.votes) : [],
        // What every juror said they were done with. A block freezes those and sends back only the rest.
        p.jury ? acceptedDeliverables(p.jury.votes.map(v => ({ ...v, accept: this.engine.deliverableKeysFor(p.run_id, p.stage_id, v.accept) }))) : [])
    } catch (error) {
      // The proposal is decided but the run did not move: mark it so the inbox shows it instead of a silent stall.
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn('companai: resolveGate failed for %s: %o', p.id, error)
      try {
        const run = this.core.store.runs.get(p.run_id)
        if (run) this.core.store.runs.put({ ...run, state: 'failed', last_error: `gate ${p.id} decided (${outcome}) but the run could not move: ${message}`, waiting_proposal_id: undefined as never })
        this.core.record('process/gate-resolution-failed', decidedBy, { run_id: p.run_id, proposal_id: p.id, outcome, error: message }, { kind: 'run', id: p.run_id })
      } catch (inner) { this.ctx.logger.warn('companai: could not mark run failed after gate %s: %o', p.id, inner) }
    }
    // Reflection: everyone who worked towards this gate (and the decider) looks back; runs in the background.
    if (this.core.config.memory.reflect) { try { this.core.memory.reflectOnGate(p, rec) } catch (error) { this.ctx.logger.warn('companai: reflection start failed for %s: %o', p.id, error) } }
    // The dream cycle asks a different question of the same moment: not what the personas learned, but what the
    // budget bought. It starts only where the stage actually recorded a search (see `onStageClosed`).
    try { this.core.dream.onStageClosed(p, rec) } catch (error) { this.ctx.logger.warn('companai: dream cycle start failed for %s: %o', p.id, error) }
    return rec
  }

  /**
   * Jury-decided gate (`gate.decided_by: jury`): the reviewers vote; unanimous approve → approved in the name of an
   * authorized reviewer, any reject → rejected, otherwise the proposal stays pending for the human (inbox).
   */
  async juryDecide(proposalId: string): Promise<DecisionRecord | undefined> {
    const p = this.proposal(proposalId)
    if (p.status !== 'pending') return undefined
    const gate = p.payload.gate as Stage['gate']
    const reviewers = gate.reviewers.length ? gate.reviewers : gate.jury.length ? gate.jury : this.core.gateTypes[gate.type]?.jury ?? []
    if (!reviewers.length) { this.core.record('decision/jury-undecided', 'system', { proposal_id: p.id, reason: 'gate has no reviewers' }, { kind: 'proposal', id: p.id }); return undefined }
    const jury = await this.runJury(proposalId, reviewers, 'system')
    if (this.proposal(proposalId).status !== 'pending') return undefined
    { const fresh = this.proposal(proposalId); if (fresh.payload.jury_inflight !== undefined) this.store.proposals.put({ ...fresh, payload: { ...fresh.payload, jury_inflight: null }, updated_at: Date.now() }) }
    const votes = jury.votes
    // Jurors that crashed (provider error, timeout) did not vote: the jury is run again with backoff instead of waiting for the human.
    const crashed = votes.filter(v => v.vote === 'abstain' && v.rationale.startsWith('agent failed:'))
    if (crashed.length && !votes.some(v => v.vote === 'approve' || v.vote === 'reject' || v.vote === 'block')) return this.scheduleJuryRetry(proposalId, crashed.map(v => `${v.role}: ${v.rationale.slice(0, 160)}`))
    const decider = votes.map(v => v.instance_id ?? v.role).find(id => !this.isAuthor(p, id) && isAuthorizedDecider(id, gate, this.authority()))
    const summary = votes.map(v => `${v.role}: ${v.vote} — ${v.rationale.slice(0, 160)}`).join(' | ')
    if (!decider) { this.core.record('decision/jury-undecided', 'system', { proposal_id: p.id, reason: 'no reviewer may decide (author = reviewer); waits for the human', votes: summary }, { kind: 'proposal', id: p.id }); return undefined }
    // The secretary judges form; substance (and the abort decision) belongs to the other jurors.
    const formRoles = new Set(this.core.specialists.rolesWith('form_review'))
    const tally = tallyJury(votes, formRoles)
    // A gate is decided by the majority of the jurors who judged its substance, not by whichever one of them found
    // something. Under "any block blocks", three readers of a dense document agreed on approve almost never: the
    // box's `design` stage was blocked 23 times in a row while every block began "the science passes". A form
    // reviewer's block is feedback the rework reads, never a verdict on its own; a dissent that lost the vote is
    // carried into the reason so the next stage, and the person reading the decision, know it was said.
    if (tally.verdict === 'approved') return this.decide(proposalId, 'approved', decider, `${tally.unanimous ? 'jury unanimous' : `jury approved ${tally.approve}:${tally.block + tally.reject}`}: ${summary}`)
    if (tally.verdict === 'rejected') return this.decide(proposalId, 'rejected', decider, `jury rejected — the process cannot continue: ${summary}`)
    if (tally.verdict === 'blocked') return this.decide(proposalId, 'blocked', decider, `jury blocked — rework required (${tally.block + tally.reject}:${tally.approve}): ${summary}`)
    this.core.record('decision/jury-undecided', 'system', { proposal_id: p.id, reason: 'jury not unanimous; waits for the human', votes: summary }, { kind: 'proposal', id: p.id })
    return undefined
  }

  /** A jury whose jurors crashed is re-fired by the SLA tick after a backoff; after MAX_JURY_RETRIES it is left to the human. */
  private scheduleJuryRetry(proposalId: string, failures: string[]): undefined {
    const p = this.proposal(proposalId)
    const n = Number(p.payload.jury_failures ?? 0) + 1
    if (n > MAX_JURY_RETRIES) {
      this.store.proposals.put({ ...p, payload: { ...p.payload, jury_failures: n, jury_retry_at: null }, updated_at: Date.now() })
      this.core.record('decision/jury-given-up', 'system', { proposal_id: p.id, run_id: p.run_id, failures: n, reason: 'jurors kept crashing; waits for the human', last: failures }, { kind: 'proposal', id: p.id })
      return undefined
    }
    const retryAt = Date.now() + JURY_RETRY_BACKOFF_MS * 2 ** (n - 1)
    this.store.proposals.put({ ...p, payload: { ...p.payload, jury_failures: n, jury_retry_at: retryAt }, updated_at: Date.now() })
    this.core.record('decision/jury-failed', 'system', { proposal_id: p.id, run_id: p.run_id, failures: n, retry_at: retryAt, reason: 'jurors crashed (provider error or timeout); the jury is re-fired', votes: failures }, { kind: 'proposal', id: p.id })
    return undefined
  }

  /** Pending proposals whose jury crashed and whose backoff has passed (also ones stored before retries existed). */
  private juryRetryDue(p: Proposal, now: number): boolean {
    if (p.status !== 'pending' || !p.jury) return false
    const gate = p.payload.gate as { decided_by?: string } | undefined
    if (gate?.decided_by !== 'jury') return false
    const inflight = p.payload.jury_inflight
    if (typeof inflight === 'number' && now - inflight < juryInflightWindowMs(this.core.config.agents.juryTimeoutMs)) return false
    const failures = Number(p.payload.jury_failures ?? 0)
    if (failures > MAX_JURY_RETRIES) return false
    const crashed = p.jury.votes.some(v => v.vote === 'abstain' && v.rationale.startsWith('agent failed:'))
    const decidedByVotes = p.jury.votes.some(v => v.vote === 'approve' || v.vote === 'reject' || v.vote === 'block')
    if (!crashed || decidedByVotes) return false
    const retryAt = p.payload.jury_retry_at
    return typeof retryAt === 'number' ? retryAt <= now : true
  }

  private artefactReadTool(): ToolDefinition[] {
    const core = this.core
    return [defineTool({
      name: 'companai_read_artefact',
      description: 'Read an artefact by id in full.',
      parameters: { artefact_id: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { const a = core.store.artefacts.get(args.artefact_id); return a ? `# ${a.title} [${a.kind}] by ${a.created_by} · tags ${a.tags.join(', ') || '-'}\n\n${a.content}` : `artefact ${args.artefact_id} not found` },
    })]
  }

  // -- jury -----------------------------------------------------------------------------------
  /** Fan out to the gate's jury (or the given actors) in parallel; each vote is a real agent run with structured output. */
  async runJury(proposalId: string, actors?: string[], requestedBy = 'human'): Promise<NonNullable<Proposal['jury']>> {
    const p = this.proposal(proposalId)
    if (p.status !== 'pending') throw new ProcessError(`Proposal ${proposalId} is ${p.status}`, 'ALREADY_DECIDED')
    const run = this.engine.run(p.run_id)
    const gate = p.payload.gate as Stage['gate']
    const proc = this.store.processes.get(run.process_id, run.process_version)
    // Without explicit actors the jury is the gate's own: its reviewers, its jury list, or the gate type's jury. The config-wide
    // default jury is only for gates that name nobody.
    const base = actors?.length ? actors : gate.reviewers.length ? gate.reviewers : gate.jury.length ? gate.jury : (this.core.gateTypes[gate.type]?.jury?.length ? this.core.gateTypes[gate.type]!.jury : this.core.config.defaultJury)
    // Form reviewers (capability `form_review`, the secretary) check every project-process gate for template and guideline consistency.
    const formRoles = this.core.specialists.rolesWith('form_review')
    const withForm = this.core.config.secretaryReviews && proc?.kind === 'project' ? [...base, ...formRoles.filter(fr => !base.some(r => r === fr || r.startsWith(`${fr}:`)))] : base
    // Whoever wrote the stage's deliverables does not judge them. The check used to be against the run's initiator,
    // which is not who did the work: on the box the scientific persona wrote both `design` deliverables and then sat
    // on the jury that blocked them 23 times. A roster that would be empty without its authors keeps them, audited —
    // a gate with nobody left to judge it is a process definition problem, not a reason to stall the run.
    const authors = new Set(this.stageAuthors(p.run_id, p.stage_id))
    const isAuthor = (ref: string) => authors.has(this.core.specialists.resolveActor(ref, run.project_id).actor)
    const strangers = withForm.filter(ref => !isAuthor(ref))
    // A jury needs someone who judges substance. A stage reviewed only by its own owner (the common one-reviewer
    // gate) is judged by management in the owner's place; where management wrote it too, the authors stay.
    const substantiveLeft = strangers.some(ref => !formRoles.some(fr => ref === fr || ref.startsWith(`${fr}:`)))
    const stand = !substantiveLeft && !isAuthor('management') && !strangers.includes('management') ? [...strangers, 'management'] : undefined
    // Whether the gate named its jury or a person did, the authors step out: `juryDecide` hands the gate's own
    // reviewers in as `actors`, which is how the box's scientific persona kept judging its own design.
    const roster = substantiveLeft ? strangers : stand ?? withForm
    if (strangers.length !== withForm.length) this.core.record(roster === withForm ? 'jury/authors-kept' : stand ? 'jury/authors-replaced' : 'jury/authors-excluded', 'system', { proposal_id: p.id, excluded: withForm.filter(r => !strangers.includes(r)), roster }, { kind: 'proposal', id: p.id })
    // The Attempt these votes are about. A vote is not part of it — it decides it — so it travels as
    // `judges_stage_run_id` and never as `stage_run_id` (ADR 0021, and `Trace.judges_stage_run_id`). Without this a
    // jury vote was the one turn in the company that could not be joined to anything: 259 of the box's 302
    // unattached Traces were votes, which is to say the judging behaviour was the part we could not look at.
    const judged = this.stageRunJudged(p.run_id, p.stage_id)
    // A new round is a new chance: whatever made the chairman give up last time is not assumed to hold now.
    this.reconsiderUndecidable({ proposal_id: p.id }, 'a new jury round')
    this.core.record('jury/started', requestedBy, { proposal_id: p.id, actors: roster }, { kind: 'proposal', id: p.id })
    const votes = await mapLimit(roster, this.core.config.agents.maxParallel, async ref => {
      const actor = this.core.specialists.resolveActor(ref, run.project_id)
      const recall = actor.instance ? this.core.specialists.renderRecall(await this.core.specialists.recall(actor.instance.id, `${p.payload.stage_display} ${p.payload.management_card}`.slice(0, 2000), this.core.config.memory.maxPerScope, { process_id: run.process_id, stage_id: p.stage_id }), this.core.config.memory.promptChars) : ''
      const isForm = actor.role.capabilities.includes('form_review')
      const templateNote = isForm ? `\n\nYou are the consistency check: compare each artefact with the template it names (tag template:…; read templates with companai_read_template) and with the guidelines that apply. A stated, sensible deviation is fine — approve and note it. Block only for unjustified inconsistency that costs the reader, naming the section or rule. Never reject on form.` : ''
      const persona = this.core.specialists.prompt(actor, [
        { title: 'Your task', text: 'You sit on the jury of a stage gate. Read the management card and the artefact pack, then vote. Vote `needs_discussion` when evidence is missing and name exactly what artefact would fix it. Vote `reject` only for a fundamental flaw.' + templateNote },
        ...(recall ? [{ title: 'Your relevant memory', text: recall }] : []),
        ...(this.core.guidelines.onDemandNote() ? [{ title: 'Guidelines available on demand', text: this.core.guidelines.onDemandNote() }] : []),
      ], undefined, { process_id: p.process_id, stage_id: p.stage_id, explicit: ['gate-verdicts', ...(isForm ? ['template-deviation'] : [])] })
      const prompt = juryPrompt(p)
      const started = Date.now()
      const ask = () => this.core.runAgent({ label: `jury/${p.id}/${actor.actor}`, persona, route: this.core.specialists.routeFor(actor, this.core.route()), ...(this.core.specialists.tierNameFor(actor) ? { tier: this.core.specialists.tierNameFor(actor)! } : {}), allowTools: ['read', 'glob', 'grep', 'read_image'], ...(run.project_id ? { cwd: this.core.workspace.rootFor(run.project_id) } : {}), scopedTools: [this.core.guidelines.readTool(), ...this.core.templates.readTools(run.project_id), ...this.artefactReadTool(), ...this.core.documents.tools()], outputSchema: JURY_VOTE_JSON_SCHEMA as unknown as ObjectJsonSchema, priority: this.core.priorityOf(run) }, prompt, { run_id: p.run_id, proposal_id: p.id, stage_id: p.stage_id, actor: actor.actor, ...(judged ? { judges_stage_run_id: judged } : {}) }, { timeoutMs: this.core.config.agents.juryTimeoutMs })
      let result = await ask()
      // A juror that answered but not with a vote (an empty answer, prose instead of the schema) is asked once
      // more before its silence is recorded: on the box one such answer left a two-juror gate to the other juror.
      if (!result.error && !(result.structured as { vote?: string } | undefined)?.vote) {
        this.core.record('jury/vote-retried', actor.actor, { proposal_id: p.id, raw: result.text.slice(0, 200) }, { kind: 'proposal', id: p.id }, result.sessionId)
        result = await ask()
      }
      const cost = this.store.ledger.sum({ agent_session_id: result.sessionId }).cost_usd
      const raw = (result.structured as { vote?: string } | undefined) ?? {}
      if (isForm && raw.vote === 'reject') raw.vote = 'block'
      const parsed = JuryVote.safeParse({ ...(raw as object), role: actor.role.role, instance_id: actor.actor, agent_session_id: result.sessionId, cost_usd: cost })
      const vote = parsed.success ? parsed.data : { vote: 'abstain' as const, rationale: result.error ? `agent failed: ${result.error}` : `no structured vote (raw: ${result.text.slice(0, 300)})`, role: actor.role.role, instance_id: actor.actor, missing: [], evidence: [], accept: [], agent_session_id: result.sessionId, cost_usd: cost }
      this.core.record('jury/vote', actor.actor, { proposal_id: p.id, vote: vote.vote, rationale: vote.rationale, missing: vote.missing, cost_usd: cost, ms: Date.now() - started }, { kind: 'proposal', id: p.id }, result.sessionId)
      return vote
    })
    const synthesis = synthesizeVotes(votes, '', { form_roles: this.core.specialists.rolesWith('form_review') })
    const jury = { votes, synthesis, ran_at: Date.now() }
    this.store.proposals.put({ ...this.proposal(proposalId), jury, updated_at: Date.now() })
    this.core.record('jury/completed', 'system', { proposal_id: p.id, recommendation: synthesis.recommendation, tallies: synthesis.tallies, budget_veto: synthesis.budget_veto }, { kind: 'proposal', id: p.id })
    return jury
  }

  /**
   * One-point interactive question to a specialist during gate deliberation (short answer, ≤ ASK_MAX_CHARS).
   * With `spawnWorker`, a background agent additionally compiles a deeper artefact while the short answer returns.
   */
  async ask(proposalId: string, question: string, toActor: string, opts: { from?: string; spawnWorker?: 'visual' | 'deep_think Your `finding` is one clause the human reads as the headline (what exactly is wrong or right); `evidence` names the artefacts, hashes, paths and numbers behind it; `fix` is the single instruction that would flip your vote. You can verify claims against the project folder with read, glob and grep (your working directory is the project root; paths like Library/INDEX.md resolve there); you cannot write. If a tool is refused, do not retry it — vote on what you could verify and name what you could not.' } = {}): Promise<{ answer: string; session_id: string; job_id?: string }> {
    const p = this.proposal(proposalId)
    const run = this.engine.run(p.run_id)
    const actor = this.core.specialists.resolveActor(toActor, run.project_id)
    const persona = this.core.specialists.prompt(actor, [{ title: 'Gate under discussion', text: `${p.payload.management_card}\n\n${String(p.payload.artefact_pack).slice(0, 6000)}` }],
      `- Answer in at most 2 sentences (≤ ${ASK_MAX_CHARS} characters): ONE point, precise, citing the artefact it rests on. If other facets matter, name them in three words each so the asker can follow up.`)
    const judged = this.stageRunJudged(p.run_id, p.stage_id)
    const result = await this.core.runAgent({ label: `ask/${p.id}/${actor.actor}`, persona, route: this.core.specialists.routeFor(actor, this.core.route('utility')), ...(this.core.specialists.tierNameFor(actor) ? { tier: this.core.specialists.tierNameFor(actor)! } : {}), allowTools: [], priority: this.core.priorityOf(run) }, question, { run_id: p.run_id, proposal_id: p.id, stage_id: p.stage_id, actor: actor.actor, ...(judged ? { judges_stage_run_id: judged } : {}) }, { timeoutMs: this.core.config.agents.askTimeoutMs })
    const answer = (result.text || (result.error ? `(no answer: ${result.error})` : '(no answer)')).slice(0, ASK_MAX_CHARS)
    let jobId: string | undefined
    if (opts.spawnWorker) {
      const kind = opts.spawnWorker
      const { job } = this.core.startJob(`gate-worker:${kind}`, `${kind} for "${question.slice(0, 60)}"`, opts.from ?? 'human', { proposal_id: p.id, run_id: p.run_id, actor: actor.actor }, async job => {
        const workerPersona = this.core.specialists.prompt(actor, [{ title: 'Gate under discussion', text: `${p.payload.management_card}\n\n${String(p.payload.artefact_pack).slice(0, 12000)}` }])
        const task = kind === 'visual'
          ? `Build a visual artefact answering: "${question}". Publish ONE artefact of kind mermaid or table (markdown table) with a one-paragraph caption. Then submit.`
          : `Deep-think: compile the evidence bearing on "${question}" into a structured markdown memo (findings, gaps, recommendation, sources by artefact hash). Use companai_search_knowledge. Publish it as a markdown artefact, then submit.`
        // The gate's own stage: a proposal may be discussed after its run moved on or completed (no current stage).
        const proc = this.engine.process(run.process_id, run.process_version)
        const stage = getStage(proc, p.stage_id) ?? this.engine.currentStage(run)
        if (!stage) throw new Error(`stage ${p.stage_id} of proposal ${p.id} not found in ${run.process_id}@${run.process_version}`)
        const published: string[] = []
        const tools = this.engine.actorTools({ kind: 'worker', id: `gate-${kind}`, task, run, proc, stage, actor: actor.actor, published })
        return await runWorker(this.core, {
          label: `worker/${kind}/${p.id}`, actor, persona: workerPersona, task, tools, published, jobId: job.id,
          attribution: { run_id: p.run_id, proposal_id: p.id, stage_id: p.stage_id, actor: actor.actor },
          traceRef: { kind: 'run', id: p.run_id },
          priority: this.core.priorityOf(run),
          partialSummary: text => text.slice(0, 500),
        })
      })
      jobId = job.id
    }
    this.core.record('jury/ask', opts.from ?? 'human', { proposal_id: p.id, to: actor.actor, question, answer, job_id: jobId ?? null }, { kind: 'proposal', id: p.id }, result.sessionId)
    return { answer, session_id: result.sessionId, ...(jobId ? { job_id: jobId } : {}) }
  }

  // -- SLA -------------------------------------------------------------------------------------
  /** Apply escalation policy to every expired pending proposal. */
  async tick(now = Date.now()): Promise<{ proposal_id: string; action: string }[]> {
    const actions: { proposal_id: string; action: string }[] = []
    for (const p of this.pending()) {
      if (this.juryRetryDue(p, now)) {
        const n = Number(p.payload.jury_failures ?? 0)
        // `jury_inflight` keeps the next ticks from firing a second jury while this one is still voting (a jury may take up to juryTimeoutMs).
        this.store.proposals.put({ ...p, payload: { ...p.payload, jury_failures: Math.max(n, 1), jury_retry_at: now + JURY_RETRY_BACKOFF_MS * 2 ** Math.max(n, 1), jury_inflight: now }, updated_at: now })
        this.core.record('decision/jury-refired', 'policy:sla', { proposal_id: p.id, run_id: p.run_id, attempt: Math.max(n, 1) + 1, reason: 'jurors crashed last time' }, { kind: 'proposal', id: p.id })
        actions.push({ proposal_id: p.id, action: `jury-refired:${Math.max(n, 1) + 1}` })
        this.juryDecide(p.id).catch(error => this.ctx.logger.warn('companai jury retry failed for %s: %o', p.id, error))
        continue
      }
      if (p.deadline_at > now) continue
      await this.engine.withRun(p.run_id, async () => {
        const fresh = this.proposal(p.id)
        if (fresh.status !== 'pending' || fresh.deadline_at > now) return
        // The clock may approve only a plain `jury` gate. On `human` the decision cannot be undone; on `jury_only` the
        // jury is the only thing that may open it. Either way the clock may close the gate and never open it.
        const clockMayApprove = (fresh.payload.gate as Stage['gate'] | undefined)?.decided_by === 'jury'
        if (fresh.escalation === 'auto_approve' && !clockMayApprove) {
          // `escalation: auto_approve` on such a gate is a contradiction in the definition, and the safe reading wins.
          this.settle(fresh, 'blocked', 'policy:sla', `SLA ${fresh.sla_seconds}s expired and this gate may not be opened by the clock: blocked rather than approved`)
          actions.push({ proposal_id: p.id, action: 'blocked' })
        }
        else if (fresh.escalation === 'auto_approve') { this.settle(fresh, 'auto_approved', 'policy:sla', `SLA ${fresh.sla_seconds}s expired → auto approve`); actions.push({ proposal_id: p.id, action: 'auto_approved' }) }
        else if (fresh.escalation === 'auto_reject') { this.settle(fresh, 'auto_rejected', 'policy:sla', `SLA ${fresh.sla_seconds}s expired → auto reject`); actions.push({ proposal_id: p.id, action: 'auto_rejected' }) }
        else {
          const level = fresh.escalated_level + 1
          const sla = fresh.sla_seconds * 2
          this.store.proposals.put({ ...fresh, escalated_level: level, sla_seconds: sla, deadline_at: now + sla * 1000, updated_at: now })
          this.core.record('decision/escalated', 'policy:sla', { proposal_id: p.id, run_id: p.run_id, level, next_deadline_at: now + sla * 1000 }, { kind: 'proposal', id: p.id })
          actions.push({ proposal_id: p.id, action: `escalated:L${level}` })
        }
      })
    }
    return actions
  }

  withdraw(proposalId: string, actor: string, reason: string): Proposal {
    const p = this.proposal(proposalId)
    if (p.status !== 'pending') throw new ProcessError(`Proposal ${proposalId} is ${p.status}`, 'ALREADY_DECIDED')
    const updated = this.store.proposals.put({ ...p, status: 'withdrawn', updated_at: Date.now() })
    this.store.runs.update(p.run_id, r => ({ ...r, state: 'running', waiting_proposal_id: undefined as never }))
    this.core.record('decision/withdrawn', actor, { proposal_id: p.id, reason }, { kind: 'proposal', id: p.id })
    return updated
  }

  metrics(): Record<string, number> {
    const all = this.store.decisions.list({}, 100000)
    const count = (f: (d: DecisionRecord) => boolean) => all.filter(f).length
    return { total: all.length, approved: count(d => ['approved', 'amended', 'auto_approved'].includes(d.outcome)), rejected: count(d => ['rejected', 'auto_rejected', 'aborted'].includes(d.outcome)), amended: count(d => d.delta.length > 0), auto: count(d => d.outcome.startsWith('auto')), pending: this.pending().length }
  }
}

function juryPrompt(p: Proposal): string {
  const pay = p.payload
  return [
    `# Gate proposal ${p.id} — stage \`${pay.stage_id}\` of process \`${pay.process_id}\` (gate ${p.gate_type}, proposer ${p.proposer}, confidence ${p.confidence})`,
    '', String(pay.management_card), '', '## Artefact pack (the current version of each deliverable; earlier attempts are superseded and not shown)', String(pay.artefact_pack).slice(0, 14000), '',
    ...((pay.superseded_artefact_ids as string[])?.length ? [`Superseded by rework: ${(pay.superseded_artefact_ids as string[]).join(', ')}.`] : []),
    ...renderPreviousRound(pay.previous_round as PreviousRound | undefined),
    ...renderSourceQuestions(pay.source_questions as { text: string; answer?: string; needs_human?: string }[] | undefined),
    '## Step summaries (with the tools each step actually called — evidence of searches, reads, writes)', ...((pay.step_summaries as { step_id: string; actor: string; summary?: string; state: string; tools_used?: Record<string, number> }[]) ?? []).map(s => `- ${s.step_id} (${s.actor}, ${s.state}): ${s.summary ?? '—'}${s.tools_used && Object.keys(s.tools_used).length ? `\n  tools: ${Object.entries(s.tools_used).map(([k, n]) => `${k}×${n}`).join(', ')}` : ''}`),
    '', `## Budget: stage $${Number(pay.stage_cost_usd ?? 0).toFixed(4)}, run $${Number(pay.run_cost_usd ?? 0).toFixed(4)} of cap $${Number(pay.budget_cap_usd ?? 0).toFixed(2)}`,
    ...((pay.advisory_missing as string[])?.length ? ['', `Advisory requirements not met: ${(pay.advisory_missing as string[]).join(', ')}`] : []),
    '', 'Answer the key questions of the management card from your role\'s perspective, then call companai_submit with your vote.',
  ].join('\n')
}

/** What the last gate round said, as the payload carries it (see `ProcessEngine.proposeGate`). */
export type PreviousRound = {
  attempt: number; by: string; at: number
  votes: { role: string; vote: string; finding?: string; fix?: string; missing: string[] }[]
  deliverables: { key: string; title: string; changed: boolean }[]
}

function renderPreviousRound(prev: PreviousRound | undefined): string[] {
  if (!prev) return []
  return ['', `## The previous round (attempt ${prev.attempt}, blocked by ${prev.by})`,
    ...prev.votes.map(v => `- ${v.role} voted ${v.vote}${v.finding ? `: ${v.finding}` : ''}${v.fix ? `\n  fix asked for: ${v.fix}` : ''}${v.missing.length ? `\n  missing: ${v.missing.join('; ')}` : ''}`),
    'What the rework changed since then:', ...prev.deliverables.map(d => `- ${d.title} (\`${d.key}\`): ${d.changed ? 'CHANGED' : 'unchanged — the same bytes the gate already saw'}`),
    'Judge whether the fixes asked for last round were made. Do not block on a point nobody raised last round unless the change itself introduced it: a stage that is sent back for a new reason every round never converges, and a second block on a reason you could have raised the first time means you did not read carefully then.']
}

function renderSourceQuestions(qs: { text: string; answer?: string; needs_human?: string }[] | undefined): string[] {
  if (!qs?.length) return []
  return ['', '## The questions this stage was to settle, and what became of each',
    ...qs.map(q => `- ${q.text}\n  → ${q.answer ? `answered: ${q.answer.slice(0, 400)}` : q.needs_human ? `marked for the human: ${q.needs_human}` : 'neither answered nor marked'}`)]
}

/** The vote tally that decides a jury gate: substantive jurors only, decided by majority. */
export function tallyJury(votes: JuryVote[], formRoles: Set<string>): { verdict: 'approved' | 'blocked' | 'rejected' | 'undecided'; approve: number; block: number; reject: number; unanimous: boolean } {
  const substantive = votes.filter(v => !formRoles.has(v.role) && v.vote !== 'abstain')
  const approve = substantive.filter(v => v.vote === 'approve').length
  const block = substantive.filter(v => v.vote === 'block').length
  const reject = substantive.filter(v => v.vote === 'reject').length
  const discuss = substantive.filter(v => v.vote === 'needs_discussion').length
  const unanimous = votes.length > 0 && votes.every(v => v.vote === 'approve')
  const n = substantive.length
  if (!n) return { verdict: 'undecided', approve, block, reject, unanimous }
  if (reject > n / 2) return { verdict: 'rejected', approve, block, reject, unanimous }
  // A juror who asked for a person counts against approval: `needs_discussion` means the jury could not judge with
  // what it had, and a majority of the rest does not change that. It does not stop a block — a rework can bring
  // the evidence the discussion would have asked for.
  if (approve > n / 2) return { verdict: 'approved', approve, block, reject, unanimous }
  if (block + reject > 0 && block + reject >= approve) return { verdict: 'blocked', approve, block, reject, unanimous }
  void discuss
  return { verdict: 'undecided', approve, block, reject, unanimous }
}

/**
 * What the rework is told. Every vote, not only the blocking ones: an author who is not told what was found good
 * rewrites it, and a rewrite is a new thing to block on. The juror's `fix` is the instruction; the rationale is why.
 */
export function reworkFeedback(votes: JuryVote[]): string[] {
  return votes.filter(v => v.vote !== 'abstain').map(v => {
    const head = `${v.role} voted ${v.vote}${v.finding ? ` — ${v.finding}` : ''}`
    const parts = [v.rationale ? `  why: ${v.rationale}` : '', v.fix ? `  fix: ${v.fix}` : '', v.missing?.length ? `  missing: ${v.missing.join('; ')}` : '', v.evidence?.length ? `  evidence: ${v.evidence.join('; ')}` : '', v.accept?.length ? `  accepted as done: ${v.accept.join(', ')}` : ''].filter(Boolean)
    return [head, ...parts].join('\n')
  })
}

