/**
 * Collaboration engine — message topology, messaging along it, topology change requests with a two-role gate,
 * and short specialised workers a step owner can spawn.
 *
 * - `ensureTopology` runs when a project's first run is created: every persona the process needs is instantiated,
 *   then the management persona proposes channels (utility model) — fallback is a deterministic hub-and-spoke.
 * - `send` delivers only along a shared channel; a message without a channel is blocked and audited.
 * - Messages reach the addressee in its next step prompt (inbox digest) and through `companai_read_messages`
 *   while a step is running; nothing is delivered silently.
 * - `requestChange` files a new channel set; the management and the budget persona vote (utility model, persona
 *   prompt); both approvals apply it as a new topology version. The human can decide any pending request.
 * - `spawnWorker` runs a focused one-shot agent for a step owner (same persona, narrow brief) so the owner keeps its
 *   own context small; `awaitWorker` blocks the owner's tool call until the worker is done.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  Channel, TOPOLOGY_GATE_ROLES, channelsFor, fallbackTopology, newId, reachable, renderTopology, routeBetween, shortName,
  type Message, type MessageKind, type Process, type ProcessRun, type Topology, type TopologyChangeRequest, type Vote,
} from '@companai/domain'
import type { Job } from '@companai/store'
import type { Companai } from './core.ts'
import { ProcessError } from './engine.ts'
import { KeyedMutex } from './mutex.ts'

const Proposal = z.object({
  channels: z.array(z.object({ name: z.string(), kind: z.enum(['pair', 'group', 'report', 'broadcast']), members: z.array(z.string()).min(1), purpose: z.string().default('') })),
  rationale: z.string(),
})
const VoteJson = z.object({ outcome: z.enum(['approved', 'rejected']), reason: z.string() })

const WORKER_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary'],
  properties: { summary: { type: 'string', description: 'What you found, in ≤ 200 words, with the concrete numbers/facts the owner needs.' }, artefact_ids: { type: 'array', items: { type: 'string' } } },
} as const

export class Collaboration {
  private readonly locks = new KeyedMutex()
  private readonly initialising = new Map<string, Promise<Topology>>()
  constructor(private readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  // -- topology --------------------------------------------------------------------------------
  topology(projectId: string): Topology | undefined {
    return this.store.topologies.list({ project_id: projectId, active: 1 }, { orderBy: 'version DESC', limit: 1 })[0]
  }
  versions(projectId: string): Topology[] { return this.store.topologies.list({ project_id: projectId }, { orderBy: 'version ASC' }) }

  /** Persona instances the process will need on this project (stage owners and step roles), created on demand. */
  processMembers(proc: Process, projectId: string): string[] {
    const roles = new Set<string>(['management'])
    for (const st of proc.stages) { roles.add(st.owner); for (const step of st.steps) if (step.agent_role) roles.add(step.agent_role) }
    const known = new Set(this.core.specialists.listRoles().map(r => r.role))
    return [...roles].filter(r => known.has(r)).map(r => this.core.specialists.resolveActor(r, projectId).actor)
  }

  /** Idempotent: returns the active topology, proposing one first if the project has none. */
  ensureTopology(projectId: string, proc?: Process, run?: ProcessRun): Promise<Topology> {
    const existing = this.topology(projectId)
    if (existing) return Promise.resolve(existing)
    let pending = this.initialising.get(projectId)
    if (!pending) {
      pending = this.locks.run(`topology:${projectId}`, () => this.propose(projectId, proc, run)).finally(() => this.initialising.delete(projectId))
      this.initialising.set(projectId, pending)
    }
    return pending
  }

  private async propose(projectId: string, proc?: Process, run?: ProcessRun): Promise<Topology> {
    const again = this.topology(projectId)
    if (again) return again
    const members = [...new Set([...(proc ? this.processMembers(proc, projectId) : []), ...this.core.specialists.listInstances({ project_id: projectId }).map(i => i.id)])]
    const management = members.find(m => m.startsWith('management:')) ?? this.core.specialists.resolveActor('management', projectId).actor
    if (!members.includes(management)) members.push(management)
    const mgmt = this.core.specialists.resolveActor(management, projectId)
    let channels: Channel[] = fallbackTopology(members, management)
    let rationale = 'hub-and-spoke default: every specialist reports to management, one working group, all hands with the human'
    let source: Topology['source'] = 'fallback'
    let proposalError: string | null = null
    try {
      const persona = this.core.specialists.prompt(mgmt, [{ title: 'Task', text: 'Design the message topology for a new project team.' }])
      const { value } = await this.core.llm.json(this.core.route('utility'), persona + `\n\nReturn JSON {"channels":[{"name","kind":"pair|group|report|broadcast","members":[persona ids],"purpose"}],"rationale"}. Rules: every member must appear in at least one channel; every specialist needs a report line to management; use pair channels where two roles must hand work over (e.g. scientific → engineering), a group for the working team, one broadcast that includes "human". Keep it minimal: as few channels as the process needs. Use the exact persona ids given.`,
        `Project: ${projectId}\nTeam (persona ids):\n${members.map(m => `- ${m} — ${this.core.specialists.role(m.split(':')[0]!).display_name}`).join('\n')}\n\n${proc ? `Process: ${proc.id} — stages in order:\n${proc.stages.map(s => `- ${s.id} (owner ${s.owner}${s.steps.length ? `; steps by ${[...new Set(s.steps.map(st => st.agent_role ?? s.owner))].join(', ')}` : ''})`).join('\n')}` : 'No process yet.'}\n${run ? `Run brief: ${String(run.run_context.topic ?? run.run_context.goal ?? '').slice(0, 600)}` : ''}`,
        v => Proposal.parse(v), { maxTokens: 1500 })
      const valid = value.channels.filter(c => c.members.every(m => m === 'human' || members.includes(m)) && c.members.length >= (c.kind === 'pair' ? 2 : 1))
      if (valid.length) {
        channels = valid.map((c, i) => ({ id: `ch-${i + 1}-${c.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`, name: c.name, kind: c.kind, members: [...new Set(c.members)], purpose: c.purpose, cross_project: c.members.some(m => m !== 'human' && m.split(':')[1] !== projectId) }))
        // guarantee the invariants the gate relies on
        for (const w of members) if (w !== management && !channels.some(c => c.members.includes(w) && c.members.includes(management))) channels.push({ id: `report-${w.replace(/[^a-z0-9]+/gi, '-')}`, name: `${shortName(w)} → management`, kind: 'report', members: [w, management], purpose: 'progress, blockers, escalation', cross_project: false })
        if (!channels.some(c => c.members.includes('human'))) channels.push({ id: 'all-hands', name: 'all hands', kind: 'broadcast', members: [...members, 'human'], purpose: 'announcements to everyone including the human', cross_project: false })
        rationale = value.rationale
        source = 'proposed'
      }
    } catch (error) { proposalError = error instanceof Error ? error.message : String(error); this.ctx.logger.warn('companai topology proposal failed, using fallback: %s', proposalError) }
    if (proposalError) rationale += ` (management's proposal failed: ${proposalError.slice(0, 200)})`
    const t = this.store.topologies.put({ id: newId('top'), project_id: projectId, version: 1, channels, rationale, created_by: management, source, active: true, created_at: Date.now() })
    this.core.record('topology/initialized', management, { project_id: projectId, topology_id: t.id, version: 1, source, rationale, proposal_error: proposalError, members, channels: channels.map(c => ({ id: c.id, name: c.name, kind: c.kind, members: c.members })), run_id: run?.id ?? null }, { kind: 'project', id: projectId })
    return t
  }

  /** Human edits the topology directly (audited, new version). */
  set(projectId: string, channels: Channel[], actor: string, rationale: string): Topology {
    return this.activate(projectId, channels, actor, rationale, 'human')
  }

  private activate(projectId: string, channels: Channel[], createdBy: string, rationale: string, source: Topology['source'], requestId?: string): Topology {
    const parsed = channels.map(c => Channel.parse(c))
    const prev = this.topology(projectId)
    const version = (prev?.version ?? 0) + 1
    const t = this.store.transaction(() => {
      if (prev) this.store.topologies.put({ ...prev, active: false })
      return this.store.topologies.put({ id: newId('top'), project_id: projectId, version, channels: parsed, rationale, created_by: createdBy, source, active: true, created_at: Date.now() })
    })
    this.core.record('topology/changed', createdBy, { project_id: projectId, topology_id: t.id, version, source, rationale, request_id: requestId ?? null, channels: parsed.map(c => ({ id: c.id, name: c.name, kind: c.kind, members: c.members })), previous_version: prev?.version ?? null }, { kind: 'project', id: projectId })
    return t
  }

  // -- messaging --------------------------------------------------------------------------------
  /** Colleagues `actor` may message, with the channel to use. */
  contacts(projectId: string, actor: string): { actor: string; display_name: string; via: string }[] {
    const t = this.topology(projectId)
    if (!t) return []
    return reachable(t, actor).map(a => ({ actor: a, display_name: a === 'human' ? 'the human' : this.core.specialists.getInstance(a)?.display_name ?? shortName(a), via: routeBetween(t, actor, a)!.name }))
  }

  send(input: { project_id: string; from: string; to?: string; channel_id?: string; kind?: MessageKind; text: string; artefact_ids?: string[]; in_reply_to?: string; run_id?: string; stage_id?: string; step_run_id?: string }): Message {
    const t = this.topology(input.project_id)
    if (!t) throw new ProcessError(`project ${input.project_id} has no message topology yet`, 'BAD_STATE')
    let channel: Channel | undefined
    if (input.channel_id) channel = t.channels.find(c => c.id === input.channel_id || c.name === input.channel_id)
    else if (input.to) channel = routeBetween(t, input.from, input.to)
    const allowed = channel && channel.members.includes(input.from) && (!input.to || channel.members.includes(input.to)) && (input.from === 'human' || true)
    if (!channel || !allowed) {
      this.core.record('message/blocked', input.from, { project_id: input.project_id, to: input.to ?? null, channel_id: input.channel_id ?? null, kind: input.kind ?? 'info', text: input.text.slice(0, 300), reason: channel ? 'sender or addressee not in channel' : 'no shared channel', run_id: input.run_id ?? null }, { kind: 'project', id: input.project_id })
      const hint = this.contacts(input.project_id, input.from).map(c => `${c.actor} via "${c.via}"`).join(', ')
      throw new ProcessError(`${input.from} cannot reach ${input.to ?? input.channel_id ?? 'that channel'}: no shared channel in topology v${t.version}. You can reach: ${hint || 'nobody'}. File a topology change request if this link is needed.`, 'NOT_ALLOWED')
    }
    const msg = this.store.messages.put({
      id: newId('msg'), project_id: input.project_id, channel_id: channel.id, from: input.from, kind: input.kind ?? 'info', text: input.text, artefact_ids: input.artefact_ids ?? [], read_by: [input.from], created_at: Date.now(),
      ...(input.to ? { to: input.to } : {}), ...(input.in_reply_to ? { in_reply_to: input.in_reply_to } : {}), ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.stage_id ? { stage_id: input.stage_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}),
    })
    this.core.record('message/sent', input.from, { message_id: msg.id, project_id: msg.project_id, channel_id: channel.id, channel: channel.name, to: msg.to ?? null, kind: msg.kind, text: msg.text, artefact_ids: msg.artefact_ids, in_reply_to: msg.in_reply_to ?? null, run_id: msg.run_id ?? null, step_run_id: msg.step_run_id ?? null, recipients: channel.members.filter(m => m !== input.from) }, { kind: 'project', id: input.project_id })
    return msg
  }

  /** Messages visible to `actor` (channels it belongs to), newest last. */
  visible(projectId: string, actor: string, opts: { unreadOnly?: boolean; limit?: number; channel_id?: string } = {}): Message[] {
    const t = this.topology(projectId)
    if (!t) return []
    const mine = new Set(channelsFor(t, actor).map(c => c.id))
    return this.store.messages.list({ project_id: projectId, ...(opts.channel_id ? { channel_id: opts.channel_id } : {}) }, { orderBy: 'created_at ASC' })
      .filter(m => mine.has(m.channel_id) && (!opts.unreadOnly || (m.from !== actor && !m.read_by.includes(actor))) && (!m.to || m.to === actor || m.from === actor || t.channels.find(c => c.id === m.channel_id)!.kind !== 'pair'))
      .slice(-(opts.limit ?? 50))
  }

  /** Mark messages delivered to an actor (delivery is itself audited so nobody can claim not to have seen a message). */
  markRead(actor: string, messages: Message[], via: 'prompt' | 'tool', context: Record<string, unknown> = {}): void {
    const fresh = messages.filter(m => !m.read_by.includes(actor))
    if (!fresh.length) return
    for (const m of fresh) this.store.messages.put({ ...m, read_by: [...m.read_by, actor] })
    this.core.record('message/delivered', actor, { message_ids: fresh.map(m => m.id), via, ...context }, { kind: 'project', id: fresh[0]!.project_id })
  }

  /** Inbox digest for a step prompt; marks the messages as delivered. */
  inboxDigest(projectId: string, actor: string, context: Record<string, unknown>): string {
    const unread = this.visible(projectId, actor, { unreadOnly: true, limit: 20 })
    const t = this.topology(projectId)
    const lines: string[] = []
    if (t) {
      const contacts = this.contacts(projectId, actor)
      lines.push(`## Colleagues you can message (topology v${t.version}; use companai_send_message)`, contacts.length ? contacts.map(c => `- \`${c.actor}\` ${c.display_name} — via "${c.via}"`).join('\n') : '- nobody: file a topology change request if you need a link', '')
    }
    if (unread.length) {
      lines.push('## Messages for you (unread)', ...unread.map(m => `- [${m.kind}] from ${shortName(m.from)}${m.to ? ` to ${shortName(m.to)}` : ''} (${m.id}): ${m.text.slice(0, 600)}${m.artefact_ids.length ? ` [artefacts: ${m.artefact_ids.join(', ')}]` : ''}`), '')
      this.markRead(actor, unread, 'prompt', context)
    }
    return lines.join('\n')
  }

  messages(projectId: string, opts: { channel_id?: string; run_id?: string; limit?: number } = {}): Message[] {
    return this.store.messages.list({ project_id: projectId, ...(opts.channel_id ? { channel_id: opts.channel_id } : {}), ...(opts.run_id ? { run_id: opts.run_id } : {}) }, { orderBy: 'created_at DESC', limit: opts.limit ?? 200 }).reverse()
  }

  // -- topology change requests ------------------------------------------------------------------
  /** File a change; the management and budget personas vote in the background. */
  requestChange(input: { project_id: string; requested_by: string; rationale: string; channels: Channel[]; run_id?: string }): { request: TopologyChangeRequest; done: Promise<TopologyChangeRequest> } {
    const t = this.topology(input.project_id)
    const channels = input.channels.map(c => Channel.parse(c))
    if (!channels.length) throw new ProcessError('a topology needs at least one channel', 'BAD_REQUEST')
    const now = Date.now()
    const rec = this.store.topologyRequests.put({ id: newId('tcr'), project_id: input.project_id, base_version: t?.version ?? 0, requested_by: input.requested_by, rationale: input.rationale, channels, status: 'pending', votes: {}, created_at: now, updated_at: now, ...(input.run_id ? { run_id: input.run_id } : {}) })
    this.core.record('topology/change-requested', input.requested_by, { request_id: rec.id, project_id: rec.project_id, base_version: rec.base_version, rationale: rec.rationale, channels: channels.map(c => ({ id: c.id, name: c.name, kind: c.kind, members: c.members })), run_id: input.run_id ?? null, gate: TOPOLOGY_GATE_ROLES }, { kind: 'project', id: rec.project_id })
    const done = this.locks.run(`tcr:${rec.id}`, () => this.collectVotes(rec.id)).catch(error => { this.ctx.logger.warn('companai topology vote failed: %o', error); return this.store.topologyRequests.require(rec.id) })
    return { request: rec, done }
  }

  private async collectVotes(requestId: string): Promise<TopologyChangeRequest> {
    let rec = this.store.topologyRequests.require(requestId)
    const current = this.topology(rec.project_id)
    for (const role of TOPOLOGY_GATE_ROLES) {
      rec = this.store.topologyRequests.require(requestId)
      if (rec.status !== 'pending' || rec.votes[role]) continue
      const voter = this.core.specialists.resolveActor(role, rec.project_id)
      if (voter.actor === rec.requested_by) { this.vote(requestId, role, { outcome: 'approved', reason: 'requester; abstains in favour (the other gate role still decides)', by: voter.actor, at: Date.now() }); continue }
      let v: Vote = { outcome: 'rejected', reason: 'no vote could be obtained', by: voter.actor, at: Date.now() }
      try {
        const persona = this.core.specialists.prompt(voter, [{ title: 'Gate', text: role === 'budget' ? 'You gate topology changes for cost: more channels mean more messages, more context per step and more spend. Approve only when the link is needed for the work.' : 'You gate topology changes for organisational fit: does the new link serve the process, does it keep reporting lines and avoid noise?' }])
        const msgCount = this.store.messages.list({ project_id: rec.project_id }).length
        const { value } = await this.core.llm.json(this.core.route('utility'), persona + '\n\nReturn JSON {"outcome":"approved|rejected","reason":"one or two sentences"}.',
          `Requested by: ${rec.requested_by}\nRationale: ${rec.rationale}\n\nCurrent topology v${current?.version ?? 0}:\n${current ? renderTopology(current) : '(none)'}\n\nProposed topology:\n${renderTopology({ ...(current ?? { id: '', project_id: rec.project_id, version: 0, rationale: '', created_by: '', source: 'human', active: true, created_at: 0 }), channels: rec.channels })}\n\nMessages exchanged on this project so far: ${msgCount}.`,
          x => VoteJson.parse(x), { maxTokens: 400 })
        v = { ...value, by: voter.actor, at: Date.now() }
      } catch (error) { v = { ...v, reason: `no vote could be obtained: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }; this.ctx.logger.warn('companai topology vote (%s) failed: %s', role, String(error)) }
      this.vote(requestId, role, v)
    }
    return this.store.topologyRequests.require(requestId)
  }

  /** Record a gate vote; settle the request when the outcome is known. */
  vote(requestId: string, role: string, v: Vote): TopologyChangeRequest {
    let rec = this.store.topologyRequests.require(requestId)
    if (rec.status !== 'pending') return rec
    rec = this.store.topologyRequests.put({ ...rec, votes: { ...rec.votes, [role]: v }, updated_at: Date.now() })
    this.core.record('topology/vote', v.by, { request_id: rec.id, project_id: rec.project_id, role, outcome: v.outcome, reason: v.reason }, { kind: 'project', id: rec.project_id })
    if (v.outcome === 'rejected') return this.settle(rec, 'rejected', v.by, `${role} rejected: ${v.reason}`)
    if (TOPOLOGY_GATE_ROLES.every(r => rec.votes[r]?.outcome === 'approved')) return this.settle(rec, 'approved', `${TOPOLOGY_GATE_ROLES.join('+')}`, 'both gate roles approved')
    return rec
  }

  /** Human override on a pending request. */
  decide(requestId: string, outcome: 'approved' | 'rejected', decidedBy: string, reason: string): TopologyChangeRequest {
    const rec = this.store.topologyRequests.require(requestId)
    if (rec.status !== 'pending') throw new ProcessError(`request ${requestId} is ${rec.status}`, 'ALREADY_DECIDED')
    return this.settle(rec, outcome, decidedBy, reason)
  }

  private settle(rec: TopologyChangeRequest, outcome: 'approved' | 'rejected', by: string, reason: string): TopologyChangeRequest {
    let next = this.store.topologyRequests.put({ ...rec, status: outcome, decided_by: by, decision_reason: reason, updated_at: Date.now() })
    if (outcome === 'approved') {
      const t = this.activate(rec.project_id, rec.channels, by, `${rec.rationale} (request ${rec.id}, ${reason})`, 'change_request', rec.id)
      next = this.store.topologyRequests.put({ ...next, status: 'applied', applied_version: t.version })
    }
    this.core.record(outcome === 'approved' ? 'topology/change-approved' : 'topology/change-rejected', by, { request_id: rec.id, project_id: rec.project_id, reason, votes: rec.votes, applied_version: next.applied_version ?? null }, { kind: 'project', id: rec.project_id })
    return next
  }

  requests(filter: { project_id?: string; status?: string } = {}): TopologyChangeRequest[] {
    return this.store.topologyRequests.list({ ...(filter.project_id ? { project_id: filter.project_id } : {}), ...(filter.status ? { status: filter.status } : {}) }, { orderBy: 'created_at DESC' })
  }
  pending(): TopologyChangeRequest[] { return this.requests({ status: 'pending' }) }

  // -- workers -----------------------------------------------------------------------------------
  /**
   * A short, specialised sub-agent for the step owner: same persona, one narrow brief, its own context. It may publish
   * artefacts (attributed to the owner's step) and returns a summary. The owner stays responsible for the step.
   */
  spawnWorker(input: { actor: string; run: ProcessRun; stage_id: string; step_id: string; step_run_id: string; stage_run_id: string; process_id: string; process_version: string; title: string; brief: string; expected: string; allowTools: string[] }): Job {
    const core = this.core
    const a = core.specialists.resolveActor(input.actor, input.run.project_id)
    const published: string[] = []
    const { job } = core.startJob('step-worker', input.title.slice(0, 100), input.actor, { run_id: input.run.id, stage_id: input.stage_id, step_id: input.step_id, step_run_id: input.step_run_id, actor: input.actor, brief: input.brief.slice(0, 2000) }, async job => {
      const persona = core.specialists.prompt(a, [{ title: 'Assignment', text: `You are a focused worker spawned by your own persona for ONE narrow sub-task of step "${input.step_id}" in stage "${input.stage_id}". Do only this; do not widen scope. Expected result: ${input.expected}` }])
      const r = await core.runAgent(
        { label: `worker/${input.run.id}/${input.step_id}/${job.id}`, persona, route: core.specialists.routeFor(a, core.route()), allowTools: input.allowTools, outputSchema: WORKER_SCHEMA as never, scopedTools: this.workerTools(input, published) },
        `# Sub-task: ${input.title}\n\n${input.brief}\n\nFinish by calling companai_submit with a summary (and artefact ids if you published any).`,
        { run_id: input.run.id, stage_id: input.stage_id, stage_run_id: input.stage_run_id, step_run_id: input.step_run_id, actor: input.actor },
        { timeoutMs: core.config.agents.stepTimeoutMs })
      const s = r.structured as { summary?: string; artefact_ids?: string[] } | undefined
      const ids = [...new Set([...published, ...(s?.artefact_ids ?? []).filter(id => core.store.artefacts.has(id))])]
      const summary = s?.summary ?? r.text.slice(0, 1500)
      core.record(r.error ? 'worker/failed' : 'worker/done', input.actor, { job_id: job.id, run_id: input.run.id, step_run_id: input.step_run_id, title: input.title, summary, artefact_ids: ids, cost_usd: core.store.ledger.sum({ agent_session_id: r.sessionId }).cost_usd, error: r.error ?? null }, { kind: 'run', id: input.run.id }, r.sessionId)
      if (r.error) throw new Error(r.error)
      return { summary, artefact_ids: ids, session_id: r.sessionId }
    })
    this.core.record('worker/spawned', input.actor, { job_id: job.id, run_id: input.run.id, stage_id: input.stage_id, step_id: input.step_id, step_run_id: input.step_run_id, title: input.title, brief: input.brief.slice(0, 1000), expected: input.expected }, { kind: 'run', id: input.run.id })
    return job
  }

  private workerTools(input: { actor: string; run: ProcessRun; stage_id: string; step_id: string; process_id: string; process_version: string }, published: string[]) {
    const core = this.core
    return [
      defineTool({
        name: 'companai_publish_artefact',
        description: 'Publish a human-readable artefact (markdown report, table, mermaid, json). Returns the artefact id. Your owner will link it.',
        parameters: { kind: { type: 'string', enum: ['markdown', 'table', 'mermaid', 'json', 'text', 'html'], required: true }, title: { type: 'string', required: true }, content: { type: 'string', required: true }, lineage: { type: 'array', items: { type: 'string' } } },
        output: { schema: { type: 'object', additionalProperties: false, properties: { artefact_id: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: `Published artefact ${v.artefact_id}.` }] },
        async execute(args) {
          const art = core.publishArtefact({ process_id: input.process_id, process_version: input.process_version, stage_id: input.stage_id, step_id: input.step_id, run_id: input.run.id, kind: args.kind as never, title: args.title, content: args.content, created_by: input.actor, participants: [], lineage: args.lineage ?? [], ...(input.run.project_id ? { project_id: input.run.project_id } : {}) })
          published.push(art.id)
          return { artefact_id: art.id }
        },
      }),
      defineTool({
        name: 'companai_read_artefact',
        description: 'Read an artefact by id in full.',
        parameters: { artefact_id: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) { const a = core.store.artefacts.get(args.artefact_id); return a ? `# ${a.title} [${a.kind}]\n\n${a.content}` : `artefact ${args.artefact_id} not found` },
      }),
    ]
  }

  /** Wait for a worker (bounded) and return what it produced. */
  async awaitWorker(jobId: string, timeoutMs: number): Promise<Job> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const j = this.store.jobs.require(jobId)
      if (j.status === 'done' || j.status === 'failed') return j
      if (Date.now() > deadline) return j
      await new Promise(r => setTimeout(r, 1000))
    }
  }

  workers(runId: string): Job[] { return this.store.jobs.list({ kind: 'step-worker' }, { orderBy: 'created_at ASC' }).filter(j => j.ref.run_id === runId) }
}
