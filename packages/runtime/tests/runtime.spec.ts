import { describe, expect, it } from 'vitest'
import { callTool, makeServices, type Script } from './harness.ts'

/** Step agents publish one markdown artefact and submit; jury votes approve. */
const cooperative: Script = async (call, tools) => {
  if (call.spec.label.startsWith('jury/')) return { structured: { vote: call.spec.label.includes('budget') ? 'approve' : 'approve', rationale: `looks fine (${call.spec.label})`, confidence: 0.8, missing: [] } }
  if (call.spec.label.startsWith('brief/')) return { structured: { brief_md: `Brief from ${call.spec.label}`, questions: ['Is the kill criterion falsifiable?'] } }
  if (call.spec.label.startsWith('ask/')) return { text: 'One point: the threshold is falsifiable because it names a number. Other facets: budget, timeline.' }
  if (tools.has('companai_publish_artefact')) {
    const r = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: `Report for ${call.spec.label.split('/').pop()}`, content: `# Report\n\nEvidence for ${call.spec.label}. qwen benchmark shows 12% lift on MMLU.` }) as { artefact_id: string }
    return { structured: { summary: `Did ${call.spec.label}`, artefact_ids: [r.artefact_id], open_questions: [] } }
  }
  return { text: 'ok' }
}

describe('process engine end-to-end (scripted agents)', () => {
  it('walks research-to-product through all gates with audit chain intact', async () => {
    const { services, calls } = makeServices(cooperative)
    const { engine, decisions, core } = services
    expect(engine.listProcesses().map(p => p.id)).toEqual(expect.arrayContaining(['qwen-eval-followup', 'research-to-product', 'project-initiation', 'experiment-series', 'publication', 'deliverable']))

    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human:alice', project_id: 'qwen-eval', run_context: { topic: 'Evaluate Qwen 3.5 for document QA' } })
    expect(run.state).toBe('running')
    expect(run.current_stage_id).toBe('ideation')

    const approvers: Record<string, string> = { ideation: 'chairman', validation: 'engineering', prototyping: 'budget', exploitation: 'management', publication: 'chairman' }
    for (const stageId of ['ideation', 'validation', 'prototyping', 'exploitation', 'publication']) {
      expect(engine.run(run.id).current_stage_id).toBe(stageId)
      const sr = await engine.executeStageNow(run.id)
      expect(sr.state).toBe('done')
      expect(sr.artefact_ids.length).toBeGreaterThanOrEqual(1)
      expect(engine.run(run.id).state).toBe('running')
      const proposal = await engine.proposeGate(run.id, { confidence: 0.9 })
      expect(proposal).toBeDefined()
      expect(proposal!.status).toBe('pending')
      expect(engine.run(run.id).state).toBe('waiting_gate')
      if (stageId === 'exploitation') {
        const jury = await decisions.runJury(proposal!.id)
        expect(jury.votes.length).toBe(4)
        expect(jury.synthesis.recommendation).toBe('approve')
        const ask = await decisions.ask(proposal!.id, 'Is the threshold falsifiable?', 'scientific')
        expect(ask.answer.length).toBeLessThanOrEqual(400)
      }
      // author ≠ reviewer + authorization
      await expect(decisions.decide(proposal!.id, 'approved', proposal!.proposer, 'self')).rejects.toThrow(/Author≠Reviewer/)
      const rec = await decisions.decide(proposal!.id, 'approved', approvers[stageId]!, `approve ${stageId}`)
      expect(rec.outcome).toBe('approved')
      await expect(decisions.decide(proposal!.id, 'approved', 'chairman', 'again')).rejects.toThrow(/already/)
    }
    const done = engine.run(run.id)
    expect(done.state).toBe('completed')
    expect(done.completed_stages).toEqual(['ideation', 'validation', 'prototyping', 'exploitation', 'publication'])
    expect(Object.keys((done.run_context.abstracts as Record<string, string>))).toHaveLength(5)

    // provenance
    const arts = core.store.artefacts.list({ run_id: run.id })
    expect(arts.length).toBeGreaterThanOrEqual(10)
    expect(arts.every(a => a.agent_session_id === undefined || a.agent_session_id.startsWith('ses_test'))).toBe(true)
    expect(arts[0]!.participants.some(p => p.instance_id === 'scientific:qwen-eval:default')).toBe(true)
    expect(core.store.decisions.verify().ok).toBe(true)
    expect(core.store.audit.verify().ok).toBe(true)
    expect(core.store.audit.list({ ref_id: run.id }).length).toBeGreaterThan(20)
    // budget metered per run
    expect(engine.runDetail(run.id).budget.spent_usd).toBeGreaterThan(0)
    expect(calls.filter(c => c.attribution.run_id === run.id).length).toBeGreaterThan(10)
    // memory: instance default persona exists for project
    expect(core.specialists.listInstances({ project_id: 'qwen-eval' }).length).toBeGreaterThan(0)
  })

  it('blocks a gate on unsatisfied requirements until the prior artefact exists', async () => {
    const { services } = makeServices(cooperative)
    const { engine } = services
    const run = engine.createRun({ process_id: 'qwen-eval-followup', initiator: 'human' })
    await engine.executeStageNow(run.id)
    await expect(engine.proposeGate(run.id)).rejects.toThrow(/blocked.*prior-evidence-spec/)
    const reqs = engine.evaluateRequirements(engine.currentStage(engine.run(run.id))!, engine.run(run.id))
    expect(reqs.find(r => r.id === 'prior-evidence-spec')!.satisfied).toBe(false)
    // produce the prior artefact via the discovery process in the same project
    const prior = engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'qwen-eval' })
    for (const approver of ['chairman', 'engineering']) {
      await engine.executeStageNow(prior.id)
      const p = await engine.proposeGate(prior.id)
      await services.decisions.decide(p!.id, 'approved', approver, 'ok')
    }
    const p2 = await engine.proposeGate(run.id)
    expect(p2!.status).toBe('pending')
  })

  it('fails a step that publishes nothing, steer unblocks, interrupt/resume, budget block', async () => {
    const lazy: Script = async () => ({ text: 'I did some thinking but published nothing.' })
    const { services } = makeServices(lazy)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    const sr = await engine.executeStageNow(run.id)
    expect(sr.state).toBe('failed')
    expect(engine.run(run.id).state).toBe('failed')
    expect(engine.run(run.id).last_error).toMatch(/no artefact/)
    engine.steer(run.id, 'Publish the canvas as a markdown artefact', 'human')
    expect(engine.run(run.id).state).toBe('running')
    engine.interrupt(run.id, 'pause')
    expect(engine.run(run.id).state).toBe('interrupted')
    engine.resume(run.id)
    expect(engine.run(run.id).state).toBe('running')
    engine.setBudgetCap(run.id, 0.000001)
    const blocked = await engine.executeStageNow(run.id)
    expect(blocked.state).toBe('failed')
    expect(engine.run(run.id).state).toBe('blocked_budget')
    expect(core.store.audit.list({ type: 'process/blocked-budget' }).length).toBe(1)
  })

  it('SLA tick escalates then auto-approves per gate policy', async () => {
    const { services } = makeServices(cooperative)
    const { engine, decisions, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    await engine.executeStageNow(run.id)
    const p = (await engine.proposeGate(run.id))!
    const future = p.deadline_at + 1000
    const a1 = await decisions.tick(future)
    expect(a1).toEqual([{ proposal_id: p.id, action: 'escalated:L1' }])
    expect(decisions.proposal(p.id).sla_seconds).toBe(p.sla_seconds * 2)
    core.store.proposals.put({ ...decisions.proposal(p.id), escalation: 'auto_approve', deadline_at: future - 1 })
    const a2 = await decisions.tick(future)
    expect(a2).toEqual([{ proposal_id: p.id, action: 'auto_approved' }])
    expect(engine.run(run.id).current_stage_id).toBe('validation')
  })
})

describe('meetings (scripted agents)', () => {
  it('schedules, prepares briefs + deck, runs facilitated rounds, closes with deltas', async () => {
    const { services, ctx } = makeServices(cooperative, {
      json: (system) => system.includes('facilitate') ? { speakers: ['scientific:qwen-eval:default'] } : { summary_md: 'We agreed on a negative-case rule.', decisions: ['Adopt negative case'], actions: [{ text: 'update checklist', owner: 'scientific' }], guidelines: ['Every evidence spec must include a negative case.'], adaptations: [], ideas: [] },
      text: () => 'Which metric should be primary?',
    })
    const { meetings, core } = services
    // live agents: fake the runner's persistent agent creation
    core.createPersistentAgent = (async (spec) => ({
      sessionId: `ses_live_${spec.label}`, agent: {} as never, route: spec.route,
      async send(prompt: string, hooks: { onText?: (d: string) => void } = {}) {
        const text = spec.label.includes('scientific') ? 'The 12% MMLU lift is real (art hash abc). @business should confirm the market fit.' : 'Market fit holds for enterprise QA; pricing at $20/seat works.'
        hooks.onText?.(text)
        return { sessionId: `ses_live_${spec.label}`, text, usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0 }, toolCalls: [], retries: 0, turnEnd: 'completed', route: spec.route, startSeq: 0, endSeq: 1 }
      },
      inject() {}, cancel() {}, async dispose() {},
    })) as never
    const events: string[] = []
    ctx.on('companai/event', e => events.push(e.type))

    const { meeting, job } = meetings.schedule({ agenda_md: 'Review validation evidence spec — research: should we tighten metrics?', participants: ['scientific', 'business'], project_id: 'qwen-eval' })
    expect(meeting.template).toBe('research')
    expect(meeting.participants.map(p => p.actor)).toEqual(['scientific:qwen-eval:default', 'business:qwen-eval:default'])
    expect(job).toBeDefined()
    const prepared = await waitJob(services, job!.id)
    expect(prepared.status).toBe('done')
    const ready = meetings.meeting(meeting.id)
    expect(ready.status).toBe('ready')
    expect(core.store.artefacts.require(ready.deck_artefact_id!).content).toContain('Pre-reads')

    const live = await meetings.start(meeting.id)
    expect(live.status).toBe('live')
    const { done } = meetings.say(meeting.id, 'Is the 12% lift trustworthy?')
    const replies = await done
    // scientific answers, cross-talk to business, then facilitator question
    expect(replies.map(t => t.kind)).toEqual(['agent', 'crosstalk', 'question'])
    expect(replies[0]!.speaker).toBe('scientific:qwen-eval:default')
    expect(replies[1]!.speaker).toBe('business:qwen-eval:default')
    expect(events).toContain('meeting/turn')

    const turnsBefore = meetings.turns(meeting.id).length
    const r2 = meetings.say(meeting.id, '@business what price? GUIDELINE: Every evidence spec must include a negative case.')
    const replies2 = await r2.done
    expect(replies2[0]!.speaker).toBe('business:qwen-eval:default')
    expect(meetings.turns(meeting.id).length).toBeGreaterThan(turnsBefore)

    // direct message: private turns, only the addressee answers, nothing leaks into the shared transcript
    const publicBefore = meetings.turns(meeting.id).filter(t => !t.private).length
    const dm = meetings.dm(meeting.id, 'business:qwen-eval:default', 'Between us: is the pricing defensible?')
    expect(dm.turn.private).toBe(true)
    const dmReply = await dm.done
    expect(dmReply?.private).toBe(true)
    expect(dmReply?.speaker).toBe('business:qwen-eval:default')
    expect(meetings.turns(meeting.id).filter(t => !t.private).length).toBe(publicBefore)
    // invite while live: participant added, agent created, others informed by a system turn
    const invited = await meetings.invite(meeting.id, 'budget')
    expect(invited.participants.map(p => p.actor)).toContain('budget:qwen-eval:default')
    expect(invited.participants.find(p => p.actor === 'budget:qwen-eval:default')?.agent_session_id).toBeTruthy()
    expect(meetings.turns(meeting.id).some(t => t.kind === 'system' && t.text.includes('joined the meeting'))).toBe(true)
    const people = meetings.people(meeting.id)
    expect(people.present).toHaveLength(3)
    expect(people.company.some(p => p.role === 'budget')).toBe(false)

    const closed = await meetings.close(meeting.id)
    expect(closed.meeting.status).toBe('done')
    expect(core.store.artefacts.require(closed.summary_artefact_id!).content).not.toContain('Between us')
    expect(closed.deltas.some(d => d.kind === 'guideline' && d.content.includes('negative case'))).toBe(true)
    expect(closed.deltas.some(d => d.kind === 'action')).toBe(true)
    expect(core.store.artefacts.require(closed.summary_artefact_id!).content).toContain('Transcript')
    expect(core.store.audit.verify().ok).toBe(true)
  })
})

async function waitJob(services: ReturnType<typeof makeServices>['services'], id: string) {
  for (let i = 0; i < 200; i++) {
    const j = services.core.store.jobs.require(id)
    if (j.status === 'done' || j.status === 'failed') return j
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('job did not finish')
}

describe('meet now', () => {
  it('starts live immediately and injects briefs prepared in the background', async () => {
    const { services } = makeServices(cooperative, { json: () => ({ speakers: ['scientific:qwen-eval:default'] }), text: () => 'Next?' })
    const { meetings, core } = services
    const injected: string[] = []
    core.createPersistentAgent = (async (spec) => ({ sessionId: `ses_${spec.label}`, agent: {} as never, route: spec.route, async send() { return { sessionId: 's', text: 'Yes.', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }, toolCalls: [], retries: 0, turnEnd: 'completed', route: spec.route, startSeq: 0, endSeq: 1 } }, inject(t: string) { injected.push(t) }, cancel() {}, async dispose() {} })) as never
    const { meeting, job } = await meetings.meetNow({ agenda_md: 'Plan a new project for document QA', participants: ['scientific', 'budget'], project_id: 'qwen-eval', purpose: 'new_project' })
    expect(meeting.status).toBe('live')
    expect(meeting.purpose).toBe('new_project')
    for (let i = 0; i < 200 && core.store.jobs.require(job.id).status === 'running' || core.store.jobs.require(job.id).status === 'queued'; i++) await new Promise(r => setTimeout(r, 20))
    expect(core.store.jobs.require(job.id).error).toBeUndefined()
    expect(core.store.jobs.require(job.id).status).toBe('done')
    expect(meetings.meeting(meeting.id).status).toBe('live')
    expect(meetings.turns(meeting.id).filter(t => t.kind === 'worker').length).toBe(2)
    expect(injected.some(t => t.startsWith('[brief from'))).toBe(true)
    expect(meetings.meeting(meeting.id).deck_artefact_id).toBeDefined()
  })
})

describe('collaboration: topology, messages, change gate, workers', () => {
  it('management proposes a topology at project start; messages follow it; the two-role gate changes it; workers report back', async () => {
    const votes: string[] = []
    const { services, ctx } = makeServices(cooperative, {
      json: (system, user) => {
        if (system.includes('Design the message topology')) return { channels: [
          { name: 'sci ↔ eng', kind: 'pair', members: ['scientific:collab-p:default', 'engineering:collab-p:default'], purpose: 'hand-over of evidence to implementation' },
          { name: 'reports', kind: 'group', members: ['scientific:collab-p:default', 'engineering:collab-p:default', 'management:collab-p:default'], purpose: 'status' },
        ], rationale: 'evidence flows from science to engineering; management hears everything' }
        if (system.includes('gate topology changes')) { const role = system.includes('for cost') ? 'budget' : 'management'; votes.push(role); return { outcome: 'approved', reason: `${role} agrees` } }
        if (user.includes('Rationale: too noisy')) return { outcome: 'rejected', reason: 'no' }
        return { speakers: [] }
      },
    })
    const { engine, core } = services
    const collab = core.collaboration
    const events: string[] = []
    ctx.on('companai/event', e => events.push(e.type))

    const run = engine.createRun({ process_id: 'research-to-product', project_id: 'collab-p', run_context: { topic: 'collab test' } })
    const t1 = await collab.ensureTopology('collab-p')
    expect(t1.version).toBe(1)
    expect(t1.source).toBe('proposed')
    // invariants added on top of the proposal: everyone reports to management, one channel includes the human
    expect(t1.channels.some(c => c.members.includes('human'))).toBe(true)
    expect(t1.channels.some(c => c.members.includes('business:collab-p:default') && c.members.includes('management:collab-p:default'))).toBe(true)
    expect(events).toContain('topology/initialized')
    expect(core.specialists.listInstances({ project_id: 'collab-p' }).map(i => i.role).sort()).toEqual(expect.arrayContaining(['scientific', 'engineering', 'business', 'management']))

    // allowed: scientific → engineering via the pair; blocked: business → engineering (business only has its report line to management)
    const m = collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'engineering:collab-p:default', kind: 'finding', text: 'p95 is 4.1s on the 27B model', run_id: run.id })
    expect(m.channel_id).toBe(t1.channels.find(c => c.name === 'sci ↔ eng')!.id)
    expect(() => collab.send({ project_id: 'collab-p', from: 'business:collab-p:default', to: 'engineering:collab-p:default', text: 'ship it' })).toThrow(/no shared channel/)
    expect(events).toContain('message/blocked')
    // inbox digest delivers and marks read (audited)
    const digest = collab.inboxDigest('collab-p', 'engineering:collab-p:default', { run_id: run.id })
    expect(digest).toContain('p95 is 4.1s')
    expect(collab.visible('collab-p', 'engineering:collab-p:default', { unreadOnly: true })).toHaveLength(0)
    expect(events).toContain('message/delivered')
    // the step prompt carries the digest and the reachable colleagues
    // (run the first stage: scripted agents publish; the prompt is what we check)
    const calls: string[] = []
    const orig = core.runAgent.bind(core)
    core.runAgent = async (spec, prompt, attribution, hooks) => { calls.push(prompt); return orig(spec, prompt, attribution, hooks) }
    await engine.executeStageNow(run.id)
    expect(calls.some(p => p.includes('Colleagues you can message'))).toBe(true)

    // change request: business wants a pair to engineering; management + budget approve → v2 applied
    const { request, done } = collab.requestChange({ project_id: 'collab-p', requested_by: 'business:collab-p:default', rationale: 'need direct line for market constraints', channels: [...t1.channels, { id: 'biz-eng', name: 'biz ↔ eng', kind: 'pair', members: ['business:collab-p:default', 'engineering:collab-p:default'], purpose: 'market constraints', cross_project: false }] })
    expect(request.status).toBe('pending')
    const settled = await done
    expect(settled.status).toBe('applied')
    expect(votes.sort()).toEqual(['budget', 'management'])
    expect(collab.topology('collab-p')!.version).toBe(2)
    expect(collab.send({ project_id: 'collab-p', from: 'business:collab-p:default', to: 'engineering:collab-p:default', text: 'ship it' }).channel_id).toBe('biz-eng')
    expect(events).toEqual(expect.arrayContaining(['topology/change-requested', 'topology/vote', 'topology/change-approved', 'topology/changed']))
    // human override rejects a pending request before the agents vote
    const r2 = collab.requestChange({ project_id: 'collab-p', requested_by: 'engineering:collab-p:default', rationale: 'too noisy', channels: t1.channels })
    const dec = collab.decide(r2.request.id, 'rejected', 'human', 'keep v2')
    expect(dec.status).toBe('rejected')
    await r2.done
    expect(collab.topology('collab-p')!.version).toBe(2)

    // worker: spawned by the step owner, runs as a one-shot agent, result stored on the job, audited
    const stepRun = core.store.stepRuns.list({ run_id: run.id })[0]!
    const job = collab.spawnWorker({ actor: stepRun.actor, run: engine.run(run.id), stage_id: stepRun.step_id, step_id: stepRun.step_id, step_run_id: stepRun.id, stage_run_id: stepRun.stage_run_id, process_id: run.process_id, process_version: run.process_version, title: 'extract table', brief: 'pull the numbers', expected: 'a summary', allowTools: [] })
    const finished = await collab.awaitWorker(job.id, 10_000)
    expect(finished.status).toBe('done')
    expect(String(finished.result?.summary)).toContain('Did worker/')
    expect(events).toEqual(expect.arrayContaining(['worker/spawned', 'worker/done']))
    expect(core.store.audit.verify().ok).toBe(true)
  })
})

describe('model tiers and staffing', () => {
  it('staffs personas on a tier, demotes self-service, promotes via the next level', async () => {
    const { services } = makeServices(cooperative, { json: (system) => system.includes('Assign a model tier') ? { tier: 'medium', rationale: 'analysis role' } : { speakers: [] } })
    const { core } = services
    core.models.tiers.splice(0, core.models.tiers.length, { name: 'small', provider: 'test', model: 'fake-small' }, { name: 'medium', provider: 'test', model: 'fake-model' }, { name: 'large', provider: 'test', model: 'fake-large' })
    core.specialists.tiers = core.models.tiers
    const inst = core.specialists.createInstance({ role: 'scientific', project_id: 'p', character_id: 'ada' })
    expect(inst.tier).toBe('medium'); expect(inst.tier_source).toBe('default')
    const staffed = await core.staffing.ensureStaffed(inst)
    expect(staffed.tier_source).toBe('staffing')
    expect(core.store.audit.list({ type: 'persona/staffed' }).length).toBe(1)
    const down = core.staffing.request(inst.id, 'down', 'routine formatting', inst.id)
    expect(down.status).toBe('applied'); expect(core.store.personas.require(inst.id).tier).toBe('small')
    const up = core.staffing.request(inst.id, 'up', 'needs deep reasoning', inst.id)
    expect(up.status).toBe('pending'); expect(up.decider).toBe('management'); expect(up.budget_view).toMatch(/Tier small → medium/)
    expect(() => core.staffing.decide(up.id, 'approved', 'scientific:p:bob', 'no')).toThrow(/may not decide/)
    const decided = core.staffing.decide(up.id, 'approved', 'management', 'justified')
    expect(decided.status).toBe('approved'); expect(core.store.personas.require(inst.id).tier).toBe('medium')
    expect(core.specialists.routeFor({ role: core.specialists.role('scientific'), instance: core.store.personas.require(inst.id) }, core.route()).model).toBe('fake-model')
    expect(core.staffing.pending().length).toBe(0)
  })
})
