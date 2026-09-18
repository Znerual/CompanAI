/**
 * MeetingEngine — agenda → per-participant Pre-reads + deck → live facilitated conversation → summary + guideline deltas.
 *
 * Preparation runs in rounds across the window before the meeting (`prep.ts`): a meeting next week keeps working through
 * the week instead of preparing once and idling.
 *
 * Live phase is conversational on purpose: the user speaks, the facilitator picks 1-2 participants, each answers in
 * ≤ N sentences (streamed), at most one cross-talk exchange, then the floor returns to the user with one question.
 * Long work never happens in the conversation: a participant spawns a worker that publishes an artefact later.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ObjectJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  TEMPLATE_SECTIONS, detectTemplate, extractMarkedDeltas, newId, preReadArtefactId, renderManagementCard, renderTranscript, serializeProcessYaml, shortName,
  type DeltaKind, type GuidelineDelta, type Meeting, type MeetingParticipant, type MeetingPrep, type MeetingPurpose, type MeetingTurn,
} from '@companai/domain'
import { meetingPriority, type Commitment } from '@companai/domain'
import type { Message, ProcessRun } from '@companai/domain'
import type { Job } from '@companai/store'
import type { PersonaAgent } from './agents.ts'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { ProcessError } from './engine.ts'
import * as floor from './floor.ts'
import { KeyedMutex, mapLimit } from './mutex.ts'
import { PREP_START_MARGIN_MS, ROUND_BUDGET_CEILING_MS, convergedActors, nextRefreshAt, planPrep, roundBudgetMs, stopReason, workersAllowed, type PrepConfig } from './prep.ts'
import { publishArtefactTool, readArtefactTool, runWorker } from './worker.ts'

/** After a timed-out reply: one short turn with tools closed so the persona answers from what it found. */
/**
 * The wrap-up turn's own budget. One turn on a local 27B measured 34–88 s (median ~55 s), so 60 s cut the wrap-up off
 * mid-sentence and a pre-read that had researched for four minutes came back as `(no pre-read: aborted … 60000ms)`.
 */
/**
 * Context budgets for a meeting, in characters. A participant used to get `deck.slice(0, 5000)` — which spent its
 * budget on a second copy of the agenda and the linked context and then cut off inside the first colleague's
 * pre-read, so six of seven Pre-reads (its own included) never reached anybody. Each part now has its own budget, the
 * artefact id travels with every shortened text, and participants hold `companai_read_artefact` to fetch the rest.
 */
const OWN_PRE_READ_CHARS = 4_000
const PEER_PRE_READ_CHARS = 1_200
const LINKED_CONTEXT_CHARS = 12_000
/** A joining or rejoining agent gets whole turns within this budget, oldest dropped first — never clipped turns. */
const TRANSCRIPT_CHARS = 12_000
/** Per-turn recall: what the question at hand brings up, on top of the memory already in the system prompt. */
const TURN_RECALL_CHARS = 1_200

/**
 * A pre-read may look things up: the company's own catalogue, index and artefacts, the file system read-only, and the
 * web. Without any tools the persona planned to explore the workspace, found it had nothing but `companai_submit`,
 * and submitted `{"pre_read_md":"placeholder"}` — six of seven Pre-reads in one live meeting.
 *
 * The web is the expensive one: `web_search` is an LLM-backed Sonar call at ~7 s each (measured), against ~0 s for
 * every local tool. That is what the research budget below bounds — a couple of searches fit, an investigation does
 * not, and the wrap-up turn turns whatever was found into a Pre-read either way.
 */
const PRE_READ_FILE_TOOLS = ['read', 'read_image', 'glob', 'grep', 'bash', 'web_search', 'web_fetch']
/**
 * What a participant owes the room right now. `preparing` writes a Pre-read artefact and never a chat message;
 * `thinking` and `writing` are a live turn, which always ends in one. The room shows the difference, so a long
 * silence says whether a message is coming.
 */
export type MeetingWorkState = 'preparing' | 'thinking' | 'writing'

/** A prep state without its armed time. */
function omitNextAt(prep: MeetingPrep): MeetingPrep {
  const { next_at: _dropped, ...rest } = prep
  return rest
}

/** The artefact repeats the author in its heading; the deck and the prompts name them anyway. `Briefing` is the old title. */
function stripPreReadHeading(content: string): string {
  return content.replace(/^#\s+(?:Pre-read|Briefing) —[^\n]*\n+/, '').trim()
}

/** How many messages a preparing persona is shown, and how deep the scan for them goes. */
const PREP_INBOX_MESSAGES = 10
const PREP_MESSAGE_SCAN = 100

/** Meeting-time web access: one lookup in the room, not an investigation — that is still a worker's job. */
const MEETING_WEB_TOOLS = ['web_search', 'web_fetch']

/**
 * How far an exchange between two participants may run inside one round, and how often one of them may take the
 * floor in it. One hop was a ping, never a dialog: the addressed colleague answered and the round ended, so a
 * correction could not be answered. Two turns each and three hops end it before it becomes a ping-pong.
 */
/** Rounds of silence after which a participant is given the floor (and may decline it with PASS). */

const PRE_READ_SCHEMA: ObjectJsonSchema = {
  type: 'object', additionalProperties: false, required: [],
  properties: {
    pre_read_md: { type: 'string', description: 'Your whole Pre-read for the meeting, ≤ 250 words markdown: position, evidence (artefact hashes), risks, ask. It replaces the previous text.' },
    questions: { type: 'array', items: { type: 'string' }, description: 'Up to 3 questions you want answered in the meeting.' },
    no_change: { type: 'boolean', description: 'True when this round added nothing to the Pre-read you already wrote. You are then left out of the following rounds until a colleague writes to you.' },
  },
} as unknown as ObjectJsonSchema

const FacilitatorPick = z.object({ speakers: z.array(z.string()).max(4), rationale: z.string().optional() })
const Summary = z.object({
  summary_md: z.string(),
  decisions: z.array(z.string()).default([]),
  actions: z.array(z.object({ text: z.string(), owner: z.string().optional() })).default([]),
  /** Standing rules the team agreed. `guideline_id` names the existing guideline to amend; null = a new guideline. */
  guidelines: z.array(z.union([z.string(), z.object({ text: z.string(), guideline_id: z.string().nullable().optional(), roles: z.array(z.string()).optional() })])).default([]),
  adaptations: z.array(z.union([z.string(), z.object({ text: z.string(), guideline_id: z.string().nullable().optional(), roles: z.array(z.string()).optional() })])).default([]),
  ideas: z.array(z.string()).default([]),
  /** What the project this meeting belongs to is for, in the room's own words. Sets the project's goal when it has none. */
  project_goal: z.string().default(''),
})

export class MeetingEngine {
  private readonly locks = new KeyedMutex()
  private readonly live = new Map<string, Map<string, PersonaAgent>>()
  /**
   * Who owes this meeting an answer right now, and since when. A turn on a local model is minutes of silence, so the
   * room says "thinking, 40 s" instead of looking stale — and says it after a console reload too, which an ephemeral
   * event alone could not.
   */
  private readonly working = new Map<string, { meeting_id: string; actor: string; state: MeetingWorkState; since: number }>()

  private readonly roundRobin = new Map<string, number>()
  /**
   * Colleagues a round named but never heard from: the exchange ran out of hops, or they had already taken their two
   * turns in it. They speak first in the next round, so being addressed always leads to an answer instead of to a
   * question that scrolled away.
   */
  private readonly owed = new Map<string, string[]>()
  /** Colleagues already reported as addressed-but-absent, per meeting: the room is told once, not every round. */
  private readonly notedAbsent = new Map<string, Set<string>>()

  constructor(private readonly ctx: Context, private readonly core: Companai, private readonly engine: ProcessEngine) {
    ctx.effect(() => async () => {
      for (const id of [...this.prepTimers.keys()]) this.disarmPrep(id)
      for (const id of [...this.live.keys()]) await this.disposeAgents(id)
    }, 'companai: meetings teardown')
  }

  private get store() { return this.core.store }
  meeting(id: string): Meeting { return this.store.meetings.require(id) }
  /** A meeting's project, its own or the one its linked run belongs to — what a job of this meeting is booked to. */
  private projectOf(m: Meeting): string | undefined { return projectOfMeeting(this.core, m) }
  list(filter: { status?: string } = {}): Meeting[] { return this.store.meetings.list(filter, { orderBy: 'created_at DESC' }) }
  turns(meetingId: string, sinceSeq = 0): MeetingTurn[] { return this.store.turns.list({ meeting_id: meetingId }, { orderBy: 'seq ASC' }).filter(t => t.seq > sinceSeq) }
  /** The shared conversation: everything except direct messages. */
  private publicTurns(meetingId: string): MeetingTurn[] { return this.turns(meetingId).filter(t => !t.private) }
  deltas(meetingId: string): GuidelineDelta[] { return this.store.deltas.list({ meeting_id: meetingId }) }
  private save(m: Meeting): Meeting { return this.store.meetings.put({ ...m, updated_at: Date.now() }) }

  schedule(input: { title?: string; agenda_md: string; participants: string[]; contributors?: string[]; created_by?: string; linked_run_id?: string; linked_proposal_id?: string; linked_process_id?: string; linked_guideline_id?: string; linked_template_id?: string; project_id?: string; purpose?: MeetingPurpose; scheduled_at?: number; settings?: Partial<Meeting['settings']>; prepare?: boolean }): { meeting: Meeting; job?: Job } {
    if (!input.participants.length) throw new ProcessError('a meeting needs at least one participant', 'BAD_REQUEST')
    const run = input.linked_run_id ? this.engine.run(input.linked_run_id) : undefined
    const projectId = input.project_id ?? run?.project_id
    const participants: MeetingParticipant[] = input.participants.flatMap(p => p.split(',')).map(s => s.trim()).filter(Boolean).map(ref => {
      const a = this.core.specialists.resolveActor(ref, projectId)
      return { actor: a.actor, display_name: a.instance?.display_name ?? a.role.display_name, role: a.role.role }
    })
    // Contributors write no Pre-read and never take the floor: they answer the messages participants send them while
    // preparing. One mechanism, one difference — attendance.
    const contributors: MeetingParticipant[] = (input.contributors ?? []).flatMap(p => p.split(',')).map(s => s.trim()).filter(Boolean).map(ref => {
      const a = this.core.specialists.resolveActor(ref, projectId)
      return { actor: a.actor, display_name: a.instance?.display_name ?? a.role.display_name, role: a.role.role }
    }).filter(c => !participants.some(p => p.actor === c.actor))
    const now = Date.now()
    const cfg = this.core.config.meeting
    const meeting: Meeting = {
      id: newId('mtg'), title: input.title ?? input.agenda_md.split('\n')[0]!.replace(/^#+\s*/, '').slice(0, 80), agenda_md: input.agenda_md, purpose: input.purpose ?? (input.linked_proposal_id ? 'gate' : run ? 'status' : 'general'), template: detectTemplate(input.agenda_md), status: 'scheduled',
      participants, former_participants: [], contributors, commitments: [], created_by: input.created_by ?? 'human', settings: { max_speakers_per_turn: cfg.maxSpeakersPerTurn, reply_sentences: cfg.replySentences, allow_crosstalk: cfg.allowCrosstalk, ...input.settings },
      cost_usd: 0, created_at: now, updated_at: now,
      ...(input.scheduled_at ? { scheduled_at: input.scheduled_at } : {}), ...(run ? { linked_run_id: run.id, linked_process_id: run.process_id, ...(run.current_stage_id ? { linked_stage_id: run.current_stage_id } : {}) } : {}),
      ...(input.linked_proposal_id ? { linked_proposal_id: input.linked_proposal_id } : {}), ...(projectId ? { project_id: projectId } : {}),
      ...(!run && input.linked_process_id ? { linked_process_id: input.linked_process_id } : {}),
      ...(input.linked_guideline_id ? { linked_guideline_id: input.linked_guideline_id } : {}), ...(input.linked_template_id ? { linked_template_id: input.linked_template_id } : {}),
    }
    this.store.meetings.put(meeting)
    this.core.record('meeting/scheduled', meeting.created_by, { meeting_id: meeting.id, title: meeting.title, purpose: meeting.purpose, template: meeting.template, participants: participants.map(p => p.actor), contributors: contributors.map(p => p.actor), linked_run_id: meeting.linked_run_id ?? null }, { kind: 'meeting', id: meeting.id })
    const job = input.prepare === false ? undefined : this.prepare(meeting.id, meeting.created_by).job
    return { meeting, ...(job ? { job } : {}) }
  }

  /** Start talking immediately; participants prepare their Pre-reads in the background and post them as they land. */
  async meetNow(input: Parameters<MeetingEngine['schedule']>[0]): Promise<{ meeting: Meeting; job: Job }> {
    const { meeting } = this.schedule({ ...input, prepare: false })
    const live = await this.start(meeting.id, input.created_by ?? 'human')
    const { job } = this.prepare(live.id, input.created_by ?? 'human')
    return { meeting: this.meeting(live.id), job }
  }

  /** The preparation knobs, in the shape `prep.ts` reads them. */
  private get prepCfg(): PrepConfig { return this.core.config.meeting }

  /** Timers of armed prep rounds, so an early start or a teardown can disarm them. */
  private readonly prepTimers = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * Plan the preparation window and run its first round. Every further round is armed as it comes due, so a meeting
   * scheduled for next week keeps working through the week instead of preparing once and idling.
   */
  prepare(meetingId: string, requestedBy = 'human'): { job: Job; done: Promise<Job> } {
    const m = this.meeting(meetingId)
    if (!['scheduled', 'preparing', 'ready', 'live'].includes(m.status)) throw new ProcessError(`meeting ${meetingId} is ${m.status}`, 'BAD_STATE')
    // Preparing again must never reset a window that is already running: the round counter and both ceilings are the
    // checkpoint a restart (and the human's "prepare" button) resumes from.
    const plan = planPrep({ now: Date.now(), scheduledAt: m.scheduled_at, cfg: this.prepCfg, ...(m.settings.prep_rounds ? { override: m.settings.prep_rounds } : {}) })
    const prep: MeetingPrep = m.prep && m.prep.round > 0 && !m.prep.stopped ? m.prep : { round: 0, rounds: plan.rounds, spend_usd: 0, turns: 0, no_change: {}, converged: [], refreshes: 0, next_at: Date.now() }
    this.save({ ...m, ...(m.status === 'live' ? {} : { status: 'preparing' }), prep })
    this.core.record('meeting/prep-planned', requestedBy, { meeting_id: m.id, rounds: plan.rounds, spacing_ms: Math.round(plan.spacingMs), ends_at: plan.endsAt, scheduled_at: m.scheduled_at ?? null }, { kind: 'meeting', id: m.id })
    return this.runRound(meetingId, requestedBy)
  }

  /** Arm the next round (or the next refresh). Replaces whatever was armed for this meeting. */
  private armPrep(meetingId: string, at: number): void {
    this.disarmPrep(meetingId)
    // `setTimeout` silently fires at once above 2^31 ms, so a round more than 24 days out is re-armed in hops.
    const wanted = Math.max(0, at - Date.now())
    const delay = Math.min(wanted, 2_147_483_000)
    const timer = setTimeout(() => {
      this.prepTimers.delete(meetingId)
      if (delay < wanted) { this.armPrep(meetingId, at); return }
      const m = this.store.meetings.get(meetingId)
      if (!m || !m.prep) return
      if (!['preparing', 'ready', 'scheduled'].includes(m.status)) return
      const refresh = m.status !== 'preparing'
      // `.done.catch` covers the promise, not a synchronous throw — and `startJob` throws outright while the
      // company is draining. Uncaught inside a timer that is the process, which would kill the very work the
      // drain is waiting for. The round is re-armed by the next boot, so dropping it here is safe.
      try { this.runRound(meetingId, 'system', { refresh }).done.catch(() => undefined) } catch { /* draining, or the round is gone */ }
    }, delay)
    timer.unref?.()
    this.prepTimers.set(meetingId, timer)
  }

  /** Stop the armed round: the meeting started early, was cancelled, or preparation is over. */
  disarmPrep(meetingId: string): void {
    const t = this.prepTimers.get(meetingId)
    if (t) { clearTimeout(t); this.prepTimers.delete(meetingId) }
  }

  /** After a restart: re-arm every meeting whose next round is still outstanding (a round due in the past fires at once). */
  resumePrep(): string[] {
    const armed: string[] = []
    for (const m of this.store.meetings.list({ status: ['preparing', 'ready'] })) {
      if (!m.prep?.next_at) continue
      this.armPrep(m.id, m.prep.next_at)
      armed.push(m.id)
    }
    return armed
  }

  /**
   * One prep round, run now: the armed timer calls this when a round comes due, and the console can force the next one.
   * Every participant that has not converged revises its Pre-read in a short turn, having read what
   * colleagues revised and what arrived in its messages. From `prepWorkersFromRound` on it may hand real work to a
   * worker; the last `prepNoWorkerLastRounds` rounds fold that work back into the Pre-read instead.
   */
  runRound(meetingId: string, requestedBy = 'system', opts: { refresh?: boolean } = {}): { job: Job; done: Promise<Job> } {
    const planned = this.meeting(meetingId).prep
    const roundNo = (planned?.round ?? 0) + 1
    // Its own lock, not the meeting's: a round may take an hour and must never keep the human from starting the
    // meeting, but two rounds (the armed timer and a forced one) must not run against the same counter.
    return this.core.startJob('meeting-prepare', `Prepare ${this.meeting(meetingId).title} (round ${opts.refresh ? 'refresh' : `${roundNo}/${planned?.rounds ?? 1}`})`, requestedBy, { meeting_id: meetingId, ...(this.projectOf(this.meeting(meetingId)) ? { project_id: this.projectOf(this.meeting(meetingId)) } : {}), round: roundNo, refresh: opts.refresh ?? false }, job => this.locks.run(`prep:${meetingId}`, async () => {
      const m = this.meeting(meetingId)
      const prep: MeetingPrep = m.prep ?? { round: 0, rounds: 1, spend_usd: 0, turns: 0, no_change: {}, converged: [], refreshes: 0 }
      const now = Date.now()
      const round = prep.round + 1
      const totalRounds = Math.max(prep.rounds, round)
      // Rounds still to run, spread over the window that is actually left: a long turn or a restart self-corrects here.
      const plan = planPrep({ now, scheduledAt: m.scheduled_at, cfg: this.prepCfg, override: Math.max(1, prep.rounds - prep.round) })
      const budgetMs = roundBudgetMs(plan, now)
      const nextAt = opts.refresh ? undefined : plan.at[1]
      const mayDelegate = !opts.refresh && workersAllowed(round, { ...plan, rounds: totalRounds }, this.prepCfg)
      const context = this.linkedContext(m)
      // A converged persona rests — unless a colleague wrote to it since its last round.
      // What counts as "new" for this round: everything since the previous round ended. `updated_at` will not do — every
      // unrelated write to the meeting (a cost update, an invite, a live turn) bumps it and would hide real messages.
      const roundsSince = prep.last_round_at ?? 0
      const speaking = m.participants.filter(p => !prep.converged.includes(p.actor) || this.wokenSince(m, p.actor, roundsSince))
      this.core.record('meeting/prep-round-started', requestedBy, { meeting_id: m.id, round, rounds: totalRounds, refresh: opts.refresh ?? false, budget_ms: budgetMs, speaking: speaking.map(p => p.actor), resting: m.participants.filter(p => !speaking.includes(p)).map(p => p.actor), may_delegate: mayDelegate }, { kind: 'meeting', id: m.id })
      let turnsTaken = 0
      const noChange: Record<string, number> = { ...prep.no_change }
      const preReads = await mapLimit(speaking, this.core.config.agents.maxParallel, async part => {
        const actor = this.core.specialists.resolveActor(part.actor, m.project_id)
        const recall = actor.instance ? this.core.specialists.renderRecall(await this.core.specialists.recall(actor.instance.id, m.agenda_md, this.core.config.memory.maxPerScope, memoryScope(m)), this.core.config.memory.promptChars) : ''
        const own = this.preReadText(part, OWN_PRE_READ_CHARS)
        const peers = m.participants.filter(p => p.actor !== part.actor)
          .map(p => ({ p, text: this.preReadText(p, PEER_PRE_READ_CHARS) }))
          .filter((x): x is { p: MeetingParticipant; text: string } => Boolean(x.text))
        const inbox = this.prepInbox(m, part.actor, roundsSince)
        const persona = this.core.specialists.prompt(actor, [
          { title: 'Meeting context', text: context.slice(0, LINKED_CONTEXT_CHARS) },
          ...(own ? [{ title: 'Your Pre-read so far', text: own }] : []),
          ...(peers.length ? [{ title: 'Pre-reads of your colleagues', text: peers.map(x => `### ${x.p.display_name} (${x.p.role})\n${x.text}`).join('\n\n') }] : []),
          ...(inbox ? [{ title: 'Your messages since the last round', text: inbox }] : []),
          ...(recall ? [{ title: 'Your relevant memory', text: recall }] : []),
        ])
        const prompt = this.roundPrompt(m, { round, totalRounds, budgetMs, nextAt, mayDelegate, refresh: opts.refresh ?? false, hasPreRead: Boolean(own), reachable: this.reachableInPrep(m, part.actor) })
        const agent = await this.core.createPersistentAgent({ label: `pre-read/${m.id}/${actor.actor}`, persona, route: this.core.specialists.routeFor(actor, this.core.route()), ...(this.core.specialists.tierNameFor(actor) ? { tier: this.core.specialists.tierNameFor(actor)! } : {}), allowTools: actor.role.tools.filter(t => PRE_READ_FILE_TOOLS.includes(t)), scopedTools: this.preReadTools(m, actor.actor, mayDelegate), outputSchema: PRE_READ_SCHEMA, priority: meetingPriority(m) }, { meeting_id: m.id, actor: actor.actor })
        const trace = this.core.traceHooks(job.id, { kind: 'meeting', id: m.id }, part.display_name)
        // Preparation, not a turn in the room: a Pre-read writes an artefact and never a chat message, so the room
        // must say "preparing" rather than "thinking" — otherwise it promises a message that is not coming.
        this.mark(m.id, part.actor, 'preparing')
        let r = await agent.send(prompt, { timeoutMs: budgetMs, ...trace })
        turnsTaken++
        let s = r.structured as { pre_read_md?: string; questions?: string[]; no_change?: boolean } | undefined
        if (!s?.pre_read_md?.trim() && !s?.no_change) {
          const wrap = await agent.send('Your research time is up and your tools are closed. Write the Pre-read NOW from what you already found and call companai_submit. Anything you could not verify goes into `questions` — never submit a placeholder.', {
            timeoutMs: this.core.config.meeting.prepWrapupTimeoutMs, toolsClosed: 'Research tools are closed: this round\'s budget is spent. companai_submit still works — submit the Pre-read from what you already found.', ...trace,
          })
          turnsTaken++
          s = (wrap.structured as { pre_read_md?: string; questions?: string[]; no_change?: boolean } | undefined) ?? s
          r = { ...wrap, sessionId: r.sessionId, ...(wrap.text || r.text ? { text: wrap.text || r.text } : {}) }
        }
        await agent.dispose().catch(() => undefined)
        this.unmark(m.id, part.actor)
        this.core.noteJobSession(job.id, part.display_name, r.sessionId)
        const existing = preReadArtefactId(part)
        const unchanged = Boolean(s?.no_change) && Boolean(existing)
        noChange[part.actor] = unchanged ? (noChange[part.actor] ?? 0) + 1 : 0
        if (unchanged) {
          this.core.record('meeting/pre-read-unchanged', actor.actor, { meeting_id: m.id, round, artefact_id: existing, consecutive: noChange[part.actor], queued_ms: r.queuedMs ?? null }, { kind: 'meeting', id: m.id }, r.sessionId)
          return { part, preReadMd: this.store.artefacts.get(existing!)?.content ?? '', questions: [] as string[], artefactId: existing!, sessionId: r.sessionId }
        }
        // A Pre-read is what the persona submitted, never what it said on the way there. A tool-using model narrates
        // between its calls ("Now let me read the repo"), so falling back to the turn's text published the plan where
        // the findings belong — and overwrote a good Pre-read from an earlier round with it.
        const submitted = s?.pre_read_md?.trim()
        if (!submitted) {
          const why = r.error ?? 'the persona researched but never submitted a Pre-read'
          this.core.record('meeting/pre-read-failed', actor.actor, { meeting_id: m.id, round, artefact_id: existing ?? null, reason: why, narration_chars: r.text?.trim().length ?? 0, kept_revision: Boolean(existing) }, { kind: 'meeting', id: m.id }, r.sessionId)
          // Keep the revision it already had: a round that produced nothing is not a revision, and the deck stays complete.
          if (existing) return { part, preReadMd: stripPreReadHeading(this.store.artefacts.get(existing)?.content ?? ''), questions: [] as string[], artefactId: existing, sessionId: r.sessionId }
        }
        const preReadMd = submitted || `(no pre-read this round: ${r.error ?? 'the persona researched but never submitted one'})`
        const art = this.core.publishArtefact({
          process_id: m.linked_process_id ?? 'meeting', stage_id: m.linked_stage_id ?? m.id, kind: 'markdown',
          title: `Pre-read — ${part.display_name}`,
          content: `# Pre-read — ${part.display_name} (${actor.actor})\n\n${preReadMd}${s?.questions?.length ? `\n\n## Questions\n${s.questions.map(q => `- ${q}`).join('\n')}` : ''}`,
          created_by: actor.actor, meeting_id: m.id, agent_session_id: r.sessionId,
          ...(existing ? { revise: existing } : {}),
          ...(m.project_id ? { project_id: m.project_id } : {}), ...(m.linked_run_id ? { run_id: m.linked_run_id } : {}),
        })
        {
          // The room may have opened while this round was running — that is exactly what starting early does — so this
          // asks the meeting as it is now, not as it was when the round started.
          const fresh = this.meeting(meetingId)
          if (fresh.status === 'live') {
            // A Pre-read is the persona's own preparation, not a message to the room: no turn in the chat. It is listed under the
            // meeting's artefacts and linked from the people bar; the other participants get it injected into their session.
            for (const [id, ag] of this.live.get(m.id) ?? []) {
              const isOwn = id === actor.actor
              const max = isOwn ? OWN_PRE_READ_CHARS : PEER_PRE_READ_CHARS
              const body = preReadMd.length <= max ? preReadMd : `${preReadMd.slice(0, max).trimEnd()}… (read the rest with companai_read_artefact on \`${art.id}\`)`
              ag.inject(`[pre-read ${isOwn ? 'you wrote' : `from ${part.display_name}`}, artefact ${art.id}] ${body}`)
            }
            this.core.record('meeting/pre-read-ready', actor.actor, { meeting_id: m.id, artefact_id: art.id, title: art.title, revision: art.revision, queued_ms: r.queuedMs ?? null }, { kind: 'meeting', id: m.id }, r.sessionId)
          }
        }
        return { part, preReadMd, questions: s?.questions ?? [], artefactId: art.id, sessionId: r.sessionId }
      })
      // Participants that rested this round keep the Pre-read they already had, so the deck is always complete.
      const resting = m.participants.filter(p => !speaking.includes(p)).flatMap(p => {
        const id = preReadArtefactId(p)
        const content = id ? this.store.artefacts.get(id)?.content : undefined
        return id && content ? [{ part: p, preReadMd: stripPreReadHeading(content), questions: [] as string[], artefactId: id, sessionId: undefined as string | undefined }] : []
      })
      const all = [...preReads, ...resting]
      const sections = TEMPLATE_SECTIONS[m.template]
      const deck = [`# ${m.title}`, '', `**Template:** ${m.template}  |  **Participants:** ${m.participants.map(p => p.display_name).join(', ')}${m.contributors.length ? `  |  **Contributors:** ${m.contributors.map(p => p.display_name).join(', ')}` : ''}  |  **Prep round:** ${round}/${totalRounds}`, '', '## Agenda', m.agenda_md.trim(), '',
        ...(context ? ['## Linked context', context.slice(0, 4000), ''] : []),
        '## Pre-reads', ...all.flatMap(b => [`### ${b.part.display_name} (\`${b.part.actor}\`)`, b.preReadMd.trim(), ...(b.questions.length ? ['', '**Questions:**', ...b.questions.map(q => `- ${q}`)] : []), '']),
        '## Structure', ...sections.map((s, i) => `${i + 1}. **${s}**`), ''].join('\n')
      const deckArt = this.core.publishArtefact({ process_id: m.linked_process_id ?? 'meeting', stage_id: m.linked_stage_id ?? m.id, kind: 'markdown', title: `Deck — ${m.title}`, content: deck, created_by: 'facilitator', meeting_id: m.id, lineage: all.map(b => b.artefactId), ...(m.deck_artefact_id ? { revise: m.deck_artefact_id } : {}), ...(m.project_id ? { project_id: m.project_id } : {}), ...(m.linked_run_id ? { run_id: m.linked_run_id } : {}) })

      const fresh = this.meeting(meetingId)
      // The preparation's Spend: the meeting's, minus what it had already spent when it went live, so live turns after an
      // early start are not booked against the preparation budget.
      const spendUsd = Math.max(0, this.store.ledger.sum({ meeting_id: m.id }).cost_usd - (prep.live_baseline_usd ?? 0))
      const converged = convergedActors(noChange, this.prepCfg)
      const nextPrep: MeetingPrep = {
        ...prep, round: opts.refresh ? prep.round : round, rounds: totalRounds, spend_usd: spendUsd, turns: prep.turns + turnsTaken, last_round_at: Date.now(),
        no_change: noChange, converged,
        ...(opts.refresh ? { refreshes: prep.refreshes + 1, last_refresh_at: Date.now() } : {}),
      }
      const stop = stopReason({ round: nextPrep.round, spendUsd, turns: nextPrep.turns }, { ...plan, rounds: totalRounds }, this.prepCfg, { allConverged: converged.length >= m.participants.length })
      // A Pre-read that lands after the meeting ended (closed or cancelled while preparing) must not revive it.
      const over = ['done', 'cancelled', 'closing'].includes(fresh.status)
      const keepGoing = !stop && !over && !opts.refresh && fresh.status !== 'live' && nextAt !== undefined
      const finished = !keepGoing && !over
      // A preparation stopped by a ceiling does not refresh: the budget is spent and refreshes do not reset it.
      const refreshAt = finished && fresh.status !== 'live' && stop !== 'spend' && stop !== 'turns' ? nextRefreshAt({ ...(m.scheduled_at ? { scheduledAt: m.scheduled_at } : {}), ...(nextPrep.last_refresh_at ? { lastRefreshAt: nextPrep.last_refresh_at } : {}), cfg: this.prepCfg }) : undefined
      const nextArmAt = keepGoing ? nextAt : refreshAt
      this.save({
        ...fresh,
        status: over || fresh.status === 'live' ? fresh.status : finished ? 'ready' : 'preparing',
        deck_artefact_id: deckArt.id,
        participants: fresh.participants.map(p => { const id = all.find(b => b.part.actor === p.actor)?.artefactId ?? preReadArtefactId(p); return { ...p, ...(id ? { pre_read_artefact_id: id } : {}) } }),
        // `next_at` is dropped, not kept, when nothing is armed: a stale time in the past would look like an outstanding
        // round to `resumePrep` after the next restart.
        prep: { ...omitNextAt(nextPrep), ...(nextArmAt !== undefined && !over ? { next_at: nextArmAt } : {}), ...(stop ? { stopped: stop } : {}) },
        cost_usd: this.store.ledger.sum({ meeting_id: m.id }).cost_usd,
      })
      for (const p of m.participants) this.unmark(m.id, p.actor)
      this.core.record('meeting/prep-round-done', 'system', { meeting_id: m.id, round, rounds: totalRounds, refresh: opts.refresh ?? false, turns: nextPrep.turns, spend_usd: spendUsd, converged, stopped: stop ?? null, next_at: nextArmAt ?? null, deck_artefact_id: deckArt.id, pre_reads: all.map(b => ({ actor: b.part.actor, artefact_id: b.artefactId, session_id: b.sessionId ?? null })) }, { kind: 'meeting', id: m.id })
      if (!over && nextArmAt !== undefined) this.armPrep(meetingId, nextArmAt)
      else if (over) this.disarmPrep(meetingId)
      if (finished && !over) {
        // Fully prepared: this is what puts the meeting on the human's inbox as "start it".
        this.core.record('meeting/ready', 'system', { meeting_id: m.id, deck_artefact_id: deckArt.id, rounds: nextPrep.round, stopped: stop ?? 'rounds', spend_usd: spendUsd, turns: nextPrep.turns, pre_reads: all.map(b => ({ actor: b.part.actor, artefact_id: b.artefactId, session_id: b.sessionId ?? null })) }, { kind: 'meeting', id: m.id })
      }
      return { round, rounds: totalRounds, deck_artefact_id: deckArt.id, pre_read_artefact_ids: all.map(b => b.artefactId), stopped: stop ?? null, next_at: nextArmAt ?? null }
    }).catch(error => {
      // A round that threw must not leave the meeting in `preparing` with a time in the past and nothing armed: the
      // next round is armed anyway, and the failure is on the job.
      const fresh = this.store.meetings.get(meetingId)
      if (fresh?.prep && fresh.status === 'preparing' && !opts.refresh) {
        const retryAt = Date.now() + Math.max(60_000, Math.round(planPrep({ now: Date.now(), scheduledAt: fresh.scheduled_at, cfg: this.prepCfg, override: Math.max(2, fresh.prep.rounds - fresh.prep.round + 1) }).spacingMs))
        this.save({ ...fresh, prep: { ...fresh.prep, next_at: retryAt } })
        this.armPrep(meetingId, retryAt)
      }
      throw error
    }))
  }

  /** What this round asks of a persona; the first round writes the Pre-read, the later ones sharpen it. */
  private roundPrompt(m: Meeting, o: { round: number; totalRounds: number; budgetMs: number; nextAt?: number | undefined; mayDelegate: boolean; refresh: boolean; hasPreRead: boolean; reachable: string[] }): string {
    const minutes = Math.round(o.budgetMs / 60_000)
    const lines = [
      o.hasPreRead
        ? `Round ${o.round} of ${o.totalRounds} of your preparation for this meeting. Your Pre-read already exists (above): improve it — do not start from scratch.`
        : `Round ${o.round} of ${o.totalRounds} of your preparation for this meeting. Write your Pre-read.`,
      '', '# Agenda', m.agenda_md, '', `Template: ${m.template}.`, '',
      m.scheduled_at ? `The meeting starts at ${new Date(m.scheduled_at).toLocaleString()}.` : 'The meeting starts as soon as everybody is prepared.',
      o.nextAt
        ? `You have about ${minutes} minutes in this round, and there is another round at ${new Date(o.nextAt).toLocaleString()} — so work you cannot finish now you can finish then. Submit before this round's time is up.`
        : `This is the last round: about ${minutes} minutes, and what you submit is what the meeting reads. Fold in what your workers produced and what colleagues told you.`,
      'Watch the clock yourself and call companai_submit while you still have time. Being cut off is an exception, not the plan: it costs you the turn in which you would have shaped the Pre-read.',
      'You can look things up: `companai_catalogue_search` and `companai_library_index` for what the company owns, `companai_read_artefact` for any artefact, read/glob/grep/bash for files (read-only — do not change anything), and `web_search` / `web_fetch` for anything outside the company.',
      'A web search costs about seven seconds, so spend them on the facts that decide your position — deadlines, eligibility, whether a call is still open. Cite what you found; a fact you could not verify is a question, not a claim.',
    ]
    if (o.reachable.length) lines.push(
      `You can write to your colleagues while you prepare: ${o.reachable.join(', ')}. Use companai_send_message with kind=request when you genuinely need something from one of them (a number, a position, a document) — they are scheduled to answer, decline or defer, and their answer is in your messages in a later round. companai_await_reply waits for the answer when you need it now (pass timeout_seconds if you would rather not wait).`,
    )
    if (o.mayDelegate) lines.push(
      'Real work — reading several documents, an analysis, a chart, a memo — does NOT belong in this turn: call companai_spawn_worker with a precise task. It publishes an artefact into this meeting and you fold it into your Pre-read in a later round.',
    )
    if (o.round > 1) lines.push(
      'Then call companai_submit with the whole Pre-read, not only what changed — it replaces the previous text. If a round genuinely added nothing, submit `no_change: true` instead of resubmitting the same text; you are then left out of the next rounds until a colleague writes to you.',
    )
    else lines.push('Then call companai_submit with the Pre-read itself. Never submit a stub or a placeholder: if you could not verify something, write what you do know, say plainly what is unverified, and put the rest in `questions`.')
    if (o.refresh) lines.push('This is a refresh: the meeting time passed and nobody opened it. Check whether anything you wrote went stale and correct it; if nothing did, submit `no_change: true`.')
    return lines.join('\n')
  }

  /** Who a preparing persona may write to: the other participants and the meeting's contributors, nobody else. */
  private reachableInPrep(m: Meeting, actor: string): string[] {
    if (!m.project_id) return []
    return [...m.participants, ...m.contributors].filter(p => p.actor !== actor).map(p => p.actor)
  }

  /** The messages that arrived for this participant since the previous round, as a digest for the prompt. */
  private prepInbox(m: Meeting, actor: string, since: number): string {
    if (!m.project_id) return ''
    // `visible` cuts to the limit before this filter does, so it reads wide and the digest is cut afterwards.
    const list = this.newMessages(m, actor, since).slice(-PREP_INBOX_MESSAGES)
    if (!list.length) return ''
    this.core.collaboration.markRead(actor, list, 'tool', { meeting_id: m.id })
    return list.map(x => `- ${x.id} [${x.kind}] ${shortName(x.from)}${x.to ? ` → ${shortName(x.to)}` : ''}: ${x.text}`).join('\n')
  }

  /** Did a colleague write to a converged participant since its last round? Then it prepares again. */
  private wokenSince(m: Meeting, actor: string, since: number): boolean {
    return this.newMessages(m, actor, since).some(x => x.to === actor)
  }

  /** What reached this actor on the project since `since`. */
  private newMessages(m: Meeting, actor: string, since: number): Message[] {
    if (!m.project_id) return []
    return this.core.collaboration.visible(m.project_id, actor, { limit: PREP_MESSAGE_SCAN }).filter(x => x.created_at > since)
  }

  /**
   * Meeting purposes: default participants, agenda template (placeholders `{project}`, `{process}`) and the context the
   * participants receive. One registry for the console form (`meetings.purposes`) and the brief; adding a purpose is one
   * entry here plus the enum value in the domain.
   */
  readonly purposeRegistry: Record<MeetingPurpose, { label: string; participants: string[]; agenda: string; needs?: 'process' | 'guideline' | 'template' | 'project'; context: (m: Meeting) => string[] }> = {
    general: { label: 'General discussion', participants: ['management'], agenda: '', context: () => [] },
    status: { label: 'Status review of a run', participants: ['management'], agenda: 'Status review: where does the run stand, what blocks the next gate, what do you need from me?', context: () => [] },
    gate: { label: 'Gate decision', participants: ['management'], agenda: 'Gate decision: walk through the key questions of the management card, name the evidence, and recommend approve, amend or reject.', context: () => [] },
    process_change: {
      label: 'Change a process definition', participants: ['management', 'scientific', 'engineering'], needs: 'process',
      agenda: 'Process change for {process}: which stage, gate or step should change, why, and what is the risk of the change? End with a concrete list of edits.',
      context: m => {
        const proc = m.linked_process_id ? this.store.processes.get(m.linked_process_id) : undefined
        return ['Purpose of this meeting: decide changes to the process definition below. Proposed changes must name the stage/gate/step and the exact field; the minutes become a new process version.', ...(proc ? [`### Current process definition (${proc.id} v${proc.version})\n\`\`\`yaml\n${serializeProcessYaml(proc).slice(0, 12000)}\n\`\`\``] : [])]
      },
    },
    guideline_change: {
      label: 'Change a guideline', participants: ['management', 'scientific', 'secretary'], needs: 'guideline',
      agenda: 'Guideline change: which paragraph is wrong or missing, what should it say instead, and which roles, processes or stages it applies to. End with the exact new wording.',
      context: m => {
        const g = m.linked_guideline_id ? this.core.guidelines.get(m.linked_guideline_id) : undefined
        return ['Purpose of this meeting: decide changes to the guideline below (or a new guideline). Name the exact paragraph and the new wording, and why; the minutes end with a concrete list of edits, which go to management as a guideline change.', ...(g ? [`### Current guideline ${g.guideline_id} v${g.version} — ${g.title}\nApplies to: roles ${g.applies_to.roles.join(', ') || 'all'}; processes ${g.applies_to.processes.join(', ') || 'all'}; stages ${g.applies_to.stages.join(', ') || 'all'}${g.on_demand ? '; read on demand' : ''}\n\n${g.body_md.slice(0, 12000)}`] : [])]
      },
    },
    template_change: {
      label: 'Change a template', participants: ['secretary', 'management'], needs: 'template',
      agenda: 'Template change: which section of the deliverable should change, what structure should it have instead, and why. End with the exact new template text.',
      context: m => {
        const t = m.linked_template_id ? this.core.templates.current(m.linked_template_id, m.project_id) : undefined
        return ['Purpose of this meeting: decide changes to the template below (or a new template). Name the section and the new structure, and why; the minutes end with a concrete list of edits that the human can apply directly or that the secretary files through template-change.', ...(t ? [`### Current template ${t.template_id} v${t.version} (${t.scope}) — ${t.title}\n${t.purpose}\n\n\`\`\`${t.kind}\n${t.body_md.slice(0, 12000)}\n\`\`\``] : [])]
      },
    },
    new_project: {
      label: 'Plan a new project', participants: ['management', 'business', 'budget'], needs: 'project',
      agenda: 'New project "{project}": goal, which process to run, the brief for the first stage, budget cap, and who should staff it. End by putting the decision on the record with companai_propose_run.',
      context: () => ['Purpose of this meeting: define a new project — its goal, the process to run, the brief for the first stage, budget cap and the personas to staff it. When the room agrees, one of you calls `companai_propose_run` with the process id, the brief, the cap and the staffing: closing this meeting starts exactly that run, so a decision that is not on the record is a decision that never happens.', `### Available processes\n${this.store.processes.list().map(p => `- ${p.id} v${p.version}: ${p.display_name} — ${p.mission ?? ''}`).join('\n')}`],
    },
  }
  purposes(): { id: MeetingPurpose; label: string; participants: string[]; agenda: string; needs: string | null }[] {
    return (Object.keys(this.purposeRegistry) as MeetingPurpose[]).map(id => { const p = this.purposeRegistry[id]; return { id, label: p.label, participants: p.participants, agenda: p.agenda, needs: p.needs ?? null } })
  }

  private linkedContext(m: Meeting): string {
    const parts: string[] = [...(this.purposeRegistry[m.purpose]?.context(m) ?? [])]
    if (m.linked_run_id && this.store.runs.has(m.linked_run_id)) {
      const d = this.engine.runDetail(m.linked_run_id)
      parts.push(`Linked run ${d.run.id} (${d.process.display_name} v${d.process.version}) — state ${d.run.state}, stage ${d.run.current_stage_id ?? 'completed'}.`)
      if (d.stage) parts.push(renderManagementCard(d.stage))
      const abstracts = (d.run.run_context.abstracts as Record<string, string> | undefined) ?? {}
      for (const [k, v] of Object.entries(abstracts)) parts.push(`### Abstract ${k}\n${v}`)
      parts.push('### Artefacts', ...d.artefacts.map(a => `- ${a.id} **${a.title}** [${a.kind}] by ${a.created_by} — ${a.content.slice(0, 200).replace(/\s+/g, ' ')}`))
    }
    if (m.linked_proposal_id && this.store.proposals.has(m.linked_proposal_id)) {
      const p = this.store.proposals.require(m.linked_proposal_id)
      parts.push(`### Gate proposal ${p.id} (${p.status})`, String(p.payload.management_card), String(p.payload.artefact_pack).slice(0, 8000), p.jury ? `Jury: ${p.jury.synthesis.rationale}` : '')
    }
    return parts.join('\n\n')
  }

  // -- live ------------------------------------------------------------------------------------
  /**
   * Open the room. The agenda is an instruction, not a document: the facilitator puts it to the room at once and the
   * first round runs on it, so a meeting that was prepared arrives at a conversation instead of at an empty page
   * waiting for the human to retype what the agenda already says.
   */
  async start(meetingId: string, actor = 'human'): Promise<Meeting> {
    const { meeting, opening } = await this.locks.run(meetingId, async () => {
      const m = this.meeting(meetingId)
      // Starting early is allowed at any point of the preparation window: the round in flight keeps running and posts
      // its revisions into the live meeting, but no further round is armed.
      if (!['ready', 'scheduled', 'preparing', 'live'].includes(m.status)) throw new ProcessError(`meeting ${meetingId} is ${m.status}`, 'BAD_STATE')
      this.disarmPrep(meetingId)
      if (m.status === 'live' && this.live.has(meetingId)) return { meeting: m, opening: false }
      await this.ensureAgents(m)
      const baseline = this.store.ledger.sum({ meeting_id: meetingId }).cost_usd
      const live = this.save({ ...m, status: 'live', ...(m.prep ? { prep: { ...m.prep, live_baseline_usd: baseline } } : {}), participants: m.participants.map(p => ({ ...p, agent_session_id: this.live.get(meetingId)!.get(p.actor)!.sessionId })) })
      this.addTurn(live, 'system', 'facilitator', `Meeting is live. Participants: ${live.participants.map(p => `${p.display_name} (@${handle(p)})`).join(', ')}. Address someone with @handle or let the facilitator pick.`, 0)
      this.core.record('meeting/live', actor, { meeting_id: meetingId, sessions: live.participants.map(p => ({ actor: p.actor, session_id: p.agent_session_id })) }, { kind: 'meeting', id: meetingId })
      // A reopened meeting, or one restarted mid-conversation, is continued — not opened again on its agenda.
      const spoken = this.publicTurns(meetingId).some(t => t.kind !== 'system')
      return { meeting: live, opening: !spoken && Boolean(live.agenda_md.trim()) }
    })
    if (opening) this.openFloor(meeting)
    return meeting
  }

  /**
   * The opening round: the facilitator reads the agenda into the room and the participants answer it the way they
   * answer the human. It runs in the background — `start` returns the live meeting, the console streams the turns.
   */
  private openFloor(m: Meeting): Promise<MeetingTurn[]> {
    const round = this.currentRound(m.id) + 1
    const turn = this.addTurn(m, 'question', 'facilitator', `Agenda of this meeting:\n\n${m.agenda_md.trim()}`, round)
    return this.locks.run(m.id, () => this.round(m.id, turn, round, true)).catch(error => {
      this.ctx.logger.warn('companai meeting opening round failed: %o', error)
      const fresh = this.meeting(m.id)
      if (fresh.status === 'live') this.addTurn(fresh, 'system', 'facilitator', `Opening round failed: ${error instanceof Error ? error.message : String(error)}`, round)
      return [] as MeetingTurn[]
    })
  }

  /** Meetings whose agents died with the process: the next `ensureAgents` briefs the fresh agents with the transcript. */
  private readonly rejoin = new Set<string>()
  markRejoin(meetingId: string): void { this.rejoin.add(meetingId) }

  /**
   * Record the memories a rendered block really contains. `recall()` also returns hits that `renderRecall` drops (a
   * zero score) or cuts off at the budget; marking those as shown would silence the refresh for exactly the memories
   * the participant never saw.
   */
  private markShown(seen: Set<string>, rendered: string, hits: readonly { item: { id: string; title: string } }[]): void {
    for (const h of hits) if (rendered.includes(h.item.title)) seen.add(h.item.id)
  }

  /** Memory ids each participant has already been shown in this meeting, so a refresh only ever adds. */
  private readonly recalled = new Map<string, Map<string, Set<string>>>()
  private shown(meetingId: string, actor: string): Set<string> {
    const perMeeting = this.recalled.get(meetingId) ?? new Map<string, Set<string>>()
    this.recalled.set(meetingId, perMeeting)
    const set = perMeeting.get(actor) ?? new Set<string>()
    perMeeting.set(actor, set)
    return set
  }

  /**
   * The meeting's agents, created on demand. Fresh agents of a meeting that already has a conversation (after a restart,
   * or a reopen) are briefed with the last public turns so they can continue rather than start over.
   */
  private async ensureAgents(m: Meeting, briefing?: string): Promise<Map<string, PersonaAgent>> {
    let agents = this.live.get(m.id)
    if (agents) return agents
    agents = new Map()
    this.live.set(m.id, agents)
    for (const part of m.participants) agents.set(part.actor, await this.createParticipantAgent(m, part))
    const history = this.recentTranscript(m, TRANSCRIPT_CHARS)
    const rejoining = this.rejoin.delete(m.id)
    if (history.text && (briefing || rejoining)) {
      const text = `${briefing ?? 'You rejoin this meeting in progress (the company was restarted).'} What was said before${history.omitted ? ` (the ${history.omitted} oldest turn${history.omitted === 1 ? '' : 's'} are left out; the meeting page has all of them)` : ''}:\n${history.text}`
      for (const ag of agents.values()) ag.inject(text)
      if (rejoining) this.addTurn(m, 'system', 'facilitator', 'The company was restarted; the participants rejoined with the conversation so far.', this.currentRound(m.id))
    }
    return agents
  }

  /**
   * A Pre-read for the system prompt: its own text (the `# Pre-read — …` heading dropped, the deck already
   * names the author), shortened to `max` with the artefact id so the agent can read the rest with
   * `companai_read_artefact`. Returns undefined when that participant has no Pre-read.
   */
  private preReadText(part: MeetingParticipant, max: number): string | undefined {
    const id = preReadArtefactId(part)
    const content = id ? this.store.artefacts.get(id)?.content : undefined
    if (!content) return undefined
    const body = stripPreReadHeading(content)
    if (!body) return undefined
    if (body.length <= max) return `${body}\n\n(full text: artefact \`${id}\`)`
    return `${body.slice(0, max).trimEnd()}…\n\n(shortened here — read the rest with companai_read_artefact on \`${id}\`)`
  }

  /** The public, non-system turns of a meeting as a transcript for a joining agent. */
  private recentTranscript(m: Meeting, budget: number): { text: string; omitted: number } {
    return recentTurnLines(this.publicTurns(m.id).filter(t => t.kind !== 'system'), a => this.name(m, a), budget)
  }

  private async createParticipantAgent(m: Meeting, part: MeetingParticipant): Promise<PersonaAgent> {
    if (m.project_id) this.core.collaboration.ensureTopology(m.project_id)
    const context = this.linkedContext(m)
    const n = m.settings.reply_sentences
    {
      const actor = this.core.specialists.resolveActor(part.actor, m.project_id)
      // Recall for the agenda, and remember which memories that was: the per-turn refresh only adds what is new.
      const seen = this.shown(m.id, part.actor)
      seen.clear()
      const recalled = actor.instance ? await this.core.specialists.recall(actor.instance.id, `${m.title}\n${m.agenda_md}`, this.core.config.memory.maxPerScope, memoryScope(m)) : undefined
      const recall = recalled ? this.core.specialists.renderRecall(recalled, this.core.config.memory.promptChars) : ''
      if (recalled) this.markShown(seen, recall, [...recalled.global, ...recalled.instance, ...recalled.project, ...recalled.shared])
      const roster = m.participants.filter(p => p.actor !== part.actor).map(p => `@${handle(p)} (${p.display_name}, ${p.role})`).join(', ')
      const own = this.preReadText(part, OWN_PRE_READ_CHARS)
      const peers = m.participants.filter(p => p.actor !== part.actor)
        .map(p => ({ p, text: this.preReadText(p, PEER_PRE_READ_CHARS) }))
        .filter((x): x is { p: MeetingParticipant; text: string } => Boolean(x.text))
      const persona = this.core.specialists.prompt(actor, [
        { title: 'Meeting', text: `You are in a live meeting: **${m.title}**.\n\n${m.agenda_md}\n\nColleagues present: ${roster || 'none'}.${m.deck_artefact_id ? `\n\nThe full deck (agenda, every pre-read, the structure) is artefact \`${m.deck_artefact_id}\` — read it with companai_read_artefact when you need a colleague's reasoning in full.` : ''}` },
        // Your own pre-read, whole: you wrote it for this meeting, in a separate session you do not remember.
        ...(own ? [{ title: 'Your pre-read (you wrote this before the meeting)', text: own }] : []),
        ...(peers.length ? [{ title: 'Pre-reads of your colleagues', text: peers.map(x => `### ${x.p.display_name} (${x.p.role})\n${x.text}`).join('\n\n') }] : []),
        ...(context ? [{ title: 'Linked context', text: context.slice(0, LINKED_CONTEXT_CHARS) }] : []),
        ...(recall ? [{ title: 'Your relevant memory', text: recall }] : []),
      ], [
        `- This is a live conversation: answer immediately and briefly, do not deliberate at length. Reply in at most ${n} sentence${n === 1 ? '' : 's'}: ONE point, concrete, grounded in an artefact or number.`,
        '- Do not summarise what others said. Do not list options. If you need to hand over, mention exactly one colleague as @handle.',
        '- End with at most one short question when a decision needs the human; otherwise end with a statement.',
        `- ${this.core.config.agents.replyTimeoutMs > 0 ? `Your turn has about ${Math.round(this.core.config.agents.replyTimeoutMs / 60_000)} minutes of wall clock and colleagues are waiting` : 'Colleagues are sitting in the room waiting for you'}. One quick lookup (a library search, the library index, one \`web_search\` or \`web_fetch\` when the answer is outside the company) is fine; a second search that did not find it means the answer is not at hand — do not keep searching.`,
        '- Anything that takes real work (searching several places, reading documents, analysis, chart, memo) is NOT done in the conversation: call companai_spawn_worker with a precise task, then answer with what you know and say you started it. The worker reports back into this meeting.',
        '- A meeting exists to produce work, not minutes. The moment the room agrees that something must be done, put it on the record: companai_assign_task for work one colleague owes, companai_propose_run for a process the company should run. Both start when this meeting closes, or at once with start=now when it is already clear the work is needed. What is not on the record does not happen — the human is not going to start it for you.',
      ].join('\n'))
      const agent = await this.core.createPersistentAgent({
        // The room gets the web, nothing else from the harness: asked for the link to a call text, a participant with
        // only local tools could answer with a workspace file and no URL. Files, writing and the shell stay a worker's.
        label: `meeting/${m.id}/${actor.actor}`, persona, route: this.core.specialists.routeFor(actor, this.core.route()), ...(this.core.specialists.tierNameFor(actor) ? { tier: this.core.specialists.tierNameFor(actor)! } : {}), allowTools: actor.role.tools.filter(t => MEETING_WEB_TOOLS.includes(t)), scopedTools: this.participantTools(m, actor.actor), priority: meetingPriority(m),
      }, { meeting_id: m.id, actor: actor.actor })
      return agent
    }
  }

  /**
   * Add a participant to a meeting. Live meetings get the newcomer's agent at once, briefed with the shared transcript so far;
   * everyone else is told who joined. `ref` is a persona instance id or a bare role (resolved within the meeting's project).
   */
  async invite(meetingId: string, ref: string, actor = 'human'): Promise<Meeting> {
    return this.locks.run(meetingId, async () => {
      const m = this.meeting(meetingId)
      if (['done', 'cancelled', 'closing'].includes(m.status)) throw new ProcessError(`meeting ${meetingId} is ${m.status}`, 'BAD_STATE')
      const a = this.core.specialists.resolveActor(ref.trim(), m.project_id)
      if (m.participants.some(p => p.actor === a.actor)) return m
      const part: MeetingParticipant = { actor: a.actor, display_name: a.instance?.display_name ?? a.role.display_name, role: a.role.role }
      let next = this.save({ ...m, participants: [...m.participants, part], former_participants: (m.former_participants ?? []).filter(p => p.actor !== part.actor) })
      if (m.status === 'live') {
        const agents = await this.ensureAgents(next)
        const agent = await this.createParticipantAgent(next, part)
        agents.set(part.actor, agent)
        const history = this.recentTranscript(next, TRANSCRIPT_CHARS)
        if (history.text) agent.inject(`You joined this meeting late. What was said so far${history.omitted ? ` (the ${history.omitted} oldest turn${history.omitted === 1 ? '' : 's'} are left out)` : ''}:\n${history.text}`)
        next = this.save({ ...next, participants: next.participants.map(p => p.actor === part.actor ? { ...p, agent_session_id: agent.sessionId } : p) })
        for (const [id, ag] of agents) if (id !== part.actor) ag.inject(`[${part.display_name} (@${handle(part)}, ${part.role}) joined the meeting]`)
        this.addTurn(next, 'system', 'facilitator', `${part.display_name} (@${handle(part)}) joined the meeting.`, this.currentRound(meetingId))
      }
      this.core.record('meeting/invited', actor, { meeting_id: meetingId, actor: part.actor, role: part.role, live: m.status === 'live' }, { kind: 'meeting', id: meetingId })
      return next
    })
  }

  /**
   * Direct message: the human talks to one participant without the others hearing. The exchange is stored as private
   * turns, never enters the shared transcript, prompts or minutes, but stays in that participant's own memory.
   */
  dm(meetingId: string, toActor: string, text: string, speaker = 'human'): { turn: MeetingTurn; done: Promise<MeetingTurn | undefined> } {
    const m = this.meeting(meetingId)
    if (m.status !== 'live') throw new ProcessError(`meeting ${meetingId} is ${m.status}; start it first`, 'BAD_STATE')
    const part = m.participants.find(p => p.actor === toActor)
    if (!part) throw new ProcessError(`${toActor} is not in this meeting`, 'BAD_REQUEST')
    const round = this.currentRound(meetingId)
    const turn = this.addTurn(m, 'user', speaker, text, round, [], undefined, part.actor, true)
    const done = this.locks.run(meetingId, async () => {
      const fresh = this.meeting(meetingId)
      if (fresh.status !== 'live') return undefined
      const agents = await this.ensureAgents(fresh)
      const prompt = `Private message from the human, only you can see it (the other participants were not told): "${text}"\n\nAnswer them directly and briefly, at most ${fresh.settings.reply_sentences + 1} sentences. Do not mention this exchange to the others unless the human asks you to.`
      return this.speak(fresh, agents, part, round, prompt, speaker, 'agent', true)
    }).catch(error => {
      this.ctx.logger.warn('companai meeting dm failed: %o', error)
      const fresh = this.meeting(meetingId)
      if (fresh.status === 'live') this.addTurn(fresh, 'system', 'facilitator', `Direct message failed: ${error instanceof Error ? error.message : String(error)}`, round, [], undefined, part.actor, true)
      return undefined
    })
    return { turn, done }
  }

  /**
   * Remove a participant. Their turns stay in the transcript (the meeting is auditable), their Pre-read stays an artefact, and
   * they can be invited back later. Live meetings dispose the agent at once and tell the others who left.
   */
  async remove(meetingId: string, ref: string, actor = 'human'): Promise<Meeting> {
    return this.locks.run(meetingId, async () => {
      const m = this.meeting(meetingId)
      if (['done', 'cancelled', 'closing'].includes(m.status)) throw new ProcessError(`meeting ${meetingId} is ${m.status}`, 'BAD_STATE')
      const part = m.participants.find(p => p.actor === ref.trim() || p.role === ref.trim() || handle(p) === ref.trim())
      if (!part) throw new ProcessError(`${ref} is not in meeting ${meetingId}`, 'NOT_FOUND')
      if (m.participants.length === 1) throw new ProcessError('a meeting needs at least one participant; cancel or close it instead', 'BAD_REQUEST')
      const remaining = m.participants.filter(p => p.actor !== part.actor)
      const next = this.save({ ...m, participants: remaining, former_participants: [...(m.former_participants ?? []).filter(p => p.actor !== part.actor), { ...part, agent_session_id: undefined }] })
      const agents = this.live.get(meetingId)
      if (agents) {
        const gone = agents.get(part.actor)
        agents.delete(part.actor)
        if (gone) await gone.dispose().catch(() => undefined)
        for (const ag of agents.values()) ag.inject(`[${part.display_name} (@${handle(part)}, ${part.role}) left the meeting]`)
      }
      if (m.status === 'live') this.addTurn(next, 'system', 'facilitator', `${part.display_name} (@${handle(part)}) left the meeting.`, this.currentRound(meetingId))
      this.core.record('meeting/removed', actor, { meeting_id: meetingId, actor: part.actor, role: part.role, live: m.status === 'live', session_id: part.agent_session_id ?? null }, { kind: 'meeting', id: meetingId })
      return next
    })
  }

  /** Who is here, who else works on the project, and who else exists in the company — for inviting. */
  people(meetingId: string): { present: MeetingParticipant[]; project: { actor: string; display_name: string; role: string; role_name: string }[]; company: { actor: string; display_name: string; role: string }[] } {
    const m = this.meeting(meetingId)
    // Former participants are listed by the console under their own heading (with "invite back"), so they are left out here.
    const former = m.former_participants ?? []
    const here = new Set([...m.participants, ...former].map(p => p.actor))
    const project = m.project_id ? this.core.specialists.listInstances({ project_id: m.project_id }).filter(i => !here.has(i.id)).map(i => ({ actor: i.id, display_name: i.display_name, role: i.role, role_name: this.core.specialists.role(i.role).display_name })) : []
    const rolesHere = new Set([...m.participants.map(p => p.role), ...former.map(p => p.role), ...project.map(p => p.role)])
    const company = this.core.specialists.listRoles().filter(r => !rolesHere.has(r.role)).map(r => ({ actor: r.role, display_name: r.display_name, role: r.role }))
    return { present: m.participants, project, company }
  }

  /**
   * What a Pre-read writer may use: look things up, write to the colleagues it is preparing with, and — from
   * `prepWorkersFromRound` on — hand real work to a worker. Never change anything itself.
   */
  private preReadTools(m: Meeting, actor: string, mayDelegate: boolean): ToolDefinition[] {
    const self = this
    return [
      this.core.catalogue.searchTool(), this.core.catalogue.indexTool(), readArtefactTool(this.core),
      ...this.prepMessageTools(m, actor),
      ...(mayDelegate ? [defineTool({
        name: 'companai_spawn_worker',
        description: `Delegate real work (analysis, chart, memo, research) to a background worker that publishes an artefact into this meeting. The worker inherits YOUR tools in a fresh context (${this.core.specialists.toolsFor(actor).join(', ') || 'none'}). Returns immediately; fold its artefact into your Pre-read in a later round.`,
        parameters: { task: { type: 'string', required: true, description: 'Precise task including the expected artefact (markdown memo, table, mermaid chart).' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const { job, duplicate } = self.spawnWorker(m.id, actor, args.task, actor, { prep_round: m.prep?.round ?? 0 })
          if (duplicate) return `this task is already running as job ${job.id}; no second worker was started. Wait for its artefact instead of delegating it again.`
          return `worker started (job ${job.id}); its artefact lands in this meeting and you can read it in your next round`
        },
      })] : []),
    ]
  }

  /** Messaging while preparing: the other participants and the contributors, nobody else. */
  private prepMessageTools(m: Meeting, actor: string): ToolDefinition[] {
    const core = this.core
    const projectId = m.project_id
    const allowed = new Set(this.reachableInPrep(m, actor))
    if (!projectId || !allowed.size) return []
    return [
      defineTool({
        name: 'companai_send_message',
        description: `Write to a colleague you are preparing this meeting with (${[...allowed].join(', ')}). kind=request means you want an answer: they are scheduled to answer, decline or defer.`,
        parameters: { to: { type: 'string', required: true }, kind: { type: 'string', enum: ['info', 'finding', 'request', 'answer'], required: true }, text: { type: 'string', required: true }, artefact_ids: { type: 'array', items: { type: 'string' } }, in_reply_to: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!allowed.has(args.to)) return `you can only write to the people preparing this meeting: ${[...allowed].join(', ')}`
          try {
            const sent = core.collaboration.send({ project_id: projectId, from: actor, to: args.to, kind: args.kind as never, text: args.text, artefact_ids: args.artefact_ids ?? [], ...(args.in_reply_to ? { in_reply_to: args.in_reply_to } : {}), ...(m.linked_run_id ? { run_id: m.linked_run_id } : {}) })
            return `sent ${sent.id}`
          } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
      core.scheduler.awaitReplyTool(),
    ]
  }

  private participantTools(m: Meeting, actor: string): ToolDefinition[] {
    const core = this.core
    const self = this
    return [
      core.catalogue.searchTool(),
      core.catalogue.indexTool(),
      ...core.documents.tools(m.project_id ? { projectRoot: core.workspace.rootFor(m.project_id) } : {}),
      defineTool({
        name: 'companai_spawn_worker',
        description: `Delegate real work (analysis, chart, memo, research) to a background worker that publishes an artefact into this meeting. The worker inherits YOUR tools in a fresh context (${core.specialists.toolsFor(actor).join(', ') || 'none'}) — only delegate work those tools can actually do. Returns immediately.`,
        parameters: { task: { type: 'string', required: true, description: 'Precise task including the expected artefact (markdown memo, table, mermaid chart).' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const { job, duplicate } = self.spawnWorker(m.id, actor, args.task, actor)
          if (duplicate) return `this task is already running as job ${job.id}; no second worker was started. Say so in the room instead of delegating it again.`
          return `worker started (job ${job.id}); its result will appear in the meeting when done`
        },
      }),
      defineTool({
        name: 'companai_propose_run',
        description: `Put on the record what this meeting decided to start: the process, the brief its first stage works from, the cap it may spend and who should staff it. When the meeting is closed the company starts exactly this — so propose it once the room agrees, and call it again to correct it (the last proposal wins). Processes you can name: ${core.store.processes.list().filter(p => p.kind !== 'company').map(p => p.id).join(', ') || 'none'}.`,
        parameters: {
          process_id: { type: 'string', required: true, description: 'Id of the process to run, exactly as listed.' },
          brief: { type: 'string', required: true, description: 'What the run is for, in the words its first stage should work from.' },
          budget_cap_usd: { type: 'number', description: 'What this run may spend. Leave out for the company default.' },
          staffing: { type: 'array', items: { type: 'string' }, description: 'Roles or persona ids that should work on it.' },
          rationale: { type: 'string', description: 'One sentence: why this process and this cap.' },
          start: { type: 'string', enum: ['now', 'at_close'], description: 'now = the company starts it while this meeting runs (use it when the room already knows the work is needed); at_close = when the meeting ends. Default at_close.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const known = core.store.processes.get(args.process_id)
          if (!known) return `no process "${args.process_id}". Name one of: ${core.store.processes.list().filter(p => p.kind !== 'company').map(p => p.id).join(', ')}`
          if (known.kind === 'company') return `${args.process_id} is a process the company runs on itself; it is not started from a meeting`
          const { commitment: c, duplicate } = self.commitOnce(m.id, actor, { kind: 'run', process_id: args.process_id, brief: args.brief, ...(typeof args.budget_cap_usd === 'number' ? { budget_cap_usd: args.budget_cap_usd } : {}), staffing: args.staffing ?? [], rationale: args.rationale ?? '', start: args.start === 'now' ? 'now' : 'at_close' })
          if (duplicate) return `${args.process_id} is already running for this meeting as run ${c.run_id} — it is not started a second time. Say so in the room instead of proposing it again.`
          return c.status === 'started' ? `started: run ${c.run_id}` : c.status === 'failed' ? `could not start it: ${c.error}` : `recorded: closing this meeting starts ${args.process_id}. Call this tool again to correct it.`
        },
      }),
      defineTool({
        name: 'companai_assign_task',
        description: 'Give one piece of work to one colleague. They are asked for it directly, so this is how a meeting turns into work rather than into minutes: use it for anything a person must do afterwards. It starts when the meeting is closed, or at once with start=now.',
        parameters: {
          to: { type: 'string', required: true, description: 'The colleague: @handle, a role (engineering) or a persona id.' },
          task: { type: 'string', required: true, description: 'What exactly they must do, and what they should come back with.' },
          rationale: { type: 'string', description: 'One sentence: why it is needed.' },
          start: { type: 'string', enum: ['now', 'at_close'], description: 'now = they are asked while the meeting runs; at_close = when it ends. Default at_close.' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const { commitment: c, duplicate } = self.commitOnce(m.id, actor, { kind: 'task', to: args.to.replace(/^@/, ''), task: args.task, rationale: args.rationale ?? '', staffing: [], start: args.start === 'now' ? 'now' : 'at_close' })
          if (duplicate) return `${shortName(args.to)} was already asked for exactly this in this meeting (message ${c.message_id}) — they are not asked twice.`
          return c.status === 'started' ? `asked (message ${c.message_id})` : c.status === 'failed' ? `could not ask them: ${c.error}` : `recorded: ${shortName(args.to)} is asked for this when the meeting closes`
        },
      }),
      readArtefactTool(this.core),
    ]
  }

  /**
   * Record work this meeting commits the company to. Kept as fields on the meeting rather than parsed back out of the
   * minutes: a model that has to re-extract a process id, a cap and an owner from its own prose gets them wrong.
   * `now` is for work the room already knows is needed — it starts while the meeting is still running.
   */
  commit(meetingId: string, by: string, input: Omit<Commitment, 'id' | 'by' | 'at' | 'status'> & { start?: 'now' | 'at_close' }): Commitment {
    return this.commitOnce(meetingId, by, input).commitment
  }

  /**
   * What makes two commitments the same piece of work. A room agrees on something and then two personas both put it
   * on the record — or one calls the tool twice to correct itself — and the company used to start the process twice.
   * A run is the process: a meeting that wants the same process for two different things is a meeting that needs two
   * meetings. A task is the colleague plus what they were asked for.
   */
  private commitmentKey(c: { kind: string; process_id?: string | undefined; to?: string | undefined; task?: string | undefined }): string {
    const norm = (t = '') => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 120)
    return c.kind === 'run' ? `run|${norm(c.process_id)}` : `task|${norm(shortName(c.to ?? ''))}|${norm(c.task)}`
  }

  /**
   * Record work this meeting commits the company to, once. A commitment that repeats one already on the record
   * replaces it while it is still proposed (the tool promises "the last proposal wins") and is refused when that one
   * is already running — the room hears that it is running rather than starting it a second time.
   */
  private commitOnce(meetingId: string, by: string, input: Omit<Commitment, 'id' | 'by' | 'at' | 'status'> & { start?: 'now' | 'at_close' }): { commitment: Commitment; duplicate: boolean } {
    const { start = 'at_close', ...rest } = input
    const m = this.meeting(meetingId)
    const key = this.commitmentKey(rest)
    // A failed commitment is not a duplicate: the room may try the same thing again.
    const existing = m.commitments.find(x => x.status !== 'failed' && this.commitmentKey(x) === key)
    if (existing?.status === 'started') {
      this.core.record('meeting/commitment-duplicate', by, { meeting_id: m.id, commitment_id: existing.id, kind: existing.kind, key, ...(existing.run_id ? { run_id: existing.run_id } : {}), ...(existing.message_id ? { message_id: existing.message_id } : {}) }, { kind: 'meeting', id: m.id })
      return { commitment: existing, duplicate: true }
    }
    const c: Commitment = { ...rest, id: existing?.id ?? newId('cmt'), by, at: Date.now(), status: 'proposed', staffing: rest.staffing ?? [], rationale: rest.rationale ?? '' }
    this.save({ ...m, commitments: existing ? m.commitments.map(x => x.id === existing.id ? c : x) : [...m.commitments, c] })
    this.core.record('meeting/committed', by, { meeting_id: m.id, commitment: c, start, replaced: Boolean(existing) }, { kind: 'meeting', id: m.id })
    return { commitment: start === 'now' ? this.startCommitment(this.meeting(meetingId), c.id) : c, duplicate: false }
  }

  /**
   * Who asks. The facilitator is not on the topology — it chairs the meeting, it is not a colleague — so the request
   * comes from whoever in the room can actually reach the addressee: the persona that committed it, else a
   * participant with a line to them, else the human, who called the meeting.
   */
  private senderFor(m: Meeting, to: string, by: string): string {
    const reaches = (from: string) => this.core.collaboration.contacts(m.project_id!, from).some(c => c.actor === to)
    const candidates = [...(by.includes(':') ? [by] : []), ...m.participants.map(p => p.actor), 'human']
    return candidates.find(from => from !== to && reaches(from)) ?? 'human'
  }

  /** What a commitment says, in one line for the room, the console and the minutes. */
  private commitmentLine(c: Commitment): string {
    return c.kind === 'run'
      ? `run ${c.process_id}${c.budget_cap_usd !== undefined ? ` (cap $${c.budget_cap_usd})` : ''}${c.staffing.length ? `, staffed by ${c.staffing.join(', ')}` : ''} — ${(c.brief ?? '').slice(0, 200)}`
      : `${shortName(c.to ?? 'someone')}: ${(c.task ?? '').slice(0, 200)}`
  }

  /**
   * Make one commitment real: a run the company starts (`project-start` runs ahead of it when the project has no
   * decided topology yet), or a request to the persona that owes the work — which the scheduler picks up the way it
   * picks up any request, so the work begins without the human.
   */
  private startCommitment(m: Meeting, commitmentId: string, minutesId?: string): Commitment {
    const c = m.commitments.find(x => x.id === commitmentId)!
    if (c.status !== 'proposed') return c
    const settle = (patch: Partial<Commitment>): Commitment => {
      const next = { ...c, ...patch }
      const fresh = this.meeting(m.id)
      this.save({ ...fresh, commitments: fresh.commitments.map(x => x.id === c.id ? next : x) })
      return next
    }
    try {
      if (c.kind === 'run') {
        const run = this.engine.createRun({
          process_id: c.process_id!, initiator: m.created_by === 'human' ? 'human' : m.created_by,
          ...(m.project_id ? { project_id: m.project_id } : {}),
          ...(c.budget_cap_usd !== undefined ? { budget_cap_usd: c.budget_cap_usd } : {}),
          run_context: { topic: c.brief ?? m.agenda_md, source_meeting_id: m.id, ...(minutesId ? { minutes_artefact_id: minutesId } : {}), ...(c.staffing.length ? { proposed_staffing: c.staffing } : {}) },
        })
        const fresh = this.meeting(m.id)
        if (!fresh.linked_run_id) this.save({ ...fresh, linked_run_id: run.id, linked_process_id: run.process_id })
        this.addTurn(this.meeting(m.id), 'system', 'facilitator', `Started ${run.process_id} as run ${run.id}${run.state === 'waiting_project_start' ? ' — it waits for the project to be started and staffed first' : ` at stage ${run.current_stage_id}`}.`, this.currentRound(m.id))
        this.core.record('meeting/commitment-started', c.by, { meeting_id: m.id, commitment_id: c.id, kind: c.kind, run_id: run.id, process_id: run.process_id, state: run.state }, { kind: 'run', id: run.id })
        return settle({ status: 'started', run_id: run.id, started_at: Date.now() })
      }
      if (!m.project_id) throw new Error('a task needs a project: this meeting belongs to none')
      const to = this.core.specialists.resolveActor(c.to!, m.project_id)
      this.core.collaboration.ensureTopology(m.project_id)
      const msg = this.core.collaboration.send({
        project_id: m.project_id, from: this.senderFor(m, to.actor, c.by), to: to.actor, kind: 'request',
        text: `From the meeting "${m.title}": ${c.task}${c.rationale ? `\n\nWhy: ${c.rationale}` : ''}${minutesId ? `\n\nMinutes: ${minutesId}` : ''}`,
        artefact_ids: minutesId ? [minutesId] : [],
      })
      this.addTurn(this.meeting(m.id), 'system', 'facilitator', `${to.instance?.display_name ?? shortName(to.actor)} was asked to do it: ${(c.task ?? '').slice(0, 200)}`, this.currentRound(m.id))
      this.core.record('meeting/commitment-started', c.by, { meeting_id: m.id, commitment_id: c.id, kind: c.kind, to: to.actor, message_id: msg.id }, { kind: 'meeting', id: m.id })
      return settle({ status: 'started', message_id: msg.id, started_at: Date.now() })
    } catch (error) {
      // A commitment the company cannot honour (a retired process, a persona that is gone) must not fail the meeting:
      // it is on the record as failed, with why, for the human to pick up.
      const why = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn('companai meeting %s could not start a commitment: %s', m.id, why)
      this.core.record('meeting/commitment-failed', c.by, { meeting_id: m.id, commitment_id: c.id, kind: c.kind, error: why }, { kind: 'meeting', id: m.id })
      return settle({ status: 'failed', error: why })
    }
  }

  /**
   * A background worker for a meeting participant: does one task, publishes an artefact into the meeting and reports as a
   * worker turn. Separate from the tool so a restart can spawn interrupted workers again with the same task.
   */
  /** Mark a participant as working on this meeting; `writing` replaces `thinking` without restarting the clock. */
  private mark(meetingId: string, actor: string, state: MeetingWorkState): void {
    const key = `${meetingId}|${actor}`
    const since = this.working.get(key)?.since ?? Date.now()
    this.working.set(key, { meeting_id: meetingId, actor, state, since })
  }

  private unmark(meetingId: string, actor: string): void { this.working.delete(`${meetingId}|${actor}`) }

  /** What the room shows while it waits: one row per participant that is thinking or writing. */
  workingOn(meetingId: string): { actor: string; state: MeetingWorkState; since: number }[] {
    return [...this.working.values()].filter(w => w.meeting_id === meetingId).map(({ actor, state, since }) => ({ actor, state, since })).sort((a, b) => a.since - b.since)
  }

  spawnWorker(meetingId: string, actor: string, task: string, requestedBy: string, extraRef: Record<string, unknown> = {}): { job: Job; done: Promise<Job>; duplicate?: boolean } {
    const core = this.core
    const engine = this.engine
    const self = this
    const m = this.meeting(meetingId)
    task = task.slice(0, 2000)
    // The same task, delegated twice — the persona repeats itself, or two colleagues both hand it on — is one worker.
    // A worker costs minutes and tokens and publishes an artefact; two of them publish the same one twice.
    const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 200)
    const running = core.store.jobs.list({ meeting_id: m.id, kind: 'meeting-worker', status: ['queued', 'running'] })
      .find(j => norm(String((j.ref as { task?: string }).task ?? '')) === norm(task))
    if (running) {
      core.record('meeting/worker-duplicate', requestedBy, { meeting_id: m.id, actor, job_id: running.id, task }, { kind: 'meeting', id: m.id })
      return { job: running, done: Promise.resolve(running), duplicate: true }
    }
    return core.startJob('meeting-worker', task.slice(0, 80), requestedBy, { meeting_id: m.id, ...(projectOfMeeting(core, m) ? { project_id: projectOfMeeting(core, m) } : {}), actor, task, ...extraRef }, async job => {
            const a = core.specialists.resolveActor(actor, m.project_id)
            const run = m.linked_run_id ? engine.run(m.linked_run_id) : undefined
            const published: string[] = []
            // Every worker in the company gets the same narrow surface. A meeting worker on a linked run used to be
            // handed the whole step surface through a synthesised step, which made it the one worker anywhere that
            // could message, spawn and touch the workspace; the run only decides what its artefacts are filed
            // under (ADR 0035).
            const tools = self.workerTools(m, a.actor, published, run)
            const persona = core.specialists.prompt(a, [{ title: 'Meeting', text: `${m.title}\n\n${m.agenda_md}` }, { title: 'Linked context', text: self.linkedContext(m).slice(0, 10000) }])
            // A worker spawned during preparation has until the meeting opens: its artefact is only worth anything if a
            // later round can still fold it into a Pre-read.
            // It may take longer than an ordinary worker for that — a wide window is the point — but never longer than
            // one agent session can sensibly be held open, and never past the window.
            const untilStart = m.status !== 'live' && m.scheduled_at ? m.scheduled_at - PREP_START_MARGIN_MS - Date.now() : undefined
            const budgetMs = untilStart === undefined ? undefined : Math.max(60_000, Math.min(untilStart, Math.max(core.config.agents.workerTimeoutMs, ROUND_BUDGET_CEILING_MS)))
            const r = await runWorker(core, {
              label: `worker/${m.id}/${a.actor}`, actor: a, persona, task, tools, published, jobId: job.id,
              ...(budgetMs !== undefined ? { budgetMs } : {}),
              attribution: { meeting_id: m.id, actor: a.actor },
              traceRef: { kind: 'meeting', id: m.id },
              priority: meetingPriority(m),
              // A cut-off worker keeps its own words, ended on a word boundary and marked partial, rather than
              // stopping mid-word at character 400.
              partialSummary: text => partial(text, 400),
            })
            const fresh = self.meeting(m.id)
            if (fresh.status === 'live') {
              const turn = self.addTurn(fresh, 'worker', a.actor, `Worker finished: ${r.summary}${r.artefact_ids.length ? ` Artefacts: ${r.artefact_ids.join(', ')}` : ''}${r.error ? ` (error: ${r.error})` : ''}`, self.currentRound(m.id), r.artefact_ids, r.session_id)
              for (const [id, ag] of self.live.get(m.id) ?? []) if (id !== a.actor) ag.inject(`[worker result from ${a.actor}] ${turn.text}`)
            }
            return { summary: r.summary, artefact_ids: r.artefact_ids, session_id: r.session_id, queued_ms: r.queued_ms }
    })
  }

  /** The surface for a worker of a meeting: search, read, publish. A linked run changes only what its work is filed under. */
  private workerTools(m: Meeting, actor: string, published: string[], run?: ProcessRun): ToolDefinition[] {
    const core = this.core
    const projectId = run?.project_id ?? m.project_id
    return [
      core.catalogue.searchTool(), core.catalogue.indexTool(),
      ...core.documents.tools(projectId ? { projectRoot: core.workspace.rootFor(projectId) } : {}),
      publishArtefactTool(core, actor, { kind: 'meeting', process_id: run?.process_id ?? m.linked_process_id ?? 'meeting', stage_id: run?.current_stage_id ?? m.linked_stage_id ?? m.id, meeting_id: m.id, ...(run ? { run_id: run.id } : {}), ...(projectId ? { project_id: projectId } : {}) }, published),
      readArtefactTool(core),
    ]
  }

  private currentRound(meetingId: string): number {
    const last = this.store.turns.list({ meeting_id: meetingId }, { orderBy: 'seq DESC', limit: 1 })[0]
    return last?.round ?? 0
  }

  private addTurn(m: Meeting, kind: MeetingTurn['kind'], speaker: string, text: string, round: number, artefactIds: string[] = [], sessionId?: string, addressedTo?: string, isPrivate = false): MeetingTurn {
    const last = this.store.turns.list({ meeting_id: m.id }, { orderBy: 'seq DESC', limit: 1 })[0]
    const turn: MeetingTurn = { id: newId('turn'), meeting_id: m.id, seq: (last?.seq ?? 0) + 1, kind, speaker, text, artefact_ids: artefactIds, round, private: isPrivate, created_at: Date.now(), ...(sessionId ? { agent_session_id: sessionId } : {}), ...(addressedTo ? { addressed_to: addressedTo } : {}) }
    this.store.turns.put(turn)
    this.core.record('meeting/turn', speaker, { meeting_id: m.id, turn_id: turn.id, seq: turn.seq, kind, round, text, addressed_to: addressedTo ?? null, private: isPrivate, artefact_ids: artefactIds }, { kind: 'meeting', id: m.id }, sessionId)
    return turn
  }

  /** The user (or an agent acting as human proxy) speaks. Returns the recorded turn at once; the round runs in the background. */
  say(meetingId: string, text: string, speaker = 'human'): { turn: MeetingTurn; round: number; done: Promise<MeetingTurn[]> } {
    const m = this.meeting(meetingId)
    if (m.status !== 'live') throw new ProcessError(`meeting ${meetingId} is ${m.status}; start it first`, 'BAD_STATE')
    const round = this.currentRound(meetingId) + 1
    const turn = this.addTurn(m, 'user', speaker, text, round)
    const done = this.locks.run(meetingId, () => this.round(meetingId, turn, round)).catch(error => {
      this.ctx.logger.warn('companai meeting round failed: %o', error)
      const fresh = this.meeting(meetingId)
      if (fresh.status === 'live') this.addTurn(fresh, 'system', 'facilitator', `Round failed: ${error instanceof Error ? error.message : String(error)}`, round)
      return [] as MeetingTurn[]
    })
    return { turn, round, done }
  }

  private async round(meetingId: string, userTurn: MeetingTurn, round: number, opening = false): Promise<MeetingTurn[]> {
    const m = this.meeting(meetingId)
    if (m.status !== 'live') return []
    const agents = await this.ensureAgents(m)
    const produced: MeetingTurn[] = []
    const speakers = await this.pickSpeakers(m, userTurn, round)
    // Someone mid-step still speaks (a meeting is a short interruption), but after the colleagues who are free.
    speakers.sort((a, b) => Number(Boolean(this.core.scheduler.busyInStep(a.actor))) - Number(Boolean(this.core.scheduler.busyInStep(b.actor))))
    for (const p of speakers) this.mark(m.id, p.actor, 'thinking')
    this.core.emitEphemeral('meeting/round', 'facilitator', { meeting_id: m.id, round, speakers: speakers.map(s => s.actor), busy: speakers.filter(s => this.core.scheduler.busyInStep(s.actor)).map(s => s.actor) }, { kind: 'meeting', id: m.id })
    // Speakers answer in parallel. Sequential turns cost the sum of their latencies (~55 s each on a local 27B), and
    // a round of two took two minutes before anyone could reply. The trade: nobody sees a colleague's answer from the
    // same round any more — that is what the crosstalk turn below and the next round are for.
    // `mayPass` is off here, so every one of these is a turn: only the floor offered to a silent colleague may decline.
    const replies = await mapLimit(speakers, Math.max(1, this.core.config.agents.maxParallel), async part => {
      const recall = await this.turnRecall(m, part, userTurn.text)
      return await this.speak(m, agents, part, round, this.turnPrompt(m, part, userTurn, [], recall, opening), userTurn.speaker) as MeetingTurn
    })
    produced.push(...replies)
    // A dialog, not a single ping: whoever was addressed answers, and if that answer addresses someone else the
    // exchange continues — bounded by CROSSTALK_MAX_HOPS and two turns per person, so it ends instead of ping-ponging.
    if (m.settings.allow_crosstalk) {
      const turnsTaken = new Map<string, number>(speakers.map(p => [p.actor, 1]))
      const addressed = (from: MeetingParticipant, text: string) => floor.nextInCrosstalk(m.participants, from, text, turnsTaken, handle)
      // Every reply that hands to a colleague opens an exchange, not only the first one found. The speakers answer in
      // parallel, so two of them address two different colleagues in the same round: one question was followed and the
      // other was dropped on the floor — the colleague named in it never heard that they had been asked anything.
      // The shared `turnsTaken` still bounds the whole round: two turns per person, whichever exchange asks for them.
      for (const branch of speakers.flatMap((p, i) => addressed(p, replies[i]!.text) ? [{ from: p, said: replies[i]!.text }] : [])) {
        let from: MeetingParticipant = branch.from
        let said = branch.said
        for (let hop = 0; hop < floor.CROSSTALK_MAX_HOPS; hop++) {
          const to = addressed(from, said)
          if (!to) break
          const crossRecall = await this.turnRecall(m, to, said)
          const cross = await this.speak(m, agents, to, round, `${from.display_name} said: "${said}"\nRespond to them directly in one short point. Mention a colleague as @handle only if you genuinely need them; otherwise hand back to the human.${crossRecall ? `\n\nWhat you remember about this (not mentioned before in this meeting):\n${crossRecall}` : ''}`, from.actor, 'crosstalk')
          produced.push(cross!)
          turnsTaken.set(to.actor, (turnsTaken.get(to.actor) ?? 0) + 1)
          from = to
          said = cross!.text
        }
      }
    }
    // The exchange is over: the colleague who has been silent longest gets the floor, and may decline it. Without this
    // a facilitator that keeps picking the same expert leaves pre-reads nobody ever hears — measured over five rounds.
    const fresh = this.meeting(meetingId)
    const silence = floor.silence(fresh.participants, this.publicTurns(meetingId), round)
    const waiting = floor.offersFloor(fresh.participants, silence, new Set(produced.map(t => t.speaker)), produced.length)
    if (waiting) {
      const spaceRecall = await this.turnRecall(m, waiting, `${userTurn.text}\n${produced.map(t => t.text).join('\n')}`)
      const space = await this.speak(m, agents, waiting, round,
        [`The room has discussed this without you:`, ...produced.map(t => `- ${this.name(m, t.speaker)}: ${t.text}`), '',
          `Add the one point from your side (${waiting.role}) that has not been made yet — a risk, a number, a constraint. If you have nothing to add that is not already said, reply exactly PASS and nothing else.`,
          ...(spaceRecall ? ['', 'What you remember about this (not mentioned before in this meeting):', spaceRecall] : [])].join('\n'),
        'facilitator', 'agent', false, true)
      if (space) produced.push(space)
    }
    this.noteUnanswered(fresh, produced, round)
    if (!floor.roomAsked(produced.map(t => t.text))) {
      const q = await this.facilitatorQuestion(m, userTurn, produced)
      if (q) produced.push(this.addTurn(this.meeting(meetingId), 'question', 'facilitator', q, round, [], undefined, userTurn.speaker))
    }
    const cost = this.store.ledger.sum({ meeting_id: m.id }).cost_usd
    this.save({ ...this.meeting(meetingId), cost_usd: cost })
    for (const p of m.participants) this.unmark(m.id, p.actor)
    this.core.emitEphemeral('meeting/round-done', 'facilitator', { meeting_id: m.id, round, turns: produced.map(t => t.id), cost_usd: cost }, { kind: 'meeting', id: m.id })
    return produced
  }

  /**
   * Who this round addressed without hearing back. Two kinds: a colleague in the room whose exchange ran out of hops
   * or turns — they open the next round — and a colleague of the company who is not in this meeting at all, which the
   * room is told once, because nothing else would ever say so and the question would simply go unanswered.
   */
  private noteUnanswered(m: Meeting, produced: readonly MeetingTurn[], round: number): void {
    const heard = new Set(produced.map(t => t.speaker))
    const owed = [...new Set(produced.flatMap(t => floor.mentioned(m.participants, t.text, handle)).map(p => p.actor))].filter(a => !heard.has(a))
    if (owed.length) this.owed.set(m.id, owed)
    // `@name` that belongs to a role of the company but to nobody in this room. Anything else (an @ in a number, a
    // file, a handle nobody has) is not a colleague and is not reported.
    const here = new Set([...m.participants, ...(m.former_participants ?? []), ...m.contributors].flatMap(p => [handle(p).toLowerCase(), p.role.toLowerCase(), p.display_name.toLowerCase()]))
    const roles = new Map(this.core.specialists.listRoles().map(r => [r.role.toLowerCase(), r]))
    const noted = this.notedAbsent.get(m.id) ?? new Set<string>()
    this.notedAbsent.set(m.id, noted)
    const missing = [...new Set(produced.flatMap(t => [...t.text.matchAll(/@([A-Za-z][\w-]{2,})/g)].map(x => x[1]!.toLowerCase())))]
      .filter(n => !here.has(n) && roles.has(n) && !noted.has(n))
    if (!missing.length) return
    for (const n of missing) noted.add(n)
    const names = missing.map(n => `${roles.get(n)!.display_name} (@${n})`).join(', ')
    this.addTurn(m, 'system', 'facilitator', `${names} ${missing.length === 1 ? 'was' : 'were'} addressed but ${missing.length === 1 ? 'is' : 'are'} not in this meeting, so nobody answered. Invite ${missing.length === 1 ? 'them' : 'each of them'} from the people bar, or ask someone here instead.`, round)
    this.core.record('meeting/addressed-absent', 'facilitator', { meeting_id: m.id, round, roles: missing }, { kind: 'meeting', id: m.id })
  }

  private async speak(m: Meeting, agents: Map<string, PersonaAgent>, part: MeetingParticipant, round: number, prompt: string, addressedFrom: string, kind: MeetingTurn['kind'] = 'agent', isPrivate = false, mayPass = false): Promise<MeetingTurn | undefined> {
    const agent = agents.get(part.actor)!
    const turnId = newId('turn')
    this.mark(m.id, part.actor, 'thinking')
    this.core.emitEphemeral('meeting/turn-start', part.actor, { meeting_id: m.id, turn_id: turnId, round, speaker: part.actor, display_name: part.display_name, private: isPrivate }, { kind: 'meeting', id: m.id })
    let streamed = ''
    const onText = (delta: string) => { if (!streamed) this.mark(m.id, part.actor, 'writing'); streamed += delta; this.core.emitEphemeral('meeting/turn-delta', part.actor, { meeting_id: m.id, turn_id: turnId, delta }, { kind: 'meeting', id: m.id }) }
    try {
      let result = await agent.send(prompt, { timeoutMs: this.core.config.agents.replyTimeoutMs, onText })
      let text = (result.text || streamed).trim()
      let timedOut: string | undefined
      if (!text && result.error && /timeout/i.test(result.error)) {
        // The reply budget went into research (tool calls) and no sentence came out. Do not throw the findings away:
        // one more short turn with every tool closed, so the persona answers from what it has.
        timedOut = result.error
        this.core.emitEphemeral('meeting/turn-wrapup', part.actor, { meeting_id: m.id, turn_id: turnId, reason: result.error }, { kind: 'meeting', id: m.id })
        const wrap = await agent.send(`Time for this turn is up and your tools are closed. Answer now as ${part.display_name} in at most ${m.settings.reply_sentences} sentence(s) from what you already found; if it is not enough, say so in one sentence and name what a worker should look up.`, {
          timeoutMs: this.core.config.meeting.prepWrapupTimeoutMs, onText,
          toolsClosed: 'Tools are closed for this turn: the meeting reply budget is spent. Answer in text now from what you already found.',
        })
        text = (wrap.text || streamed).trim()
        const { error: _dropped, ...wrapRest } = wrap
        result = { ...wrapRest, toolCalls: [...result.toolCalls, ...wrap.toolCalls], usage: { input_tokens: result.usage.input_tokens + wrap.usage.input_tokens, output_tokens: result.usage.output_tokens + wrap.usage.output_tokens, cache_read_tokens: result.usage.cache_read_tokens + wrap.usage.cache_read_tokens, cache_write_tokens: result.usage.cache_write_tokens + wrap.usage.cache_write_tokens }, ...(wrap.error ? { error: wrap.error } : text ? {} : result.error ? { error: result.error } : {}) }
      }
      if (mayPass && floor.declined(text)) {
        // The floor was offered and declined. A "PASS" in the transcript is noise; the audit keeps that it was offered.
        this.core.emitEphemeral('meeting/turn-passed', part.actor, { meeting_id: m.id, turn_id: turnId, round }, { kind: 'meeting', id: m.id })
        this.core.record('meeting/floor-declined', part.actor, { meeting_id: m.id, round, tool_calls: result.toolCalls.map(t => t.name) }, { kind: 'meeting', id: m.id }, result.sessionId)
        return undefined
      }
      if (!text) text = result.error ? `(${part.display_name} could not answer: ${result.error})` : `(${part.display_name} had nothing to add)`
      text = clampSentences(text, m.settings.reply_sentences + 1)
      const turn = this.store.turns.put({ id: turnId, meeting_id: m.id, seq: (this.store.turns.list({ meeting_id: m.id }, { orderBy: 'seq DESC', limit: 1 })[0]?.seq ?? 0) + 1, kind, speaker: part.actor, private: isPrivate, addressed_to: kind === 'crosstalk' ? addressedFrom : 'user', text, agent_session_id: result.sessionId, artefact_ids: [], round, created_at: Date.now() })
      this.core.record('meeting/turn', part.actor, { meeting_id: m.id, turn_id: turn.id, seq: turn.seq, kind, round, text, private: isPrivate, tool_calls: result.toolCalls.map(t => t.name), queued_ms: result.queuedMs ?? null, error: result.error ?? null, ...(timedOut ? { wrapped_up_after: timedOut } : {}) }, { kind: 'meeting', id: m.id }, result.sessionId)
      return turn
      // However the turn ends — a turn, a declined floor, a thrown error — this speaker is no longer owed by the room.
    } finally { this.unmark(m.id, part.actor) }
  }

  /**
   * What the question at hand brings up, beyond the memory the agenda recalled at the start. A meeting drifts — the
   * agenda says "which calls fit our work", four rounds later the room is discussing a licence clause nobody recalled
   * for. Only memories not yet shown to this participant are added, so nothing repeats.
   */
  private async turnRecall(m: Meeting, part: MeetingParticipant, query: string): Promise<string> {
    const actor = this.core.specialists.resolveActor(part.actor, m.project_id)
    if (!actor.instance || !query.trim()) return ''
    const r = await this.core.specialists.recall(actor.instance.id, query.slice(0, 2000), this.core.config.memory.maxPerScope, memoryScope(m))
    const seen = this.shown(m.id, part.actor)
    // Global lessons are unconditional and already in the system prompt; a refresh would only repeat them.
    const fresh = { global: [], instance: r.instance.filter(h => !seen.has(h.item.id)), project: r.project.filter(h => !seen.has(h.item.id)), shared: r.shared.filter(h => !seen.has(h.item.id)) }
    const text = this.core.specialists.renderRecall(fresh, TURN_RECALL_CHARS)
    if (!text) return ''
    this.markShown(seen, text, [...fresh.instance, ...fresh.project, ...fresh.shared])
    return text
  }

  private turnPrompt(m: Meeting, part: MeetingParticipant, userTurn: MeetingTurn, produced: MeetingTurn[], recall = '', opening = false): string {
    const shared = this.publicTurns(m.id)
    const lastMine = [...shared].reverse().find(t => t.speaker === part.actor && t.kind !== 'worker')
    const since = shared.filter(t => t.seq > (lastMine?.seq ?? 0) && t.seq < userTurn.seq && t.kind !== 'system')
    const lines: string[] = []
    const busy = this.core.scheduler.busyInStep(part.actor)
    if (busy) lines.push(`Note: you are currently also working on ${busy.label}. This meeting turn is a short interruption; answer from what you know, do not start work here.`, '')
    if (since.length) lines.push('Since you last spoke:', ...since.map(t => `- ${this.name(m, t.speaker)}: ${t.text}`), '')
    if (produced.length) lines.push('Earlier in this round:', ...produced.map(t => `- ${this.name(m, t.speaker)}: ${t.text}`), '')
    if (recall) lines.push('What you remember about this (not mentioned before in this meeting):', recall, '')
    if (opening) {
      // The opening is where preparation becomes contribution: the Pre-read is in the system prompt, and this turn is
      // what the room actually hears of it — the one point, not a summary of the document.
      lines.push('The meeting opens now. The agenda:', '', userTurn.text.replace(/^Agenda of this meeting:\n+/, ''), '',
        `Open as ${part.display_name}: the ONE point from your pre-read this agenda turns on — a position, a number, a risk — in at most ${m.settings.reply_sentences} sentence(s). Do not summarise your pre-read and do not greet the room. Name a colleague as @handle only if the agenda needs them next.`)
      return lines.join('\n')
    }
    lines.push(`${userTurn.speaker === 'human' ? 'The human' : userTurn.speaker} says: "${userTurn.text}"`, '', `Reply as ${part.display_name} — at most ${m.settings.reply_sentences} sentence(s), one point.`)
    return lines.join('\n')
  }

  private name(m: Meeting, actor: string): string { return (m.participants.find(p => p.actor === actor) ?? m.former_participants?.find(p => p.actor === actor))?.display_name ?? actor }

  private async pickSpeakers(m: Meeting, userTurn: MeetingTurn, round: number): Promise<MeetingParticipant[]> {
    const max = m.settings.max_speakers_per_turn
    const explicit = floor.mentioned(m.participants, userTurn.text, handle)
    if (explicit.length) { this.owed.delete(m.id); return explicit.slice(0, max) }
    if (m.participants.length === 1) return m.participants
    // A colleague the last round addressed without hearing back answers first — the facilitator does not get to
    // forget the question.
    const owed = (this.owed.get(m.id) ?? []).flatMap(a => m.participants.filter(p => p.actor === a))
    this.owed.delete(m.id)
    if (owed.length >= max) return owed.slice(0, max)
    const silence = floor.silence(m.participants, this.publicTurns(m.id), round)
    const recent = this.publicTurns(m.id).slice(-8).map(t => `${this.name(m, t.speaker)}: ${t.text.slice(0, 200)}`).join('\n')
    let picked: MeetingParticipant[] = []
    try {
      const { value } = await this.core.llm.json('utility',
        [`You facilitate a short business meeting. Pick the ${max === 1 ? 'one participant' : `1 to ${max} participants`} who should speak on the human's latest message.`,
          'Prefer the ones whose role owns the question. A colleague who answered the last round may continue when the exchange is unfinished — a direct answer, a correction, a question put to them.',
          'When that exchange has reached its answer, hand the floor on: pick someone who has been silent and whose role has a stake in the agenda, so the room is not one voice.',
          'Return {"speakers": [actor ids], "rationale": "..."}.'].join(' '),
        `Participants (silence = rounds since they last spoke):\n${m.participants.map(p => `- ${p.actor} — ${p.display_name} (${p.role}), silent ${silence.get(p.actor) ?? 0} round(s)`).join('\n')}\n\nAgenda: ${m.agenda_md.slice(0, 800)}\n\nRecent turns:\n${recent}\n\nLatest human message: "${userTurn.text}"`,
        v => FacilitatorPick.parse(v), { attribution: { meeting_id: m.id, actor: 'facilitator' } })
      picked = [...new Set(value.speakers.map(id => m.participants.find(p => p.actor === id || handle(p) === id || p.display_name === id)).filter((p): p is MeetingParticipant => Boolean(p)))].slice(0, max)
    } catch (error) {
      this.ctx.logger.debug('companai facilitator pick failed, round robin: %s', String(error))
    }
    if (!picked.length) {
      const idx = this.roundRobin.get(m.id) ?? 0
      this.roundRobin.set(m.id, idx + 1)
      picked = [m.participants[idx % m.participants.length]!]
    }
    picked = [...owed, ...picked.filter(p => !owed.some(o => o.actor === p.actor))].slice(0, max)
    return floor.balance(m.participants, picked, silence, max)
  }

  private async facilitatorQuestion(m: Meeting, userTurn: MeetingTurn, produced: MeetingTurn[]): Promise<string | undefined> {
    if (!produced.length) return undefined
    try {
      const r = await this.core.llm.text('utility',
        'You facilitate a meeting. Given the human\'s message and the replies, write ONE short question (≤ 25 words) that moves the agenda to the next decision. Output only the question.',
        `Agenda: ${m.agenda_md.slice(0, 600)}\nHuman: ${userTurn.text}\nReplies:\n${produced.map(t => `- ${this.name(m, t.speaker)}: ${t.text}`).join('\n')}`, { maxTokens: 80, attribution: { meeting_id: m.id, actor: 'facilitator' } })
      const q = r.text.trim().split('\n')[0]!.trim()
      return q.length > 3 ? q : undefined
    } catch { return undefined }
  }

  // -- close ------------------------------------------------------------------------------------
  async close(meetingId: string, actor = 'human'): Promise<{ meeting: Meeting; deltas: GuidelineDelta[]; summary_artefact_id?: string; run_id?: string; commitments?: Commitment[] }> {
    return this.locks.run(meetingId, async () => {
      const m = this.meeting(meetingId)
      if (m.status === 'done') return { meeting: m, deltas: this.deltas(meetingId), ...(m.summary_artefact_id ? { summary_artefact_id: m.summary_artefact_id } : {}) }
      this.save({ ...m, status: 'closing' })
      this.disarmPrep(meetingId)
      await this.disposeAgents(meetingId)
      const turns = this.publicTurns(meetingId)
      const transcript = renderTranscript(turns)
      const deltas: GuidelineDelta[] = []
      const known = new Set(this.core.guidelines.active().map(g => g.guideline_id))
      const earlier = new Set(this.deltas(meetingId).map(d => d.content))
      const mk = (kind: DeltaKind, content: string, targets: string[] = [], guidelineId?: string | null) => { if (earlier.has(content)) return; deltas.push({ id: newId('delta'), meeting_id: m.id, kind, title: content.slice(0, 80), content, targets, status: 'proposed', created_at: Date.now(), ...(guidelineId && known.has(guidelineId) ? { guideline_id: guidelineId } : {}) }) }
      for (const d of extractMarkedDeltas(transcript)) mk(d.kind, d.content, m.participants.map(p => p.role))
      let summaryMd = `# ${m.title} — summary\n\n${turns.length} turns, ${m.participants.length} participants.\n\n## Transcript\n\n${transcript}`
      let goalFromMinutes = ''
      if (turns.some(t => t.kind !== 'system')) {
        try {
          const { value } = await this.core.llm.json('utility',
            `You are the minute-taker of a company meeting. From the transcript, produce JSON: {"summary_md": markdown ≤ 300 words, "decisions": [..], "actions": [{"text","owner"}], "guidelines": [{"text": a standing rule the team agreed, "guideline_id": id of the existing guideline it amends or null for a new one, "roles": [roles it applies to, empty = all]}], "adaptations": [{"text": a change to existing practice, "guideline_id", "roles"}], "ideas": [..], "project_goal": what this project is for in one paragraph, as this meeting understands it — concrete enough that someone can tell whether it has been reached; "" if the meeting was not about a project's direction}. Existing guidelines: ${this.core.guidelines.active().map(g => `${g.guideline_id} (${g.title})`).join('; ') || 'none'}. Only include items actually agreed or clearly proposed.`,
            `Agenda:\n${m.agenda_md}\n\nTranscript:\n${transcript.slice(0, 24000)}`, v => Summary.parse(v), { maxTokens: 2000, attribution: { meeting_id: m.id, actor: 'minute-taker' } })
          summaryMd = `# ${m.title} — summary\n\n${value.summary_md}\n\n${value.decisions.length ? `## Decisions\n${value.decisions.map(d => `- ${d}`).join('\n')}\n\n` : ''}${value.actions.length ? `## Actions\n${value.actions.map(a => `- ${a.text}${a.owner ? ` (owner: ${a.owner})` : ''}`).join('\n')}\n\n` : ''}## Transcript\n\n${transcript}`
          const norm = (x: string | { text: string; guideline_id?: string | null | undefined; roles?: string[] | undefined }) => typeof x === 'string' ? { text: x, guideline_id: null, roles: [] as string[] } : { text: x.text, guideline_id: x.guideline_id ?? null, roles: x.roles ?? [] }
          for (const g of value.guidelines.map(norm)) if (!deltas.some(d => d.content === g.text)) mk('guideline', g.text, g.roles.length ? g.roles : m.participants.map(p => p.role), g.guideline_id)
          for (const a of value.adaptations.map(norm)) if (!deltas.some(d => d.content === a.text)) mk('adaptation', a.text, a.roles.length ? a.roles : m.participants.map(p => p.role), a.guideline_id)
          for (const d of value.decisions) mk('decision', d)
          for (const a of value.actions) mk('action', a.owner ? `${a.text} (owner: ${a.owner})` : a.text, a.owner ? [a.owner] : [])
          for (const i of value.ideas) mk('idea', i)
          goalFromMinutes = value.project_goal.trim()
        } catch (error) {
          // The minute-taker is the only thing that turns a transcript into decisions, actions and deltas. When it
          // fails, the meeting looks finished and produced nothing — so the minutes say so and the audit keeps why.
          const why = String(error).slice(0, 400)
          this.ctx.logger.warn('companai meeting summary failed, marker deltas only: %s', why)
          summaryMd = `# ${m.title} — summary\n\n> **These minutes are the transcript only.** The minute-taker could not produce decisions, actions or outcomes: ${why}\n> Nothing was handed on from this meeting. Reopen it and close it again to try once more.\n\n${turns.length} turns, ${m.participants.length} participants.\n\n## Transcript\n\n${transcript}`
          this.core.record('meeting/minutes-degraded', actor, { meeting_id: m.id, error: why, route: this.core.route('utility') }, { kind: 'meeting', id: m.id })
        }
      }
      for (const d of deltas) this.store.deltas.put(d)
      const art = this.core.publishArtefact({ process_id: m.linked_process_id ?? 'meeting', stage_id: m.linked_stage_id ?? m.id, kind: 'markdown', title: `Minutes — ${m.title}`, content: summaryMd, created_by: 'facilitator', meeting_id: m.id, ...(m.project_id ? { project_id: m.project_id } : {}), ...(m.linked_run_id ? { run_id: m.linked_run_id } : {}) })
      const done = this.save({ ...this.meeting(meetingId), status: 'done', summary_artefact_id: art.id, cost_usd: this.store.ledger.sum({ meeting_id: m.id }).cost_usd })
      this.core.record('meeting/done', actor, { meeting_id: m.id, turns: turns.length, deltas: deltas.map(d => ({ id: d.id, kind: d.kind, title: d.title })), summary_artefact_id: art.id, cost_usd: done.cost_usd }, { kind: 'meeting', id: m.id })
      // Guideline outcomes go straight to management: one guideline-change run per target (new guidelines one each); the jury decides, not the human.
      const submitted = this.submitDeltas(done, deltas.filter(d => d.kind === 'guideline' || d.kind === 'adaptation'), art.id)
      this.setGoalFromMinutes(done, goalFromMinutes)
      const started = this.startCommitments(done, deltas, art.id)
      if (started.length) {
        // The minutes say what the company is now doing because of this meeting, not only what was said in it.
        const lines = started.map(c => `- ${c.status === 'started' ? '' : 'NOT STARTED — '}${this.commitmentLine(c)}${c.run_id ? ` (run ${c.run_id})` : ''}${c.error ? ` — ${c.error}` : ''}`)
        this.core.publishArtefact({ process_id: m.linked_process_id ?? 'meeting', stage_id: m.linked_stage_id ?? m.id, kind: 'markdown', title: `Minutes — ${m.title}`, content: `${summaryMd}\n\n## What this meeting started\n${lines.join('\n')}`, created_by: 'facilitator', meeting_id: m.id, revise: art.id, ...(m.project_id ? { project_id: m.project_id } : {}), ...(m.linked_run_id ? { run_id: m.linked_run_id } : {}) })
      }
      const runId = started.find(c => c.kind === 'run' && c.run_id)?.run_id
      return { meeting: this.meeting(meetingId), deltas: submitted.length ? this.deltas(meetingId) : deltas, summary_artefact_id: art.id, commitments: started, ...(runId ? { run_id: runId } : {}) }
    })
  }

  /**
   * Read the project's goal out of a meeting that already happened. The minutes do this on close; this is for the
   * meetings held before they did, and for a room that talked its way to a goal after the minutes were written.
   */
  async deriveGoal(meetingId: string, actor = 'human'): Promise<{ goal: string; project_id?: string }> {
    const m = this.meeting(meetingId)
    if (!m.project_id) throw new ProcessError(`meeting ${meetingId} belongs to no project`, 'BAD_REQUEST')
    const transcript = renderTranscript(this.publicTurns(meetingId))
    if (!transcript.trim()) return { goal: '', project_id: m.project_id }
    const { value } = await this.core.llm.json('utility',
      'You are the minute-taker. From this meeting, write in one paragraph what the project is for: concrete enough that someone can tell whether it has been reached. Produce JSON: {"project_goal": "..."}. Empty string if the meeting says nothing about the project\'s direction.',
      `Agenda:\n${m.agenda_md}\n\nTranscript:\n${transcript.slice(0, 24000)}`,
      v => z.object({ project_goal: z.string().default('') }).parse(v), { maxTokens: 600, attribution: { meeting_id: m.id, actor: 'minute-taker', ...(m.project_id ? { project_id: m.project_id } : {}) } })
    const goal = value.project_goal.trim()
    if (goal) {
      const project = this.store.projects.require(m.project_id)
      this.core.specialists.updateProject(project.id, { goal }, actor)
      this.core.record('project/goal-set', actor, { project_id: project.id, meeting_id: m.id, goal, previous: project.goal ?? null, derived: true }, { kind: 'project', id: project.id })
    }
    return { goal, project_id: m.project_id }
  }

  /**
   * A project's goal, as the meeting that discussed it understood it. Nobody should have to type into a form what a
   * room full of personas just spent an hour agreeing: a project with no goal gets one here, and from then on the
   * company drives it — a meeting about a project's direction is what sets that direction.
   */
  private setGoalFromMinutes(m: Meeting, goal: string): void {
    if (!goal || !m.project_id) return
    const project = this.store.projects.get(m.project_id)
    if (!project) return
    // An existing goal is not overwritten by a passing remark: changing it is the human's call, or a meeting called for it.
    if ((project.goal ?? '').trim() && m.purpose !== 'new_project') return
    if ((project.goal ?? '').trim() === goal) return
    this.core.specialists.updateProject(project.id, { goal }, 'facilitator')
    this.addTurn(this.meeting(m.id), 'system', 'facilitator', `The goal of ${project.display_name} is now: ${goal}`, this.currentRound(m.id))
    this.core.record('project/goal-set', 'facilitator', { project_id: project.id, meeting_id: m.id, goal, previous: project.goal ?? null }, { kind: 'project', id: project.id })
  }

  /**
   * Everything this meeting committed the company to, started — at the latest now. Anything the room agreed as an
   * action with an owner but never put on the record with a tool is committed here too, so the rule holds whatever
   * the personas remembered to call: a meeting ends in work, not in a document.
   */
  private startCommitments(m: Meeting, deltas: GuidelineDelta[], minutesId: string): Commitment[] {
    const owned = deltas.filter(d => d.kind === 'action' && d.targets.length)
    for (const d of owned) {
      const task = d.content.replace(/\s*\(owner:[^)]*\)\s*$/, '').trim()
      const already = this.meeting(m.id).commitments.some(c => c.kind === 'task' && (c.task ?? '').trim() === task)
      if (!already) this.commit(m.id, 'facilitator', { kind: 'task', to: d.targets[0]!, task, rationale: 'agreed as an action in this meeting', staffing: [] })
    }
    const pending = this.meeting(m.id).commitments.filter(c => c.status === 'proposed')
    const settled = pending.map(c => this.startCommitment(this.meeting(m.id), c.id, minutesId))
    if (!this.meeting(m.id).commitments.length) {
      // Nothing to hand on. That is a fact about the meeting, not an absence of news: it is on the record and in the minutes.
      this.core.record('meeting/no-outcome', m.created_by, { meeting_id: m.id, turns: this.publicTurns(m.id).length }, { kind: 'meeting', id: m.id })
    }
    return settled
  }

  /**
   * Reopen a closed or cancelled meeting: fresh participant agents (the old ones were disposed) briefed with the shared
   * transcript so far, status back to live. Earlier minutes stay linked until the next close writes new ones; deltas
   * already handed to management are kept and not resubmitted.
   */
  async reopen(meetingId: string, actor = 'human'): Promise<Meeting> {
    return this.locks.run(meetingId, async () => {
      const m = this.meeting(meetingId)
      if (!['done', 'cancelled'].includes(m.status)) throw new ProcessError(`meeting ${meetingId} is ${m.status}; only closed or cancelled meetings can be reopened`, 'BAD_STATE')
      await this.disposeAgents(meetingId)
      const agents = await this.ensureAgents(m, `This meeting was ${m.status === 'done' ? 'closed' : 'cancelled'} and has been reopened.`)
      const baseline = this.store.ledger.sum({ meeting_id: meetingId }).cost_usd
      const live = this.save({ ...m, status: 'live', ...(m.prep ? { prep: { ...m.prep, live_baseline_usd: baseline } } : {}), participants: m.participants.map(p => ({ ...p, agent_session_id: agents.get(p.actor)?.sessionId ?? p.agent_session_id })) })
      this.addTurn(live, 'system', 'facilitator', `Meeting reopened${m.summary_artefact_id ? '; earlier minutes are kept as an artefact' : ''}. Participants: ${live.participants.map(p => `${p.display_name} (@${handle(p)})`).join(', ')}.`, this.currentRound(meetingId))
      this.core.record('meeting/reopened', actor, { meeting_id: meetingId, from: m.status, sessions: live.participants.map(p => ({ actor: p.actor, session_id: p.agent_session_id })) }, { kind: 'meeting', id: meetingId })
      return live
    })
  }

  async cancel(meetingId: string, actor = 'human', reason = ''): Promise<Meeting> {
    this.disarmPrep(meetingId)
    await this.disposeAgents(meetingId)
    const m = this.save({ ...this.meeting(meetingId), status: 'cancelled' })
    this.core.record('meeting/cancelled', actor, { meeting_id: meetingId, reason }, { kind: 'meeting', id: meetingId })
    return m
  }

  /**
   * Hand guideline/adaptation deltas to management as `guideline-change` runs. Deltas naming the same existing guideline
   * travel together; each new guideline gets its own run. Never silent: every delta records the run it went into.
   */
  private submitDeltas(m: Meeting, deltas: GuidelineDelta[], minutesId: string): GuidelineDelta[] {
    if (!deltas.length) return []
    const groups = new Map<string, GuidelineDelta[]>()
    for (const d of deltas) { const key = d.guideline_id ?? `new:${d.id}`; groups.set(key, [...(groups.get(key) ?? []), d]) }
    const out: GuidelineDelta[] = []
    for (const [key, group] of groups) {
      const target = key.startsWith('new:') ? undefined : key
      const roles = [...new Set(group.flatMap(d => d.targets))]
      const change = group.map(d => `- (${d.kind}) ${d.content}`).join('\n') + (roles.length ? `\n\nApplies to roles: ${roles.join(', ')}.` : '')
      try {
        const run = this.core.guidelines.requestChange({ ...(target ? { guideline_id: target } : {}), requested_by: 'facilitator', rationale: `Agreed in meeting "${m.title}" (${m.id}); minutes: artefact ${minutesId}.`, change, ...(m.project_id ? { project_id: m.project_id } : {}) })
        for (const d of group) out.push(this.store.deltas.put({ ...d, status: 'submitted', run_id: run.id }))
        this.core.record('guideline/delta-submitted', 'facilitator', { meeting_id: m.id, run_id: run.id, guideline_id: target ?? null, delta_ids: group.map(d => d.id) }, { kind: 'meeting', id: m.id })
      } catch (error) {
        this.ctx.logger.warn('companai: could not submit meeting deltas for %s: %o', m.id, error)
        this.core.record('guideline/delta-submit-failed', 'facilitator', { meeting_id: m.id, guideline_id: target ?? null, delta_ids: group.map(d => d.id), error: error instanceof Error ? error.message : String(error) }, { kind: 'meeting', id: m.id })
      }
    }
    return out
  }

  /** Called by the guideline-change run's outcome: mark the deltas that travelled in it. */
  settleDeltas(runId: string, status: 'applied' | 'rejected', actor: string): void {
    for (const d of this.store.deltas.list({ run_id: runId })) {
      this.store.deltas.put({ ...d, status })
      this.core.record(status === 'applied' ? 'guideline/applied' : 'guideline/rejected', actor, { delta_id: d.id, kind: d.kind, content: d.content, meeting_id: d.meeting_id, run_id: runId }, { kind: 'meeting', id: d.meeting_id })
    }
  }

  /** A human veto is still possible before management decided; it withdraws nothing already running. */
  rejectDelta(deltaId: string, actor = 'human'): GuidelineDelta {
    const d = this.store.deltas.put({ ...this.store.deltas.require(deltaId), status: 'rejected' })
    this.core.record('guideline/rejected', actor, { delta_id: d.id }, { kind: 'meeting', id: d.meeting_id })
    return d
  }

  private async disposeAgents(meetingId: string): Promise<void> {
    const agents = this.live.get(meetingId)
    if (!agents) return
    this.live.delete(meetingId)
    await Promise.allSettled([...agents.values()].map(a => a.dispose()))
  }
}

/** Mention handle: the character id, or the role when the character is the auto-created `default`. */
export function handle(p: MeetingParticipant): string {
  const parts = p.actor.split(':')
  const character = parts.length >= 3 ? parts.slice(2).join(':') : undefined
  return character && character !== 'default' ? character : p.role
}

/** A long text cut at the last word boundary before `max`, marked as unfinished. */
function partial(text: string, max: number): string {
  const t = text.trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const stop = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'))
  return `${cut.slice(0, stop > max * 0.6 ? stop : max).trimEnd()}… (unfinished)`
}

/**
 * A meeting's memory scope. `Specialists.recall` keeps a process- or stage-specific memory only when the caller names
 * that process or stage, so a meeting that never named its own linked process silently dropped exactly the memories
 * written about it — the ones a process-change or gate meeting is held to discuss.
 */
function memoryScope(m: Meeting): { process_id?: string; stage_id?: string } {
  return { ...(m.linked_process_id ? { process_id: m.linked_process_id } : {}), ...(m.linked_stage_id ? { stage_id: m.linked_stage_id } : {}) }
}

/**
 * The conversation so far for an agent that joins or rejoins: the most recent turns **whole**, oldest dropped until
 * the text fits `budget`. Clipping every turn to 400 characters instead cut the substantive ones mid-sentence — a
 * rejoining participant read half of what its colleagues had actually said.
 */
export function recentTurnLines(turns: readonly { speaker: string; text: string }[], name: (actor: string) => string, budget: number): { text: string; omitted: number } {
  const line = (t: { speaker: string; text: string }) => `- ${name(t.speaker)}: ${t.text}`
  const kept: { speaker: string; text: string }[] = []
  let used = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const l = line(turns[i]!)
    // Nothing is clipped: an oversized newest turn is kept whole, everything older is dropped instead.
    if (kept.length && used + l.length + 1 > budget) break
    kept.unshift(turns[i]!)
    used += l.length + 1
  }
  return { text: kept.map(line).join('\n'), omitted: turns.length - kept.length }
}

/** Abbreviations (English and German, dots stripped) whose trailing period never ends a sentence. */
const ABBREVIATIONS = new Set(['eg', 'ie', 'etc', 'approx', 'ca', 'cf', 'vs', 'no', 'nos', 'fig', 'figs', 'al', 'incl', 'excl', 'inkl', 'exkl', 'ref', 'vol', 'pp', 'dr', 'prof', 'mr', 'mrs', 'ms', 'st', 'jr', 'sr', 'univ', 'dept', 'est', 'max', 'min', 'sec', 'mio', 'mrd', 'bzw', 'ggf', 'evtl', 'usw', 'zb', 'dh', 'nr', 'abs', 'art', 'bspw', 'sog', 'vgl', 'ua', 'zzgl', 'ggü'])

/**
 * Sentence ends the way a reader sees them: a period only ends a sentence when whitespace (or the end of the text)
 * follows it, the token before it is not an abbreviation or an initial, and what follows starts like a new sentence.
 *
 * Splitting on every period instead cut meeting turns inside the things a funding answer is made of — `26.02.2027`,
 * `https://www.kiras.at/…`, `foerderkompass.at` — so a two-sentence reply lost its deadline and its link.
 */
export function splitSentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  const TERMINATORS = '.!?…'  // `…` is one character, not three dots
  for (let i = 0; i < text.length; i++) {
    if (!TERMINATORS.includes(text[i]!)) continue
    let end = i
    while (end + 1 < text.length && TERMINATORS.includes(text[end + 1]!)) end++      // "...", "?!"
    while (end + 1 < text.length && '"\'”’)]»'.includes(text[end + 1]!)) end++       // closing quote or bracket
    const after = text.slice(end + 1)
    // Inside a token: `26.02`, `www.kiras`, `mail@x.at`. Not an end.
    if (after && !/^\s/.test(after)) { i = end; continue }
    if (text[i] === '.' && end === i) {
      const word = /(\S+)$/.exec(text.slice(start, i))?.[1] ?? ''
      const bare = word.replace(/[^\p{L}\p{N}.]/gu, '').replace(/\./g, '').toLowerCase()
      if (ABBREVIATIONS.has(bare)) { i = end; continue }
      if (/^\p{Lu}$/u.test(word)) { i = end; continue }                              // initial, "J. Grosz"
      if (after.trim() && /^\d{1,3}$/.test(bare)) { i = end; continue }               // list marker or "28. Februar"
    }
    const next = after.trim()
    // A lowercase continuation means the period was not an end after all (an unlisted abbreviation, say).
    if (next && !/^["'(\[«„•\-—*#>`]?[\p{Lu}\p{N}]/u.test(next)) { i = end; continue }
    out.push(text.slice(start, end + 1))
    start = end + 1
  }
  const rest = text.slice(start)
  if (rest.trim()) out.push(rest)
  return out.length ? out : [text]
}

/** Keep at most `max` sentences of a turn; a turn that is already short is returned untouched. */
function clampSentences(text: string, max: number): string {
  const sentences = splitSentences(text)
  if (sentences.length <= max) return text
  return sentences.slice(0, max).join('').trim()
}

/** A meeting's project, its own or the one its linked run belongs to (ADR 0019: an item with no project reaches everyone). */
function projectOfMeeting(core: Companai, m: Meeting): string | undefined {
  return m.project_id ?? (m.linked_run_id ? core.store.runs.get(m.linked_run_id)?.project_id : undefined)
}
