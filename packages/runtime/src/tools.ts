/** Model-facing tools: the harness chat agent drives CompanAI processes and meetings by conversation. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Companai } from './core.ts'
import { ProcessError, type ProcessEngine } from './engine.ts'
import type { DecisionChain } from './decisions.ts'
import type { MeetingEngine } from './meetings.ts'

const text = { schema: { type: 'string' } as const, render: (_a: unknown, v: string) => [{ type: 'text' as const, text: v }] }

export function registerCompanaiTools(ctx: Context, core: Companai, engine: ProcessEngine, decisions: DecisionChain, meetings: MeetingEngine): void {
  const reg = (def: Parameters<typeof ctx.tools.register>[0]) => ctx.effect(() => ctx.tools.register(def), `companai: tool ${def.name}`)

  reg(defineTool({
    name: 'companai_status',
    description: 'CompanAI overview: processes, runs, pending gate proposals, live meetings, budget.',
    parameters: {},
    output: text,
    async execute() {
      const runs = engine.listRuns().slice(0, 15)
      const pending = decisions.pending()
      const live = meetings.list({ status: 'live' })
      return [
        `Processes: ${engine.listProcesses().map(p => `${p.id}@${p.version} (${p.stages.length} stages)`).join(', ') || 'none'}`,
        `Runs (${runs.length} latest): ${runs.map(r => `${r.id} ${r.process_id} [${r.state}] stage=${r.current_stage_id ?? 'done'}`).join('; ') || 'none'}`,
        `Pending gates: ${pending.map(p => `${p.id} (${p.process_id}/${p.stage_id}, ${p.gate_type}, jury=${p.jury?.synthesis.recommendation ?? 'not run'})`).join('; ') || 'none'}`,
        `Live meetings: ${live.map(m => `${m.id} ${m.title}`).join('; ') || 'none'}`,
        `Spent: $${core.store.ledger.total().toFixed(4)}; providers: ${JSON.stringify(core.providerHealth())}`,
      ].join('\n')
    },
  }))

  reg(defineTool({
    name: 'companai_run',
    description: 'Drive a process run. action=start (process_id, brief, project_id?) | execute (run_id: run the current stage with specialist agents, background) | propose (run_id: propose the gate) | status (run_id) | steer (run_id, text) | interrupt | resume.',
    parameters: {
      action: { type: 'string', enum: ['start', 'execute', 'propose', 'status', 'steer', 'interrupt', 'resume'], required: true },
      process_id: { type: 'string' }, run_id: { type: 'string' }, project_id: { type: 'string' },
      brief: { type: 'string', description: 'For start: the topic/goal the process should work on.' },
      text: { type: 'string', description: 'For steer: the instruction.' },
      confidence: { type: 'number' },
    },
    output: text,
    async execute(args, exec) {
      const actor = exec.agent ? `human:chat` : 'human'
      switch (args.action) {
        case 'start': {
          if (!args.process_id) return 'process_id required'
          const run = engine.createRun({ process_id: args.process_id, initiator: actor, ...(args.project_id ? { project_id: args.project_id } : {}), run_context: { ...(args.brief ? { topic: args.brief } : {}) } })
          return `Started run ${run.id} of ${run.process_id} v${run.process_version} at stage ${run.current_stage_id}. Next: companai_run execute.`
        }
        case 'execute': {
          const { job } = engine.executeStage(args.run_id!, actor)
          return `Stage execution started as job ${job.id} (specialist agents are working; check companai_run status).`
        }
        case 'propose': {
          const p = await engine.proposeGate(args.run_id!, { ...(args.confidence !== undefined ? { confidence: args.confidence } : {}) })
          return p ? `Proposal ${p.id} (${p.gate_type}, status ${p.status}). Reviewers: ${(p.payload.gate as { reviewers: string[] }).reviewers.join(', ') || 'ladder'}. Run companai_gate jury/decide.` : 'No gate on this stage — advanced automatically.'
        }
        case 'status': {
          const d = engine.runDetail(args.run_id!)
          return [`Run ${d.run.id} ${d.process.display_name} v${d.process.version} — ${d.run.state}, stage ${d.run.current_stage_id ?? 'completed'} (done: ${d.run.completed_stages.join(', ') || 'none'})`,
            d.run.last_error ? `Last error: ${d.run.last_error}` : '', `Budget: $${d.budget.spent_usd.toFixed(4)} / $${d.budget.cap_usd.toFixed(2)}`,
            `Artefacts: ${d.artefacts.map(a => `${a.id} "${a.title}" [${a.kind}]`).join('; ') || 'none'}`,
            `Steps: ${d.step_runs.map(s => `${s.step_id}:${s.state}${s.error ? ` (${s.error.slice(0, 80)})` : ''}`).join('; ') || 'none'}`,
            d.run.waiting_proposal_id ? `Waiting on proposal ${d.run.waiting_proposal_id}` : '', `Jobs: ${d.jobs.slice(0, 3).map(j => `${j.id}:${j.status}`).join(', ') || 'none'}`].filter(Boolean).join('\n')
        }
        case 'steer': return `Steered: ${engine.steer(args.run_id!, args.text ?? '', actor).state}`
        case 'interrupt': return `Interrupted: ${engine.interrupt(args.run_id!, args.text ?? 'chat interrupt', actor).state}`
        case 'resume': return `Resumed: ${engine.resume(args.run_id!, actor).state}`
      }
    },
  }))

  reg(defineTool({
    name: 'companai_gate',
    description: 'Gate deliberation. action=inspect (proposal_id) | jury (proposal_id: run the specialist jury) | ask (proposal_id, to, question: one-point short answer) | decide (proposal_id, outcome approve|reject, reason, decided_by e.g. chairman).',
    parameters: {
      action: { type: 'string', enum: ['inspect', 'jury', 'ask', 'decide', 'pending'], required: true },
      proposal_id: { type: 'string' }, to: { type: 'string' }, question: { type: 'string' },
      outcome: { type: 'string', enum: ['approve', 'reject'] }, reason: { type: 'string' }, decided_by: { type: 'string', description: 'Role deciding, e.g. chairman, management' },
    },
    output: text,
    async execute(args) {
      switch (args.action) {
        case 'pending': return decisions.pending().map(p => `${p.id} ${p.process_id}/${p.stage_id} ${p.gate_type} proposer=${p.proposer} deadline=${new Date(p.deadline_at).toISOString()}`).join('\n') || 'no pending proposals'
        case 'inspect': {
          const p = decisions.proposal(args.proposal_id!)
          return `${String(p.payload.management_card)}\n\n${String(p.payload.artefact_pack).slice(0, 6000)}\n\nRequirements: ${JSON.stringify(p.payload.requirements)}\nJury: ${p.jury ? p.jury.synthesis.rationale : 'not run'}\nStatus: ${p.status}`
        }
        case 'jury': { const j = await decisions.runJury(args.proposal_id!, undefined, 'human:chat'); return `${j.synthesis.rationale}\n${j.votes.map(v => `- ${v.instance_id ?? v.role}: ${v.vote} — ${v.rationale}`).join('\n')}` }
        case 'ask': { const r = await decisions.ask(args.proposal_id!, args.question ?? '', args.to ?? core.config.roles.defaultAddressee, { from: 'human:chat' }); return r.answer }
        case 'decide': {
          // The chat is the console's shared seat; it cannot sign for a named person.
          if (args.decided_by?.startsWith('human:') && args.decided_by !== 'human:chat') throw new ProcessError(`decided_by: the chat cannot decide as ${args.decided_by}; that person decides in the console`, 'FORBIDDEN')
          const rec = await decisions.decide(args.proposal_id!, args.outcome === 'approve' ? 'approved' : 'rejected', args.decided_by ?? core.config.roles.humanDecidesAs, args.reason ?? '')
          return `Decision ${rec.id}: ${rec.outcome} (hash ${rec.hash.slice(0, 12)}). Run state: ${engine.run(rec.run_id).state}, stage ${engine.run(rec.run_id).current_stage_id ?? 'completed'}.`
        }
      }
    },
  }))

  reg(defineTool({
    name: 'companai_meeting',
    description: 'Meetings with specialists. action=schedule (agenda, participants comma list of roles/persona ids, run_id?) | start (meeting_id) | say (meeting_id, text: speak as the human; replies stream in) | transcript (meeting_id) | close (meeting_id) — produces minutes + guideline deltas.',
    parameters: {
      action: { type: 'string', enum: ['schedule', 'meet_now', 'start', 'say', 'transcript', 'close', 'list'], required: true },
      meeting_id: { type: 'string' }, agenda: { type: 'string' }, participants: { type: 'string' }, run_id: { type: 'string' }, text: { type: 'string' },
    },
    output: text,
    async execute(args) {
      switch (args.action) {
        case 'list': return meetings.list().slice(0, 20).map(m => `${m.id} [${m.status}] ${m.title} (${m.participants.map(p => p.display_name).join(', ')})`).join('\n') || 'no meetings'
        case 'schedule': {
          const { meeting, job } = meetings.schedule({ agenda_md: args.agenda ?? 'Untitled', participants: (args.participants ?? core.config.roles.defaultAddressee).split(','), created_by: 'human:chat', ...(args.run_id ? { linked_run_id: args.run_id } : {}) })
          return `Scheduled ${meeting.id} "${meeting.title}" (${meeting.template}); participants ${meeting.participants.map(p => p.actor).join(', ')}. Briefs are being prepared${job ? ` (job ${job.id})` : ''}; then companai_meeting start.`
        }
        case 'meet_now': { const { meeting } = await meetings.meetNow({ agenda_md: args.agenda ?? 'Untitled', participants: (args.participants ?? core.config.roles.defaultAddressee).split(','), created_by: 'human:chat', ...(args.run_id ? { linked_run_id: args.run_id } : {}) }); return `Meeting ${meeting.id} is live now; briefs are being prepared in the background. Use companai_meeting say.` }
        case 'start': { const m = await meetings.start(args.meeting_id!, 'human:chat'); return `Meeting ${m.id} is live with ${m.participants.map(p => `@${p.display_name}`).join(', ')}.` }
        case 'say': {
          const { done } = meetings.say(args.meeting_id!, args.text ?? '', 'human')
          const replies = await done
          return replies.map(t => `${meetings.meeting(args.meeting_id!).participants.find(p => p.actor === t.speaker)?.display_name ?? t.speaker}: ${t.text}`).join('\n') || '(no replies)'
        }
        case 'transcript': return meetings.turns(args.meeting_id!).map(t => `[${t.kind}] ${t.speaker}: ${t.text}`).join('\n') || '(empty)'
        case 'close': { const r = await meetings.close(args.meeting_id!, 'human:chat'); return `Closed. Minutes artefact ${r.summary_artefact_id}. Deltas: ${r.deltas.map(d => `${d.kind}: ${d.title}`).join('; ') || 'none'}` }
      }
    },
  }))

  reg(defineTool({
    name: 'companai_artefacts',
    description: 'Read company artefacts. action=list (run_id? process_id? limit?) | read (artefact_id) | search (query: semantic search over knowledge and artefact titles).',
    parameters: { action: { type: 'string', enum: ['list', 'read', 'search'], required: true }, artefact_id: { type: 'string' }, run_id: { type: 'string' }, process_id: { type: 'string' }, query: { type: 'string' }, limit: { type: 'integer' } },
    output: text,
    async execute(args) {
      switch (args.action) {
        case 'list': return core.store.artefacts.list({ ...(args.run_id ? { run_id: args.run_id } : {}), ...(args.process_id ? { process_id: args.process_id } : {}) }, { orderBy: 'created_at DESC', limit: args.limit ?? 20 }).map(a => `${a.id} "${a.title}" [${a.kind}] ${a.process_id}/${a.stage_id} by ${a.created_by} hash ${a.content_hash}`).join('\n') || 'none'
        case 'read': { const a = core.store.artefacts.get(args.artefact_id!); return a ? `# ${a.title} [${a.kind}] by ${a.created_by}\n\n${a.content}` : 'not found' }
        case 'search': {
          const q = await core.embeddings.embed(args.query ?? '')
          const hits = core.store.knowledge.search(q, {}, args.limit ?? 8)
          const arts = core.store.artefacts.list({}, { orderBy: 'created_at DESC', limit: 500 }).filter(a => a.title.toLowerCase().includes((args.query ?? '').toLowerCase())).slice(0, 5)
          return [...hits.map(h => `- knowledge ${h.item.id} (${h.score.toFixed(2)}) ${h.item.title}: ${h.item.content.slice(0, 200)}`), ...arts.map(a => `- artefact ${a.id} "${a.title}" [${a.kind}]`)].join('\n') || 'nothing found'
        }
      }
    },
  }))
}
