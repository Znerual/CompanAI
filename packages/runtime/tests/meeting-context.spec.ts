import { describe, expect, it } from 'vitest'
import { callTool, makeServices, type Script } from './harness.ts'
import { recentTurnLines } from '../src/meetings.ts'
import type { AgentSpec } from '../src/agents.ts'

/** Each participant writes a pre-read of its own length; the room itself answers in one line. */
const BRIEFS: Record<string, string> = {
  scientific: `## Position\nThe evidence gap is the falsifier.\n${'S'.repeat(6000)}`,   // longer than OWN_BRIEF_CHARS
  engineering: '## Position\nApprove the frame; no claim ships without a capability card.',
  budget: '## Position\nNeeds a per-stage cap above the governor default.',
}
const script: Script = async call => {
  const role = call.spec.label.split('/')[2]?.split(':')[0] ?? ''
  if (call.spec.label.startsWith('pre-read/')) return { structured: { pre_read_md: BRIEFS[role] ?? 'placeholder', questions: [] } }
  if (call.spec.label.startsWith('meeting/')) return { text: 'Noted.' }
  return { text: 'ok' }
}

async function liveMeeting() {
  const { services } = makeServices(script, {
    json: (system: string) => system.includes('facilitate') ? { speakers: [] } : { summary_md: 'Agreed.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] },
    text: () => 'No further questions.',
  })
  const specs: AgentSpec[] = []
  const injected: string[] = []
  const orig = services.core.createPersistentAgent.bind(services.core)
  services.core.createPersistentAgent = (async (spec: AgentSpec, attr: never) => {
    specs.push(spec)
    const agent = await orig(spec, attr)
    return { ...agent, get sessionId() { return agent.sessionId }, inject: (text: string) => { injected.push(text); return agent.inject(text) } }
  }) as never
  const { meeting } = services.meetings.schedule({ title: 'Funding frame', agenda_md: 'Which calls fit our fingerprint work?', participants: ['scientific', 'engineering', 'budget'], prepare: false })
  await services.meetings.prepare(meeting.id).done
  await services.meetings.start(meeting.id)
  // `meeting/<id>/<actor>`; a meeting without a project resolves an actor to its bare role
  const promptOf = (role: string) => specs.find(s => s.label.startsWith('meeting/') && (s.label.split('/')[2] ?? '').startsWith(role))!.persona
  return { services, meeting: services.meetings.meeting(meeting.id), promptOf, specs, injected }
}

/** A memory the persona is meant to recall, scoped the way reflection writes them at a gate. */
async function remember(services: ReturnType<typeof makeServices>['services'], owner: string, opts: { title: string; content: string; specificity?: 'general' | 'process' | 'stage'; process_id?: string; stage_id?: string }) {
  const { core } = services
  core.store.knowledge.put({
    id: `kn_${opts.title.replace(/\W+/g, '').slice(0, 12)}${Math.random().toString(36).slice(2, 6)}`, title: opts.title, content: opts.content, kind: 'lesson',
    scope: 'instance', owner, specificity: opts.specificity ?? 'general', status: 'active', source: 'reflection', significance: 0.9, tags: [], review_count: 0, created_by: owner,
    created_at: Date.now(), origin: {}, ...(opts.process_id ? { process_id: opts.process_id } : {}), ...(opts.stage_id ? { stage_id: opts.stage_id } : {}),
  } as never, await core.embeddings.embed(`${opts.title} ${opts.content}`))
}

describe('what a meeting participant is actually told', () => {
  it('gives every participant its own pre-read in full and its colleagues’ in short, with the artefact to read the rest', async () => {
    const { meeting, promptOf } = await liveMeeting()
    const eng = promptOf('engineering')
    // its own brief, whole, named as its own
    expect(eng).toContain('Your pre-read (you wrote this before the meeting)')
    expect(eng).toContain('no claim ships without a capability card')
    // the colleagues', with their names — this is what the 5 000-char deck cut used to drop
    expect(eng).toContain('Pre-reads of your colleagues')
    expect(eng).toContain('Budget & Resource Controller')
    expect(eng).toContain('per-stage cap above the governor default')
    expect(eng).toContain('Scientific & Research Lead')
    // the agenda is in the prompt once, at the top, and the deck is reachable by id instead of pasted
    expect(eng).toContain('Which calls fit our fingerprint work?')
    expect(eng).not.toContain('Deck (pre-reads)')
    expect(eng).toContain(meeting.deck_artefact_id!)
    expect(eng).toContain('companai_read_artefact')
  })

  it('shortens an oversized pre-read instead of dropping it, and says where the rest is', async () => {
    const { meeting, promptOf } = await liveMeeting()
    const sci = promptOf('scientific')
    const brief = meeting.participants.find(p => p.actor.startsWith('scientific'))!.pre_read_artefact_id!
    expect(sci).toContain('The evidence gap is the falsifier')          // its own, kept
    expect(sci).toContain('read the rest with companai_read_artefact')  // …but shortened
    expect(sci).toContain(brief)
    // a colleague reading it gets the short form, not 6 000 characters of it
    const eng = promptOf('engineering')
    expect(eng.match(/S{1000,}/)?.[0].length ?? 0).toBeLessThan(1400)
    expect(sci.match(/S{1000,}/)?.[0].length ?? 0).toBeLessThan(4100)
  })

  it('a rejoining participant gets whole turns, oldest dropped — never a turn clipped mid-sentence', () => {
    const name = (a: string) => a
    const turns = [
      { speaker: 'a', text: 'x'.repeat(500) },
      { speaker: 'b', text: 'y'.repeat(500) },
      { speaker: 'human', text: 'z'.repeat(500) },
    ]
    const tight = recentTurnLines(turns, name, 1200)
    expect(tight.omitted).toBe(1)                        // the oldest is dropped…
    expect(tight.text).not.toContain('x'.repeat(500))
    expect(tight.text).toContain('y'.repeat(500))        // …the rest are whole
    expect(tight.text).toContain('z'.repeat(500))
    const roomy = recentTurnLines(turns, name, 12_000)
    expect(roomy.omitted).toBe(0)
    expect(roomy.text.split('\n')).toHaveLength(3)
    // one turn larger than the whole budget is still handed over whole rather than cut
    const huge = recentTurnLines([{ speaker: 'a', text: 'q'.repeat(20_000) }], name, 1200)
    expect(huge.omitted).toBe(0)
    expect(huge.text).toContain('q'.repeat(20_000))
    expect(recentTurnLines([], name, 1200)).toEqual({ text: '', omitted: 0 })
  })

  it('recalls what the persona learned, including the memories written about the linked process', async () => {
    const { services } = makeServices(script, {
      json: (system: string) => system.includes('facilitate') ? { speakers: [] } : { summary_md: 'Agreed.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] },
      text: () => 'No further questions.',
    })
    const specs: AgentSpec[] = []
    const orig = services.core.createPersistentAgent.bind(services.core)
    services.core.createPersistentAgent = (async (spec: AgentSpec, attr: never) => { specs.push(spec); return orig(spec, attr) }) as never
    const { core, meetings } = services
    core.specialists.createProject({ id: 'mem-p', display_name: 'Memory project' })
    const inst = core.specialists.resolveActor('scientific', 'mem-p')
    // Two lessons about the same subject as the agenda (recall is a similarity search): one general, one written about
    // a specific process. Only the second depends on the meeting naming its linked process.
    await remember(services, inst.instance!.id, { title: 'An evidence stage without a strong baseline is rejected', content: 'Every evidence stage we ran without a strong baseline was sent back at the gate.' })
    await remember(services, inst.instance!.id, { title: 'experiment-series requires the baseline before the evidence stage', content: 'In experiment-series the evidence stage requires a strong baseline first, or the gate rejects it.', specificity: 'process', process_id: 'experiment-series' })
    const promptFor = (id: string) => specs.find(s => s.label.startsWith(`meeting/${id}/`))!.persona
    const agenda = 'Should the evidence stage require a strong baseline?'

    const linked = meetings.schedule({ title: 'Process change', agenda_md: agenda, participants: ['scientific'], project_id: 'mem-p', linked_process_id: 'experiment-series', prepare: false }).meeting
    await meetings.prepare(linked.id).done
    await meetings.start(linked.id)
    const withProcess = promptFor(linked.id)
    expect(withProcess).toContain('Your relevant memory')
    expect(withProcess).toContain('without a strong baseline is rejected')                    // the general lesson
    expect(withProcess).toContain('experiment-series requires the baseline')                  // …and the process-scoped one

    // The same agenda without the link: the general lesson still applies, the process-specific one is not this
    // meeting's business. That one used to be dropped even when the meeting WAS about that process.
    const unlinked = meetings.schedule({ title: 'Same question, no process linked', agenda_md: agenda, participants: ['scientific'], project_id: 'mem-p', prepare: false }).meeting
    await meetings.prepare(unlinked.id).done
    await meetings.start(unlinked.id)
    expect(promptFor(unlinked.id)).toContain('without a strong baseline is rejected')
    expect(promptFor(unlinked.id)).not.toContain('experiment-series requires the baseline')
  })

  it('recalls again for what the room turns to, and never repeats a memory it already gave', async () => {
    const prompts: string[] = []
    const { services } = makeServices(async call => {
      if (call.spec.label.startsWith('pre-read/')) return { structured: { pre_read_md: 'placeholder', questions: [] } }
      if (call.spec.label.startsWith('meeting/')) { prompts.push(call.prompt); return { text: 'Noted.' } }
      return { text: 'ok' }
    }, {
      json: (system: string) => system.includes('facilitate') ? { speakers: [] } : { summary_md: 'Agreed.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] },
      text: () => 'No further questions.',
    })
    const specs: AgentSpec[] = []
    const orig = services.core.createPersistentAgent.bind(services.core)
    services.core.createPersistentAgent = (async (spec: AgentSpec, attr: never) => { specs.push(spec); return orig(spec, attr) }) as never
    const { core, meetings } = services
    core.specialists.createProject({ id: 'drift-p', display_name: 'Drift' })
    const inst = core.specialists.resolveActor('scientific', 'drift-p')
    // A lesson with no word in common with the agenda: only a later question can surface it.
    await remember(services, inst.instance!.id, { title: 'Clause 7 forbids redistributing the licensed corpus', content: 'Clause 7 of the licence forbids redistributing the corpus to a partner; one proposal had to be rewritten.' })
    const { meeting } = meetings.schedule({ title: 'Funding frame', agenda_md: 'Which grant deadlines suit our schedule?', participants: ['scientific'], project_id: 'drift-p', prepare: false })
    await meetings.prepare(meeting.id).done
    await meetings.start(meeting.id)
    // the agenda did not bring it up, so it is not in the system prompt
    expect(specs.find(x => x.label.startsWith('meeting/'))!.persona).not.toContain('Clause 7')

    await meetings.say(meeting.id, 'May we redistribute the licensed corpus to a partner?').done
    const first = prompts.at(-1)!
    expect(first, 'the question recalls what the agenda did not').toContain('What you remember about this')
    expect(first).toContain('Clause 7')

    // asked again, the same memory is not handed over twice: the session already holds it
    await meetings.say(meeting.id, 'And redistributing the licensed corpus to a second partner?').done
    expect(prompts.at(-1)!).not.toContain('Clause 7')
  })

  it('the pre-reads reach a room that is already live, with the same budgets', async () => {
    const { services, meeting, injected } = await liveMeeting()
    await services.meetings.prepare(meeting.id).done   // re-prepare while live
    const notes = injected.filter(t => t.startsWith('[pre-read'))
    expect(notes.length).toBeGreaterThan(0)
    expect(notes.some(t => t.startsWith('[pre-read you wrote'))).toBe(true)
    expect(notes.some(t => /^\[pre-read from /.test(t))).toBe(true)
    for (const n of notes) expect(n).toMatch(/artefact art_\w+/)
  })
})

describe('a turn with its tools closed can still report', () => {
  it('keeps companai_submit callable so a wrapped-up pre-read hands back a brief, not narration', async () => {
    const seen: { toolsClosed?: string; submitted?: boolean }[] = []
    const { services } = makeServices(async (call, tools) => {
      if (!call.spec.label.startsWith('pre-read/')) return { text: 'ok' }
      // First turn: spend the budget on lookups and answer nothing. Second turn: tools are closed, so submit.
      const closed = Boolean(call.toolsClosed)
      seen.push({ ...(call.toolsClosed ? { toolsClosed: call.toolsClosed } : {}), submitted: closed })
      if (!closed) { await callTool(tools, 'companai_catalogue_search', { query: 'anything' }); return { text: '' } }
      return { structured: { pre_read_md: '## Position\nWritten after the budget ran out.', questions: ['Is the deadline confirmed?'] } }
    }, {
      json: (system: string) => system.includes('facilitate') ? { speakers: [] } : { summary_md: 'x', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] },
      text: () => 'q',
    })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ title: 'Wrapped', agenda_md: 'A', participants: ['scientific'], prepare: false })
    await meetings.prepare(meeting.id).done
    const brief = core.store.artefacts.list({ meeting_id: meeting.id }, { limit: 20 }).find(a => a.title.startsWith('Pre-read'))!
    expect(brief.content).toContain('Written after the budget ran out')
    expect(brief.content).toContain('Is the deadline confirmed?')
    expect(seen.map(x => x.submitted)).toEqual([false, true])
    expect(seen[1]!.toolsClosed).toMatch(/companai_submit still works/)
  })
})

describe('minutes the minute-taker could not write', () => {
  it('says so in the minutes and in the audit instead of handing back a bare transcript', async () => {
    const { services } = makeServices(async () => ({ text: 'We should lock the evaluation contract first.' }), {
      json: () => { throw new Error('utility endpoint refused the connection') },
    })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — where do we stand?', participants: ['engineering'], project_id: 'qwen-eval', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What do you need to start?').done
    const { summary_artefact_id } = await meetings.close(meeting.id)
    const minutes = core.store.artefacts.require(summary_artefact_id!)
    expect(minutes.content).toContain('transcript only')
    expect(minutes.content).toContain('refused the connection')
    expect(core.store.audit.list({ type: 'meeting/minutes-degraded' })).toHaveLength(1)
  })
})

describe('who answers whom', () => {
  it('follows every exchange a round opens, not only the first one', async () => {
    // Two speakers answer in parallel and each hands to a different colleague. Only the first hand-over used to be
    // followed: the second colleague was addressed by name and never heard about it.
    const { services } = makeServices(async (call) => {
      const label = String((call.spec as { label?: string }).label ?? '')
      if (label.includes('/engineering')) return { text: '@software_engineer must land the two PRs first.' }
      if (label.includes('/scientific')) return { text: '@budget has to confirm the cap before I freeze the protocol.' }
      return { text: 'Understood, on it.' }
    }, { json: (system: string) => system.includes('facilitate') ? { speakers: ['engineering:drone-p:default', 'scientific:drone-p:default'] } : {}, text: () => '' })
    const { meetings } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — what is missing?', participants: ['engineering', 'scientific', 'software_engineer', 'budget'], project_id: 'drone-p', prepare: false })
    await meetings.start(meeting.id)
    const said = meetings.say(meeting.id, 'What is missing?')
    await said.done
    const cross = meetings.turns(meeting.id).filter(t => t.kind === 'crosstalk' && t.round === said.round)
    expect(cross.map(t => t.speaker).sort()).toEqual(['budget:drone-p:default', 'software_engineer:drone-p:default'])
    // …and each crosstalk turn says which colleague it answers, which is what the room shows.
    expect(cross.map(t => t.addressed_to).sort()).toEqual(['engineering:drone-p:default', 'scientific:drone-p:default'])
  })

  it('says so when the room addresses a colleague who is not in the meeting', async () => {
    const { services } = makeServices(async () => ({ text: '@librarian has the licence file; I cannot answer without it.' }),
      { json: (system: string) => system.includes('facilitate') ? { speakers: ['engineering:drone-p:default'] } : {}, text: () => '' })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — licences', participants: ['engineering'], project_id: 'drone-p', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'Who has the licence?').done
    const note = meetings.turns(meeting.id).find(t => t.kind === 'system' && t.text.includes('not in this meeting'))
    expect(note?.text).toContain('@librarian')
    expect(core.store.audit.list({ type: 'meeting/addressed-absent' })).toHaveLength(1)
  })

  it('gives the floor first to a colleague the last round addressed without an answer', async () => {
    // The facilitator always picks engineering, and crosstalk is off — so being named is the only thing that can
    // bring budget into the conversation.
    const { services } = makeServices(async (call) => {
      const label = String((call.spec as { label?: string }).label ?? '')
      if (label.includes('/engineering')) return { text: '@budget, is the cap confirmed?' }
      return { text: 'Confirmed: the cap is $1000.' }
    }, { json: (system: string) => system.includes('facilitate') ? { speakers: ['engineering:drone-p:default'] } : {}, text: () => '' })
    const { meetings } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — the cap', participants: ['engineering', 'budget'], project_id: 'drone-p', settings: { max_speakers_per_turn: 1, allow_crosstalk: false }, prepare: false })
    // The opening round: engineering asks budget, who cannot answer in it.
    await meetings.start(meeting.id)
    await new Promise(r => setTimeout(r, 0))
    const next = await meetings.say(meeting.id, 'And?').done
    expect(next[0]!.speaker, 'the colleague named in the last round answers first').toBe('budget:drone-p:default')
  })
})

describe('a meeting that decides to start something', () => {
  it('starts exactly the run it put on the record when it is closed', async () => {
    const { services } = makeServices(async (call, tools) => {
      if (tools.has('companai_propose_run') && call.prompt.includes('What should we start')) {
        await callTool(tools, 'companai_propose_run', { process_id: 'research-to-product', brief: 'Beat the YOLO26-large baseline on the fixed FlyingDrones split.', budget_cap_usd: 12, staffing: ['engineering'], rationale: 'the evaluation contract fits this process' })
        return { text: 'Recorded: research-to-product, cap $12.' }
      }
      return { text: 'Agreed.' }
    }, { json: () => ({ summary_md: 'We agreed to start.', decisions: ['Start research-to-product'], actions: [], guidelines: [], adaptations: [], ideas: [] }) })
    const { meetings, engine, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'New project: drone detection', participants: ['engineering'], project_id: 'drone-p', purpose: 'new_project', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What should we start?').done
    expect(meetings.meeting(meeting.id).commitments.map(c => c.process_id)).toEqual(['research-to-product'])

    const closed = await meetings.close(meeting.id)
    expect(closed.run_id, 'closing the meeting starts the run it proposed').toBeDefined()
    const run = engine.run(closed.run_id!)
    expect(run.process_id).toBe('research-to-product')
    expect(run.budget_cap_usd).toBe(12)
    expect(run.run_context.topic).toContain('FlyingDrones')
    expect(run.run_context.source_meeting_id).toBe(meeting.id)
    // A project with no decided topology yet: the run waits and project-start runs ahead of it.
    expect(run.state).toBe('waiting_project_start')
    expect(core.store.runs.list({}).some(r => r.process_id === 'project-start' && r.project_id === 'drone-p')).toBe(true)
    expect(meetings.meeting(meeting.id).linked_run_id).toBe(run.id)
  })

  it('starts it once when two colleagues put the same thing on the record', async () => {
    const { services } = makeServices(async (call, tools) => {
      if (tools.has('companai_propose_run')) {
        // Both personas propose the same process, and one of them proposes it twice: one run, not three.
        const r1 = await callTool(tools, 'companai_propose_run', { process_id: 'research-to-product', brief: 'Beat the baseline.', start: 'now' })
        const r2 = await callTool(tools, 'companai_propose_run', { process_id: 'research-to-product', brief: 'Beat the baseline on the fixed split.', start: 'now' })
        return { text: `${String(r1)} | ${String(r2)}` }
      }
      return { text: 'Agreed.' }
    }, { json: (system: string) => system.includes('facilitate') ? { speakers: ['engineering:drone-p:default', 'scientific:drone-p:default'] } : { summary_md: 'Started.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] } })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'New project: drone detection', participants: ['engineering', 'scientific'], project_id: 'drone-p', purpose: 'new_project', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What should we start?').done
    const commitments = meetings.meeting(meeting.id).commitments
    expect(commitments).toHaveLength(1)
    expect(commitments[0]!.status).toBe('started')
    expect(core.store.runs.list({}).filter(r => r.process_id === 'research-to-product')).toHaveLength(1)
    expect(core.store.audit.list({ type: 'meeting/commitment-duplicate' }).length).toBeGreaterThan(0)
  })

  it('does not start anything when the room put nothing on the record', async () => {
    const { services } = makeServices(async () => ({ text: 'We talked about it.' }), { json: () => ({ summary_md: 'Talked.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] }) })
    const { meetings } = services
    const { meeting } = meetings.schedule({ agenda_md: 'New project: drone detection', participants: ['engineering'], project_id: 'drone-p', purpose: 'new_project', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What should we start?').done
    expect((await meetings.close(meeting.id)).run_id).toBeUndefined()
  })
})

describe('a meeting always ends in work', () => {
  it('asks the owner of an agreed action for it, without anyone calling a tool', async () => {
    const { services } = makeServices(async () => ({ text: 'Engineering should pin the baseline.' }), {
      json: () => ({ summary_md: 'Agreed.', decisions: [], actions: [{ text: 'Pin the YOLO26-large baseline and publish the config', owner: 'engineering' }], guidelines: [], adaptations: [], ideas: [] }),
    })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — where do we stand?', participants: ['engineering'], project_id: 'qwen-eval', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What is missing?').done
    const closed = await meetings.close(meeting.id)
    const task = closed.commitments!.find(c => c.kind === 'task')!
    expect(task.status).toBe('started')
    const asked = core.store.messages.require(task.message_id!)
    expect(asked.kind).toBe('request')
    expect(asked.to).toContain('engineering:')
    expect(asked.text).toContain('Pin the YOLO26-large baseline')
  })

  it('starts work during the meeting when the room already knows it is needed', async () => {
    const { services } = makeServices(async (call, tools) => {
      if (tools.has('companai_assign_task') && call.prompt.includes('Who checks the licence')) {
        await callTool(tools, 'companai_assign_task', { to: 'engineering', task: 'Check the licence of the FlyingDrones split', start: 'now' })
        return { text: 'Asked engineering already.' }
      }
      return { text: 'Fine.' }
    }, { json: () => ({ summary_md: 'Done.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] }) })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — licences', participants: ['scientific'], project_id: 'qwen-eval', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'Who checks the licence?').done
    // Already a request, while the meeting is still live.
    const live = meetings.meeting(meeting.id).commitments[0]!
    expect(live.status).toBe('started')
    expect(meetings.meeting(meeting.id).status).toBe('live')
    expect(core.store.messages.require(live.message_id!).text).toContain('Check the licence')
  })

  it('records that a meeting handed nothing on', async () => {
    const { services } = makeServices(async () => ({ text: 'Nothing to add.' }), { json: () => ({ summary_md: 'Nothing.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] }) })
    const { meetings, core } = services
    const { meeting } = meetings.schedule({ agenda_md: 'Detection — anything new?', participants: ['engineering'], project_id: 'qwen-eval', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'Anything new?').done
    await meetings.close(meeting.id)
    expect(core.store.audit.list({ type: 'meeting/no-outcome' })).toHaveLength(1)
  })
})

describe('the goal comes from the meeting, not from a form', () => {
  it('sets the project goal from the minutes when the project has none', async () => {
    const { services } = makeServices(async () => ({ text: 'We want to beat the published baseline.' }), {
      json: () => ({ summary_md: 'Agreed.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [], project_goal: 'Beat the YOLO26-large baseline on the fixed FlyingDrones split and publish the evaluation.' }),
    })
    const { meetings, core } = services
    core.specialists.createProject({ id: 'goal-p', display_name: 'Drone detection' })
    const { meeting } = meetings.schedule({ agenda_md: 'What is this project for?', participants: ['management'], project_id: 'goal-p', purpose: 'new_project', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What are we trying to do?').done
    await meetings.close(meeting.id)

    expect(core.store.projects.require('goal-p').goal).toContain('FlyingDrones')
    expect(core.store.audit.list({ type: 'project/goal-set' })).toHaveLength(1)
    // The room is told, so the goal is not a silent side effect of closing.
    expect(meetings.turns(meeting.id).some(t => t.text.includes('The goal of Drone detection is now'))).toBe(true)
  })

  it('does not overwrite a goal a project already has unless the meeting was called for it', async () => {
    const summary = { summary_md: 'x', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [], project_goal: 'Something else entirely' }
    const { services } = makeServices(async () => ({ text: 'ok' }), { json: () => summary })
    const { meetings, core } = services
    core.specialists.createProject({ id: 'goal-p', display_name: 'Drone detection' })
    core.specialists.updateProject('goal-p', { goal: 'The goal we already had' })
    const { meeting } = meetings.schedule({ agenda_md: 'Status', participants: ['management'], project_id: 'goal-p', prepare: false })
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'How are we doing?').done
    await meetings.close(meeting.id)
    expect(core.store.projects.require('goal-p').goal).toBe('The goal we already had')
  })
})
