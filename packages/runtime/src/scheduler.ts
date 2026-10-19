/**
 * Scheduler — who works when.
 *
 * - One persona does one thing at a time: steps and message replies of the same persona serialise on a per-actor
 *   lock; different personas run in parallel (bounded by the harness agent pool and `agents.maxParallel`).
 * - A `request` or `handoff` message (from a persona or the human) schedules the addressee: a
 *   `message-reply` job runs a short one-shot agent for that persona with the thread, its memory and the project
 *   context. The persona may **reply**, **decline** (with a reason the requester sees) or **defer** (answer in its
 *   next step, where the message is in its inbox anyway). Every outcome is a message or an audit event.
 * - Unanswered requests are re-scheduled after a restart.
 * - A persona inside a stage answers at most `agents.replyDrainPerGap` messages in one gap between step groups;
 *   the rest are parked and scheduled again at the next gap, or when the stage is over. They are in the step's
 *   inbox either way, so nothing is lost by waiting.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isHumanActor, shortName, type Message } from '@companai/domain'
import type { Job } from '@companai/store'
import type { Companai } from './core.ts'
import type { TurnResult } from './agents.ts'
import { KeyedMutex } from './mutex.ts'

const REPLY_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['reply', 'decline', 'defer'], description: 'reply = you answered with companai_send_message; decline = you will not do this (say why); defer = you will handle it in your next task.' },
    reason: { type: 'string', description: 'For decline/defer: one sentence the requester will read.' },
  },
} as const

/** One more short turn, tools closed, when the reply budget went into reading and no answer came out (as in meetings). */
const REPLY_WRAPUP_TIMEOUT_MS = 90_000

export class Scheduler {
  /** Per-persona lock: a persona never runs two things at once. */
  readonly actorLock = new KeyedMutex()
  /** What a locked persona is doing right now (set inside the lock), so colleagues can be told "busy in step X" instead of waiting. */
  readonly activity = new Map<string, { kind: 'step' | 'reply'; label: string; since: number }>()
  private readonly scheduled = new Set<string>()
  /** actor → how many stages it is currently inside (a persona can own steps in more than one run). */
  private readonly inStage = new Map<string, number>()
  /** actor → messages answered in the current gap. Reset when a step of that persona ends. */
  private readonly drained = new Map<string, number>()
  /** actor → message ids held back by the drain cap, in arrival order. */
  private readonly parked = new Map<string, string[]>()
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  /**
   * A stage takes its personas: while they are inside it, the drain cap applies to them. The returned function
   * gives them back — it releases whatever the cap parked, because the stage no longer needs their attention.
   */
  enterStage(actors: string[]): () => void {
    const taken = [...new Set(actors)]
    for (const a of taken) this.inStage.set(a, (this.inStage.get(a) ?? 0) + 1)
    let left = false
    return () => {
      if (left) return
      left = true
      for (const a of taken) {
        const n = (this.inStage.get(a) ?? 1) - 1
        if (n > 0) this.inStage.set(a, n)
        else { this.inStage.delete(a); this.drained.delete(a); this.release(a) }
      }
    }
  }

  /** A persona started a step: it is Busy, and colleagues are told so rather than kept waiting. */
  beginStep(actor: string, label: string): void {
    this.activity.set(actor, { kind: 'step', label, since: Date.now() })
  }

  /** A persona started answering a colleague. Working, not `Busy`: colleagues are not turned away for a reply. */
  beginReply(actor: string, label: string): void {
    this.activity.set(actor, { kind: 'reply', label, since: Date.now() })
  }

  /** A persona finished answering. The gap is untouched: answering is what a gap is for. */
  endReply(actor: string): void {
    this.activity.delete(actor)
  }

  /**
   * A step ended: a new gap begins, so the drain cap resets and whatever it parked is scheduled again. A persona
   * with steps in two stages at once gets its gap back from either — it has just finished a step either way.
   */
  endStep(actor: string): void {
    this.activity.delete(actor)
    this.drained.delete(actor)
    this.release(actor)
  }

  /** Schedule the messages the cap held back for this persona. */
  private release(actor: string): void {
    const ids = this.parked.get(actor)
    if (!ids?.length) return
    this.parked.delete(actor)
    for (const id of ids) {
      const m = this.store.messages.get(id)
      if (m) this.onMessage(m)
    }
  }

  /** Has this persona already spent its gap answering? Only personas inside a stage have a gap to spend. */
  private capped(actor: string): boolean {
    if (!this.inStage.has(actor)) return false
    return (this.drained.get(actor) ?? 0) >= this.core.config.agents.replyDrainPerGap
  }

  /**
   * Does this message need a persona to act? A person answers in the console, not in a reply job: a request to
   * `human:<operator>` used to start a job for an actor that is no role, which failed with "Unknown role human" and
   * sat in the inbox as an error, once per re-raise.
   */
  needsReply(m: Message): boolean {
    if (!m.to || isHumanActor(m.to) || !m.to.includes(':')) return false
    return m.kind === 'request' || m.kind === 'handoff'
  }

  /** Schedule the addressee of a message; idempotent per message. */
  onMessage(m: Message): Job | undefined {
    if (!this.core.config.collaboration.autoReply || !this.needsReply(m) || this.scheduled.has(m.id)) return undefined
    if (this.store.messages.count({ in_reply_to: m.id }) > 0) return undefined
    // Marked only once the job exists. Marking first meant a refusal — the company draining, say — left the id in
    // `scheduled` for good, and both `onMessage` and `resume` short-circuit on it: the message would never be
    // answered again, not even after the company took work back.
    this.scheduled.add(m.id)
    let started
    try {
      started = this.core.startJob('message-reply', `${shortName(m.to!)} answers ${shortName(m.from)}`, 'scheduler', { project_id: m.project_id, message_id: m.id, actor: m.to, from: m.from, run_id: m.run_id ?? null }, async () => {
      try {
        if (this.capped(m.to!)) {
          this.scheduled.delete(m.id)
          const queue = this.parked.get(m.to!) ?? []
          if (!queue.includes(m.id)) queue.push(m.id)
          this.parked.set(m.to!, queue)
          this.core.record('schedule/reply-parked', 'scheduler', { message_id: m.id, project_id: m.project_id, actor: m.to, from: m.from, answered_in_gap: this.drained.get(m.to!) ?? 0 }, { kind: 'project', id: m.project_id })
          return { action: 'parked', reason: 'the addressee has answered its share of messages in this gap between steps' }
        }
        // The gap is spent when the reply starts, not when it ends: three messages that arrive together must not
        // all pass a cap of two because none of them has finished yet.
        if (this.inStage.has(m.to!)) this.drained.set(m.to!, (this.drained.get(m.to!) ?? 0) + 1)
        const out = await this.reply(m)
        if (out.action === 'failed') this.scheduled.delete(m.id)
        return out
      } catch (error) { this.scheduled.delete(m.id); throw error }
      })
    } catch {
      // The company is not taking work (a drain). Forget that this message was scheduled so it is picked up again
      // once it is, rather than sitting unanswered for the life of the process.
      this.scheduled.delete(m.id)
      return undefined
    }
    const { job } = started
    this.core.record('schedule/reply-queued', 'scheduler', { job_id: job.id, message_id: m.id, project_id: m.project_id, actor: m.to, from: m.from, kind: m.kind }, { kind: 'project', id: m.project_id })
    return job
  }

  /** After a restart: requests nobody answered yet. */
  resume(): number {
    let n = 0
    for (const m of this.store.messages.list({ kind: ['request', 'handoff'] }, { orderBy: 'created_at DESC', limit: 2000 })) if (this.needsReply(m) && this.onMessage(m)) n++
    return n
  }

  private async reply(m: Message): Promise<Record<string, unknown>> {
    const core = this.core
    const actor = core.specialists.resolveActor(m.to!, m.project_id)
    return this.actorLock.run(actor.actor, async waitedMs => {
      this.beginReply(actor.actor, `answering ${shortName(m.from)}`)
      try { return await this.replyLocked(m, actor, waitedMs) } finally { this.endReply(actor.actor) }
    })
  }

  /** What the drain cap is holding back right now: actor → messages parked. */
  parkedCounts(): Record<string, number> {
    return Object.fromEntries([...this.parked].filter(([, ids]) => ids.length).map(([actor, ids]) => [actor, ids.length]))
  }

  /** A persona is in a step (not merely answering): requests to it wait for the step to end. */
  busyInStep(actor: string): { label: string; since: number } | undefined {
    const a = this.activity.get(actor)
    return a?.kind === 'step' ? { label: a.label, since: a.since } : undefined
  }

  private async replyLocked(m: Message, actor: ReturnType<Companai['specialists']['resolveActor']>, waitedMs: number): Promise<Record<string, unknown>> {
    const core = this.core
    const collab = core.collaboration
    {
      const fresh = this.store.messages.get(m.id)
      if (!fresh || this.store.messages.count({ in_reply_to: m.id }) > 0) return { skipped: 'already answered' }
      const thread = this.thread(fresh)
      const recall = actor.instance ? core.specialists.renderRecall(await core.specialists.recall(actor.instance.id, fresh.text, core.config.memory.maxPerScope), core.config.memory.promptChars) : ''
      const run = fresh.run_id ? this.store.runs.get(fresh.run_id) : undefined
      const persona = core.specialists.prompt(actor, [
        { title: 'Situation', text: `A colleague addressed you on project \`${fresh.project_id}\`${run ? ` (run ${run.id}, ${run.process_id} at ${run.current_stage_id ?? 'done'})` : ''}. You are not in a process step right now; this is a short exchange. Answer concretely from what you know and the artefacts you can read, or decline with a reason, or defer to your next task if it needs real work. Do not start large work here — you have no worker to delegate to in this exchange, only your messages and the artefacts you can read.` },
        { title: 'Thread', text: thread },
        ...(recall ? [{ title: 'Your relevant memory', text: recall }] : []),
        ...(core.guidelines.onDemandNote() ? [{ title: 'Guidelines available on demand', text: core.guidelines.onDemandNote() }] : []),
      ], '- Reply in at most five sentences; point at artefact ids. Answer with companai_send_message (in_reply_to = the message id), then finish with companai_submit.', { ...(run ? { process_id: run.process_id } : {}), ...(run?.current_stage_id ? { stage_id: run.current_stage_id } : {}) })
      let answered = false
      const tools: ToolDefinition[] = [
        core.guidelines.readTool(),
        defineTool({
          name: 'companai_send_message',
          description: 'Send your answer to the colleague (or a message to anyone you can reach on the topology).',
          parameters: { to: { type: 'string', required: true }, kind: { type: 'string', enum: ['info', 'finding', 'request', 'answer', 'handoff'], required: true }, text: { type: 'string', required: true }, artefact_ids: { type: 'array', items: { type: 'string' } }, in_reply_to: { type: 'string' } },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) {
            try {
              const sent = collab.send({ project_id: fresh.project_id, from: actor.actor, to: args.to, kind: args.kind as never, text: args.text, artefact_ids: args.artefact_ids ?? [], in_reply_to: args.in_reply_to ?? fresh.id, ...(fresh.run_id ? { run_id: fresh.run_id } : {}) })
              if (args.to === fresh.from) answered = true
              return `sent ${sent.id}`
            } catch (error) { return error instanceof Error ? error.message : String(error) }
          },
        }),
        defineTool({
          name: 'companai_read_artefact',
          description: 'Read an artefact by id in full.',
          parameters: { artefact_id: { type: 'string', required: true } },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) { const a = core.store.artefacts.get(args.artefact_id); return a ? `# ${a.title} [${a.kind}] by ${a.created_by}\n\n${a.content}` : `artefact ${args.artefact_id} not found` },
        }),
        defineTool({
          name: 'companai_read_messages',
          description: 'Your recent messages on this project.',
          parameters: { limit: { type: 'integer' } },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) { const list = collab.visible(fresh.project_id, actor.actor, { limit: args.limit ?? 20 }); collab.markRead(actor.actor, list, 'tool', { message_id: fresh.id }); return list.map(x => `- ${x.id} [${x.kind}] ${x.from}${x.to ? ` → ${x.to}` : ''}: ${x.text}`).join('\n') || 'none' },
        }),
      ]
      // A persistent agent, so a reply that spent its whole budget on reading (a grilling round asks for several design
      // decisions; a local 27B model thinks for minutes) gets one short wrap-up turn with tools closed instead of silence.
      const agent = await core.createPersistentAgent({ label: `reply/${fresh.project_id}/${actor.actor}/${fresh.id}`, persona, route: core.specialists.routeFor(actor, core.route()), allowTools: [], scopedTools: tools, outputSchema: REPLY_SCHEMA as never, priority: core.priorityOf(run) }, { actor: actor.actor, ...(fresh.run_id ? { run_id: fresh.run_id } : {}) })
      let r: TurnResult
      let wrappedUpAfter: string | undefined
      try {
        r = await agent.send(`${shortName(fresh.from)} wrote (${fresh.kind}, message ${fresh.id}):\n\n${fresh.text}${fresh.artefact_ids.length ? `\n\nArtefacts: ${fresh.artefact_ids.join(', ')}` : ''}\n\nDecide: reply now (send it, then submit action=reply), decline (submit action=decline with a reason), or defer to your next task (submit action=defer with a reason).`, { timeoutMs: core.config.collaboration.replyTimeoutMs })
        if (!answered && r.error && /timeout/i.test(r.error) && !r.text.trim()) {
          wrappedUpAfter = r.error
          const wrap = await agent.send('Time for this exchange is up and your tools are closed. Answer now in text from what you already know: one short decision per question (take the recommended answer where you have no objection), or say in one sentence why you decline.', { timeoutMs: REPLY_WRAPUP_TIMEOUT_MS, toolsClosed: 'Tools are closed: the reply budget is spent. Answer in text now from what you already found.' })
          if (wrap.text.trim()) { const { error: _dropped, ...rest } = wrap; r = { ...rest, toolCalls: [...r.toolCalls, ...wrap.toolCalls] } }
        }
      } finally { await agent.dispose().catch(() => undefined) }
      const s = (r.structured ?? {}) as { action?: string; reason?: string }
      const action = answered ? 'reply' : s.action === 'decline' || s.action === 'defer' ? s.action : r.error ? 'failed' : 'reply'
      if (action === 'decline' || action === 'defer') {
        // The requester learns about it through a message in the same thread, never silently.
        collab.send({ project_id: fresh.project_id, from: actor.actor, to: fresh.from, kind: 'answer', text: `${action === 'decline' ? 'Declined' : 'Deferred to my next task'}: ${s.reason ?? 'no reason given'}`, in_reply_to: fresh.id, ...(fresh.run_id ? { run_id: fresh.run_id } : {}) })
      } else if (action === 'reply' && !answered && r.text.trim()) {
        collab.send({ project_id: fresh.project_id, from: actor.actor, to: fresh.from, kind: 'answer', text: r.text.trim().slice(0, 2000), in_reply_to: fresh.id, ...(fresh.run_id ? { run_id: fresh.run_id } : {}) })
      }
      const replyText = answered ? this.store.messages.list({ in_reply_to: fresh.id, from_actor: actor.actor }).map(x => x.text).join('\n\n') : action === 'reply' ? r.text.trim().slice(0, 2000) : undefined
      try { collab.engine?.onForwardOutcome(fresh.id, action as never, replyText, actor.actor, s.reason) } catch (error) { this.ctx.logger.warn('companai forward outcome failed: %o', error) }
      collab.markRead(actor.actor, [fresh], 'tool', { message_id: fresh.id, via_reply_job: true })
      core.record(action === 'failed' ? 'schedule/reply-failed' : action === 'reply' ? 'message/answered' : action === 'decline' ? 'message/declined' : 'message/deferred', actor.actor, { message_id: fresh.id, project_id: fresh.project_id, from: fresh.from, waited_ms: waitedMs, queued_ms: r.queuedMs ?? null, ...(wrappedUpAfter ? { wrapped_up_after: wrappedUpAfter } : {}), reason: s.reason ?? null, error: r.error ?? null, cost_usd: core.store.ledger.sum({ agent_session_id: r.sessionId }).cost_usd }, { kind: 'project', id: fresh.project_id }, r.sessionId)
      return { action, reason: s.reason ?? null, session_id: r.sessionId, waited_ms: waitedMs, queued_ms: r.queuedMs ?? null }
    }
  }

  private thread(m: Message): string {
    const chain: Message[] = []
    let cur: Message | undefined = m
    while (cur && chain.length < 8) { chain.unshift(cur); cur = cur.in_reply_to ? this.store.messages.get(cur.in_reply_to) : undefined }
    const replies = this.store.messages.list({ in_reply_to: m.id })
    return [...chain, ...replies].map(x => `- ${x.id} [${x.kind}] ${shortName(x.from)}${x.to ? ` → ${shortName(x.to)}` : ''}: ${x.text}${x.artefact_ids.length ? ` [artefacts: ${x.artefact_ids.join(', ')}]` : ''}`).join('\n')
  }

  /**
   * Step tool: wait for a reply to a message you sent. The wait ends on a state rather than on a clock — the
   * colleague answered, declined or deferred (all three are messages in the thread), the colleague is busy in a
   * step of their own, or their reply attempt ended without producing one. `timeout_seconds` still bounds it for a
   * persona that would rather not wait.
   */
  awaitReplyTool(): ToolDefinition {
    const store = this.store
    const self = this
    return defineTool({
      name: 'companai_await_reply',
      description: 'Wait for a colleague\'s answer to a message you sent (they are scheduled to answer, decline or defer). Returns at once if the colleague is busy in a step of their own: then continue with other work and read the answer in your next task. Otherwise it waits until they have answered, unless you pass timeout_seconds.',
      parameters: { message_id: { type: 'string', required: true }, timeout_seconds: { type: 'integer', description: 'give up after this long; omit to wait until they have answered' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const bound = args.timeout_seconds !== undefined && args.timeout_seconds > 0
        const deadline = bound ? Date.now() + Math.min(3600, Math.max(5, args.timeout_seconds!)) * 1000 : undefined
        // An unbounded wait needs something other than a clock to end on when nobody is coming: a message nobody was
        // scheduled to answer would otherwise hold the step forever, and a step has no wall clock any more.
        const unscheduledGrace = Date.now() + 60_000
        for (;;) {
          const m = store.messages.get(args.message_id)
          if (!m) return `message ${args.message_id} not found`
          const replies = store.messages.list({ in_reply_to: m.id })
          if (replies.length) return replies.map(x => `- ${x.id} [${x.kind}] ${x.from}: ${x.text}${x.artefact_ids.length ? ` [artefacts: ${x.artefact_ids.join(', ')}]` : ''}`).join('\n')
          const busy = m.to ? self.busyInStep(m.to) : undefined
          if (busy) return `${shortName(m.to!)} is busy (${busy.label}, since ${Math.round((Date.now() - busy.since) / 60_000)} min) and will answer ${m.id} after that task. Do not wait: continue with other work; the answer arrives in your messages.`
          const job = self.replyJobFor(m.id)
          if (job && (job.status === 'done' || job.status === 'failed')) return `${shortName(m.to ?? 'your colleague')} produced no answer to ${m.id} (their reply ${job.status === 'failed' ? `failed: ${job.error ?? 'unknown error'}` : 'ended without one'}); continue with what you have.`
          if (!job && Date.now() > unscheduledGrace) return `nobody is scheduled to answer ${m.id}; continue and check your messages in your next task`
          if (deadline !== undefined && Date.now() > deadline) return `no answer yet to ${m.id}; continue and check your messages in your next task`
          await new Promise(r => setTimeout(r, 1500))
        }
      },
    })
  }

  /** The reply job for one message, if the scheduler made one. */
  private replyJobFor(messageId: string): Job | undefined {
    return this.store.jobs.list({ kind: 'message-reply' }, { orderBy: 'created_at DESC' }).find(j => j.ref.message_id === messageId)
  }
}
