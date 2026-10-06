/**
 * Collaboration engine — message topology, messaging along it, and short specialised workers a step owner can spawn.
 *
 * The topology itself is produced by company processes, not by this engine:
 * - `project-start` (management proposes with `companai_propose_topology`, the chairman gates, effect `apply_topology`),
 * - `topology-change` (a worker, management or the human requests; budget assesses; management + budget jury; same effect).
 * Runs of project processes wait (`waiting_project_start`) until the project has an active topology.
 *
 * - `send` delivers only along a shared channel; a message without a channel is blocked and audited.
 * - Messages reach the addressee in its next step prompt (inbox digest) and through `companai_read_messages`.
 * - `spawnWorker` runs a focused one-shot agent for a step owner (same persona, narrow brief); `awaitWorker` waits.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  Channel, channelsFor, fallbackTopology, isHumanActor, newId, reachable, renderTopology, routeBetween, shortName,
  type Message, type MessageKind, type Process, type ProcessRun, type Topology,
} from '@companai/domain'
import type { Job } from '@companai/store'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { ProcessError } from './engine.ts'
import { digestTool, publishArtefactTool, readArtefactTool, runWorker } from './worker.ts'
import * as runctx from './runcontext.ts'

export class Collaboration {
  /** Set by createCompanai once the engine exists (runs of company processes are created through it). */
  engine!: ProcessEngine
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  // -- topology --------------------------------------------------------------------------------
  topology(projectId: string): Topology | undefined {
    return this.store.topologies.list({ project_id: projectId, active: 1 }, { orderBy: 'version DESC', limit: 1 })[0]
  }
  versions(projectId: string): Topology[] { return this.store.topologies.list({ project_id: projectId }, { orderBy: 'version ASC' }) }

  /** The topology someone decided on (project-start gate, change gate, the human) — a default one does not count. */
  approved(projectId: string): Topology | undefined {
    const t = this.topology(projectId)
    return t && t.source !== 'default' ? t : undefined
  }

  /**
   * Every project with personas has a topology: until project-start (or a change gate) decides one, the default applies —
   * report lines to management, a working group of the specialists, all hands with the human. It grows with the team
   * (a new persona gets its lines on the next call) and is replaced, not edited, by the first approved version. Without
   * it a Leitprojekt (no project-start) or a project still in planning had no channels: no message could be sent and the
   * communication graph stayed empty.
   */
  ensureTopology(projectId: string): Topology | undefined {
    const current = this.topology(projectId)
    const members = this.core.specialists.listInstances({ project_id: projectId }).map(i => i.id)
    if (current && current.source !== 'default') return this.joinLate(projectId, current, members)
    if (!members.length) return current
    const hub = members.find(m => this.core.specialists.hasCapability(m, 'topology_core'))
    const channels = fallbackTopology(members, hub)
    if (current && sameChannels(current.channels, channels)) return current
    return this.apply(projectId, channels, 'system', current ? 'Default topology grown with the team.' : 'Default topology until project-start or a topology change decides one: report lines to management, working group, all hands.', 'default')
  }

  /**
   * A persona created after the topology was decided (a role a later process needs, e.g. the software engineer for an
   * implementation step) is in no channel and could reach nobody — not even the colleague who assigned its task. It gets
   * the default lines as a new version (source `joined`, audited `topology/changed`): a report line to the hub, a seat in
   * the working group and in every broadcast. A later decided topology replaces this as any other.
   */
  private joinLate(projectId: string, t: Topology, members: string[]): Topology {
    const newcomers = members.filter(m => !t.channels.some(c => c.members.includes(m)))
    if (!newcomers.length) return t
    const hub = members.find(m => this.core.specialists.hasCapability(m, 'topology_core'))
    const channels: Channel[] = t.channels.map(c => ({ ...c, members: [...c.members] }))
    for (const w of newcomers) {
      if (hub && hub !== w && !channels.some(c => c.kind === 'report' && c.members.includes(w) && c.members.includes(hub))) channels.push({ id: `report-${w.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, name: `${shortName(w)} → management`, kind: 'report', members: [w, hub], purpose: 'progress, blockers, escalation', cross_project: false })
      for (const c of channels) if ((c.kind === 'broadcast' || c.id === 'working-group') && !c.members.includes(w)) c.members.push(w)
    }
    return this.apply(projectId, channels, 'system', `${newcomers.map(shortName).join(', ')} joined the team after topology v${t.version} was decided: report line to management, working group, broadcasts.`, 'joined')
  }

  /** Persona instances the process needs on this project (stage owners and step roles), created on demand. */
  processMembers(proc: Process, projectId: string): string[] {
    const roles = new Set<string>(this.core.specialists.rolesWith('topology_core'))
    for (const st of proc.stages) { roles.add(st.owner); for (const step of st.steps) if (step.agent_role && !step.agent_role.includes(':')) roles.add(step.agent_role) }
    const known = new Set(this.core.specialists.listRoles().map(r => r.role))
    return [...roles].filter(r => known.has(r)).map(r => this.core.specialists.resolveActor(r, projectId).actor)
  }

  /** Deterministic starting point management can edit in the project-start process. */
  suggestedChannels(projectId: string, proc?: Process): Channel[] {
    const members = [...new Set([...(proc ? this.processMembers(proc, projectId) : []), ...this.core.specialists.listInstances({ project_id: projectId }).map(i => i.id)])]
    const hub = members.find(m => this.core.specialists.hasCapability(m, 'topology_core'))
    return fallbackTopology(members, hub)
  }

  /** Activate a channel set as the next topology version (effect of an approved gate, or the human directly). */
  apply(projectId: string, channels: Channel[], createdBy: string, rationale: string, source: Topology['source'], runId?: string): Topology {
    const parsed = channels.map(c => Channel.parse(c))
    if (!parsed.length) throw new ProcessError('a topology needs at least one channel', 'BAD_REQUEST')
    const prev = this.topology(projectId)
    const version = (prev?.version ?? 0) + 1
    const t = this.store.transaction(() => {
      if (prev) this.store.topologies.put({ ...prev, active: false })
      return this.store.topologies.put({ id: newId('top'), project_id: projectId, version, channels: parsed, rationale, created_by: createdBy, source, active: true, created_at: Date.now(), ...(runId ? { run_id: runId } : {}) })
    })
    // `initialized` marks the first decided topology; a default one is bookkeeping and is neither initialised nor changed.
    const event = source === 'default' ? 'topology/default' : prev && prev.source !== 'default' ? 'topology/changed' : 'topology/initialized'
    this.core.record(event, createdBy, { project_id: projectId, topology_id: t.id, version, source, rationale, run_id: runId ?? null, channels: parsed.map(c => ({ id: c.id, name: c.name, kind: c.kind, members: c.members })), previous_version: prev?.version ?? null }, { kind: 'project', id: projectId })
    if (event === 'topology/initialized') this.engine.releaseWaitingRuns(projectId, `topology v${version} active (${source})`)
    return t
  }

  /** Human sets the topology directly (audited, new version). */
  set(projectId: string, channels: Channel[], actor: string, rationale: string): Topology {
    return this.apply(projectId, channels, actor, rationale, 'human')
  }

  /** Gate effect: the approved stage's run carries `proposed_topology` (set by companai_propose_topology). */
  applyTopologyEffect = (run: ProcessRun, decidedBy: string): void => {
    const proposed = run.run_context.proposed_topology as { channels: Channel[]; rationale: string; by: string } | undefined
    const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
    if (!projectId) throw new ProcessError(`run ${run.id} has no project for the topology`, 'BAD_STATE')
    if (!proposed) throw new ProcessError(`run ${run.id} approved without a proposed topology (call companai_propose_topology in the stage)`, 'BAD_STATE')
    this.apply(projectId, proposed.channels, proposed.by, `${proposed.rationale} (approved by ${decidedBy})`, this.engine.runHasRole(run, 'project_start') || this.engine.runHasRole(run, 'leit_start') ? 'project_start' : 'topology_change', run.id)
  }

  /** Start the `topology-change` company process (from a step tool, the console, or the human). */
  requestChange(input: { project_id: string; requested_by: string; rationale: string; channels: Channel[] }): ProcessRun {
    const t = this.topology(input.project_id)
    const channels = input.channels.map(c => Channel.parse(c))
    if (!channels.length) throw new ProcessError('a topology needs at least one channel', 'BAD_REQUEST')
    const brief = [`# Topology change requested by ${input.requested_by}`, '', `**Rationale:** ${input.rationale}`, '', `## Current topology (v${t?.version ?? 0})`, t ? renderTopology(t) : '(none)', '', '## Requested channels (id | name | kind | members | purpose)', ...channels.map(c => `- ${c.id} | ${c.name} | ${c.kind} | ${c.members.join(', ')} | ${c.purpose}`)].join('\n')
    const run = this.engine.createRun({ process_id: this.engine.companyProcessId('topology_change'), project_id: input.project_id, initiator: input.requested_by, run_context: { topic: brief, request: { rationale: input.rationale, channels, base_version: t?.version ?? 0 } } })
    this.core.record('topology/change-requested', input.requested_by, { run_id: run.id, project_id: input.project_id, rationale: input.rationale, base_version: t?.version ?? 0, channels: channels.map(c => ({ id: c.id, name: c.name, kind: c.kind, members: c.members })) }, { kind: 'project', id: input.project_id })
    return run
  }

  /** Tools available in stages of company processes that shape a project (project-start, topology-change). */
  topologyTools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
    return [
      defineTool({
        name: 'companai_staff_team',
        description: 'Instantiate the personas a project needs (one per role; existing ones are kept). The budget controller assigns model tiers when they first work. Returns the team.',
        parameters: { roles: { type: 'array', items: { type: 'string' }, required: true, description: 'Role ids, e.g. ["scientific","engineering"]. Management is always part of the team.' }, rationale: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!projectId) return 'this run has no project'
          const known = new Set(self.core.specialists.listRoles().map(r => r.role))
          const wanted = [...new Set([...self.core.specialists.rolesWith('topology_core'), ...args.roles])].filter(r => known.has(r))
          const team = wanted.map(r => self.core.specialists.resolveActor(r, projectId).actor)
          self.core.record('project/staffed', actor, { project_id: projectId, run_id: run.id, roles: wanted, personas: team, rationale: args.rationale, unknown_roles: args.roles.filter(r => !known.has(r)) }, { kind: 'project', id: projectId })
          return `team: ${team.join(', ')}${args.roles.some(r => !known.has(r)) ? ` (unknown roles ignored: ${args.roles.filter(r => !known.has(r)).join(', ')})` : ''}`
        },
      }),
      defineTool({
        name: 'companai_propose_topology',
        description: 'Submit the channel set this run proposes (the gate decides on it; approval activates it). Members are persona ids or "human". Every specialist needs a report line to management; one channel must include "human".',
        parameters: {
          channels: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, name: { type: 'string', required: true }, kind: { type: 'string', enum: ['pair', 'group', 'report', 'broadcast'], required: true }, members: { type: 'array', items: { type: 'string' }, required: true }, purpose: { type: 'string' } } } },
          rationale: { type: 'string', required: true },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!projectId) return 'this run has no project'
          const members = new Set(self.core.specialists.listInstances({ project_id: projectId }).map(i => i.id))
          const management = [...members].find(m => self.core.specialists.hasCapability(m, 'topology_core'))
          const channels = (args.channels as Channel[]).map(c => Channel.parse({ ...c, purpose: c.purpose ?? '', cross_project: c.members.some(m => m !== 'human' && !members.has(m)) }))
          const problems: string[] = []
          for (const c of channels) for (const m of c.members) if (m !== 'human' && !self.store.personas.has(m)) problems.push(`unknown member ${m} in ${c.id}`)
          if (problems.length) return `not accepted: ${problems.join('; ')}. Fix and submit again.`
          // Invariants are completed rather than refused: a report line per specialist, one channel with the human.
          const completed: string[] = []
          if (management) for (const w of members) if (w !== management && !channels.some(c => c.members.includes(w) && c.members.includes(management))) { channels.push({ id: `report-${w.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`, name: `${shortName(w)} → management`, kind: 'report', members: [w, management], purpose: 'progress, blockers, escalation', cross_project: false }); completed.push(`report line for ${shortName(w)}`) }
          if (!channels.some(c => c.members.includes('human'))) { channels.push({ id: 'all-hands', name: 'all hands', kind: 'broadcast', members: [...members, 'human'], purpose: 'announcements to everyone including the human', cross_project: false }); completed.push('all-hands broadcast with the human') }
          runctx.patch(self.store, run.id, { proposed_topology: { channels, rationale: args.rationale, by: actor } })
          self.core.record('topology/proposed', actor, { run_id: run.id, project_id: projectId, rationale: args.rationale, completed, channels: channels.map(c => ({ id: c.id, name: c.name, kind: c.kind, members: c.members })) }, { kind: 'project', id: projectId })
          return `topology proposal recorded (${channels.length} channels${completed.length ? `; added to satisfy the invariants: ${completed.join(', ')}` : ''}); it is applied when the gate approves`
        },
      }),
    ]
  }

  // -- messaging --------------------------------------------------------------------------------
  contacts(projectId: string, actor: string): { actor: string; display_name: string; via: string }[] {
    const t = this.topology(projectId)
    if (!t) return []
    return reachable(t, actor).map(a => ({ actor: a, display_name: a === 'human' ? 'the human' : this.core.specialists.getInstance(a)?.display_name ?? shortName(a), via: routeBetween(t, actor, a)!.name }))
  }

  send(input: { project_id: string; from: string; to?: string; channel_id?: string; kind?: MessageKind; text: string; artefact_ids?: string[]; in_reply_to?: string; run_id?: string; stage_id?: string; step_run_id?: string }): Message {
    const t = this.topology(input.project_id)
    if (!t) throw new ProcessError(`project ${input.project_id} has no message topology yet (project-start has not passed its gate)`, 'BAD_STATE')
    // Personas write `to: "engineering"` for `engineering:<project>:default` often enough (11 of 136 sends on one
    // box night) that the bare role is taken as an address: among the topology's members of that role, the first
    // the sender can reach, else the only one there is. With no such member the name is left as written and the
    // send fails as before, which is what tells the persona to address somebody who exists.
    //
    // The sender is never a candidate. A persona of that role writing to its own role name means the others, and
    // resolving it to itself delivered a message to nobody and reported success — where leaving it unresolved
    // fails loudly and the persona can correct itself.
    if (input.to && !input.to.includes(':') && input.to !== 'human') {
      const role = input.to.replace(/^@/, '')
      const members = [...new Set(t.channels.flatMap(c => c.members))].filter(m => m.split(':')[0] === role && m !== input.from)
      const pick = members.find(m => routeBetween(t, isHumanActor(input.from) ? 'human' : input.from, m)) ?? (members.length === 1 ? members[0] : undefined)
      if (pick) input = { ...input, to: pick }
    }
    // A topology has one seat for people, `human`, while an operator acts as `human:<name>`. Routed by the full name,
    // every answer an operator gave a persona was blocked as "no shared channel" and only logged at debug level: on
    // the box, all ten answers of 2026-10-06 reached nobody. The message still carries the operator who wrote it.
    const seat = (a: string) => isHumanActor(a) ? 'human' : a
    const from = seat(input.from)
    const to = input.to ? seat(input.to) : undefined
    let channel: Channel | undefined
    if (input.channel_id) channel = t.channels.find(c => c.id === input.channel_id || c.name === input.channel_id)
    else if (to) channel = routeBetween(t, from, to)
    const allowed = channel && channel.members.includes(from) && (!to || channel.members.includes(to))
    if (!channel || !allowed) {
      this.core.record('message/blocked', input.from, { project_id: input.project_id, to: input.to ?? null, channel_id: input.channel_id ?? null, kind: input.kind ?? 'info', text: input.text.slice(0, 300), reason: channel ? 'sender or addressee not in channel' : 'no shared channel', run_id: input.run_id ?? null }, { kind: 'project', id: input.project_id })
      const hint = this.contacts(input.project_id, input.from).map(c => `${c.actor} via "${c.via}"`).join(', ')
      throw new ProcessError(`${input.from} cannot reach ${input.to ?? input.channel_id ?? 'that channel'}: no shared channel in topology v${t.version}. You can reach: ${hint || 'nobody'}. Request a topology change if this link is needed.`, 'NOT_ALLOWED')
    }
    const msg = this.store.messages.put({
      id: newId('msg'), project_id: input.project_id, channel_id: channel.id, from: input.from, kind: input.kind ?? 'info', text: input.text, artefact_ids: input.artefact_ids ?? [], read_by: [input.from], created_at: Date.now(),
      ...(input.to ? { to: input.to } : {}), ...(input.in_reply_to ? { in_reply_to: input.in_reply_to } : {}), ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.stage_id ? { stage_id: input.stage_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}),
    })
    this.core.record('message/sent', input.from, { message_id: msg.id, project_id: msg.project_id, channel_id: channel.id, channel: channel.name, to: msg.to ?? null, kind: msg.kind, text: msg.text, artefact_ids: msg.artefact_ids, in_reply_to: msg.in_reply_to ?? null, run_id: msg.run_id ?? null, step_run_id: msg.step_run_id ?? null, recipients: channel.members.filter(m => m !== input.from) }, { kind: 'project', id: input.project_id })
    // The addressee of a request is scheduled to answer (or decline) — messages never wait for luck.
    try { this.core.scheduler.onMessage(msg) } catch (error) { this.ctx.logger.warn('companai reply scheduling failed: %o', error) }
    return msg
  }

  visible(projectId: string, actor: string, opts: { unreadOnly?: boolean; limit?: number; channel_id?: string } = {}): Message[] {
    const t = this.topology(projectId)
    if (!t) return []
    const mine = new Set(channelsFor(t, actor).map(c => c.id))
    return this.store.messages.list({ project_id: projectId, ...(opts.channel_id ? { channel_id: opts.channel_id } : {}) }, { orderBy: 'created_at ASC' })
      .filter(m => mine.has(m.channel_id) && (!opts.unreadOnly || (m.from !== actor && !m.read_by.includes(actor))) && (!m.to || m.to === actor || m.from === actor || t.channels.find(c => c.id === m.channel_id)!.kind !== 'pair'))
      .slice(-(opts.limit ?? 50))
  }

  markRead(actor: string, messages: Message[], via: 'prompt' | 'tool', context: Record<string, unknown> = {}): void {
    const fresh = messages.filter(m => !m.read_by.includes(actor))
    if (!fresh.length) return
    // Re-read each row: the caller's copy may be minutes old (a reply job holds it across an agent run).
    for (const m of fresh) this.store.messages.update(m.id, cur => cur.read_by.includes(actor) ? cur : { ...cur, read_by: [...cur.read_by, actor] })
    this.core.record('message/delivered', actor, { message_ids: fresh.map(m => m.id), via, ...context }, { kind: 'project', id: fresh[0]!.project_id })
  }

  inboxDigest(projectId: string, actor: string, context: Record<string, unknown>): string {
    const t = this.topology(projectId)
    const lines: string[] = []
    if (t) {
      const contacts = this.contacts(projectId, actor)
      lines.push(`## Colleagues you can message (topology v${t.version}; use companai_send_message)`, contacts.length ? contacts.map(c => `- \`${c.actor}\` ${c.display_name} — via "${c.via}"`).join('\n') : '- nobody: request a topology change if you need a link', '')
      const unread = this.visible(projectId, actor, { unreadOnly: true, limit: 12 })
      if (unread.length) {
        lines.push('## Messages for you (unread)', ...unread.map(m => `- [${m.kind}] from ${shortName(m.from)}${m.to ? ` to ${shortName(m.to)}` : ''} (${m.id}): ${m.text.slice(0, 400)}${m.text.length > 400 ? ' …' : ''}${m.artefact_ids.length ? ` [artefacts: ${m.artefact_ids.join(', ')}]` : ''}`), '')
        this.markRead(actor, unread, 'prompt', context)
      }
    }
    return lines.join('\n')
  }

  messages(projectId: string, opts: { channel_id?: string; run_id?: string; limit?: number } = {}): Message[] {
    return this.store.messages.list({ project_id: projectId, ...(opts.channel_id ? { channel_id: opts.channel_id } : {}), ...(opts.run_id ? { run_id: opts.run_id } : {}) }, { orderBy: 'created_at DESC', limit: opts.limit ?? 200 }).reverse()
  }

  // -- workers -----------------------------------------------------------------------------------
  spawnWorker(input: { actor: string; run: ProcessRun; stage_id: string; step_id: string; step_run_id: string; stage_run_id: string; process_id: string; process_version: string; title: string; brief: string; expected: string; allowTools: string[] }): Job {
    const core = this.core
    const a = core.specialists.resolveActor(input.actor, input.run.project_id)
    // Workers run as their own persona, so they inherit that role's tools: a software engineer worker writes
    // code and uses skills, a researcher reads and browses, a manager synthesises — plus any extras the caller
    // passes. (Previously step workers ran on scoped tools alone.)
    const allowTools = [...new Set([...input.allowTools, ...a.role.tools])]
    const published: string[] = []
    const { job } = core.startJob('step-worker', input.title.slice(0, 100), input.actor, { run_id: input.run.id, stage_id: input.stage_id, step_id: input.step_id, step_run_id: input.step_run_id, actor: input.actor, brief: input.brief.slice(0, 2000) }, async job => {
      const persona = core.specialists.prompt(a, [{ title: 'Assignment', text: `You are a focused worker spawned by your own persona for ONE narrow sub-task of step "${input.step_id}" in stage "${input.stage_id}". Do only this; do not widen scope. Expected result: ${input.expected}` }])
      const r = await runWorker(core, {
        label: `worker/${input.run.id}/${input.step_id}/${job.id}`, actor: a, persona,
        task: [`# Sub-task: ${input.title}`, '', input.brief].join('\n'),
        tools: this.workerTools(input, published), published, allowTools, jobId: job.id,
        attribution: { run_id: input.run.id, stage_id: input.stage_id, stage_run_id: input.stage_run_id, step_run_id: input.step_run_id, actor: input.actor },
        traceRef: { kind: 'run', id: input.run.id },
        priority: core.priorityOf(input.run),
      })
      core.record(r.error ? 'worker/failed' : 'worker/done', input.actor, { job_id: job.id, run_id: input.run.id, step_run_id: input.step_run_id, title: input.title, summary: r.summary, artefact_ids: r.artefact_ids, cost_usd: core.store.ledger.sum({ agent_session_id: r.session_id }).cost_usd, queued_ms: r.queued_ms, error: r.error }, { kind: 'run', id: input.run.id }, r.session_id)
      // A step worker that failed fails its job: its owner awaits it and must see the failure, not an empty summary.
      if (r.error) throw new Error(r.error)
      return { summary: r.summary, artefact_ids: r.artefact_ids, session_id: r.session_id }
    })
    this.core.record('worker/spawned', input.actor, { job_id: job.id, run_id: input.run.id, stage_id: input.stage_id, step_id: input.step_id, step_run_id: input.step_run_id, title: input.title, brief: input.brief.slice(0, 1000), expected: input.expected, allow_tools: allowTools }, { kind: 'run', id: input.run.id })
    return job
  }

  private workerTools(input: { actor: string; run: ProcessRun; stage_id: string; step_id: string; process_id: string; process_version: string }, published: string[]): ToolDefinition[] {
    const core = this.core
    return [
      core.catalogue.searchTool(),
      core.catalogue.indexTool(),
      ...core.documents.tools(input.run.project_id ? { projectRoot: core.workspace.rootFor(input.run.project_id) } : {}),
      publishArtefactTool(core, input.actor, { kind: 'run', process_id: input.process_id, process_version: input.process_version, stage_id: input.stage_id, step_id: input.step_id, run_id: input.run.id, ...(input.run.project_id ? { project_id: input.run.project_id } : {}) }, published),
      readArtefactTool(core),
      digestTool(core, input.run.project_id),
    ]
  }
  /** What a worker spawned from this step may call: its scoped tools plus the role's harness tools. */
  workerToolNames(input: { actor: string; run: ProcessRun; stage_id: string; step_id: string; process_id: string; process_version: string }): string[] {
    return [...this.workerTools(input, []).map(t => t.name), ...this.core.specialists.resolveActor(input.actor, input.run.project_id).role.tools]
  }

  /**
   * Wait for a worker to end. `timeoutMs` 0 waits for as long as the work takes: a worker turn ends in `done` or
   * `failed` either way — the provider's stream dies if nothing comes — so the wait has a state to end on and does
   * not need a clock of its own.
   */
  async awaitWorker(jobId: string, timeoutMs: number): Promise<Job> {
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined
    for (;;) {
      const j = this.store.jobs.require(jobId)
      if (j.status === 'done' || j.status === 'failed') return j
      if (deadline !== undefined && Date.now() > deadline) return j
      await new Promise(r => setTimeout(r, 1000))
    }
  }

  workers(runId: string): Job[] { return this.store.jobs.list({ kind: 'step-worker', run_id: runId }, { orderBy: 'created_at ASC' }) }
}

/** Same channel set (ids, kinds and members), order-insensitive. */
function sameChannels(a: Channel[], b: Channel[]): boolean {
  const key = (c: Channel) => `${c.id}|${c.kind}|${[...c.members].sort().join(',')}`
  const x = a.map(key).sort(), y = b.map(key).sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}
