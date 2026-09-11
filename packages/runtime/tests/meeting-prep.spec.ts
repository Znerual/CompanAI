/**
 * Preparation over a window: a meeting scheduled for next week prepares in rounds instead of once, revises the same
 * Pre-read, lets the personas write to each other and to contributors, and stops on its ceilings.
 */
import { describe, expect, it } from 'vitest'
import { preReadArtefactId } from '@companai/domain'
import { makeServices, type Script, type ScriptedCall } from './harness.ts'
import type { CompanaiServices } from '../src/index.ts'

const WEEK = 7 * 86_400_000

async function waitJob(services: CompanaiServices, id: string) {
  for (let i = 0; i < 400; i++) {
    const j = services.core.store.jobs.require(id)
    if (j.status === 'done' || j.status === 'failed') return j
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('job did not finish')
}

/** A pre-read writer that says something new every round unless told otherwise. */
function prepServices(script: Script, overrides: Record<string, unknown> = {}) {
  return makeServices(script, { json: () => ({ speakers: [] }), text: () => '' }, {
    meeting: { prepRoundMinSpacingMs: 10, prepRoundMaxSpacingMs: 20, prepRoundDivisor: 12, ...(overrides.meeting as object ?? {}) },
    ...overrides,
  })
}

describe('preparation rounds', () => {
  it('a meeting next week plans many rounds, runs the first and arms the next instead of finishing', async () => {
    let n = 0
    const { services } = prepServices(async () => ({ structured: { pre_read_md: `## Position\nround ${++n}` } }), { meeting: { prepRounds: 4 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    const m = meetings.meeting(meeting.id)
    expect(m.prep?.rounds).toBe(4)
    expect(m.prep?.round).toBe(1)
    expect(m.status).toBe('preparing')
    expect(m.prep?.next_at).toBeGreaterThan(Date.now() - 1000)
    expect(m.prep?.stopped).toBeUndefined()
  })

  it('a meeting with no date still prepares exactly once and is ready', async () => {
    const { services } = prepServices(async () => ({ structured: { pre_read_md: '## Position\nnow' } }))
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Status of the run', participants: ['business'], project_id: 'qwen-eval' })
    await waitJob(services, job!.id)
    const m = meetings.meeting(meeting.id)
    expect(m.prep).toMatchObject({ rounds: 1, round: 1, stopped: 'rounds' })
    expect(m.status).toBe('ready')
  })

  it('every round revises the same Pre-read artefact in place', async () => {
    let n = 0
    const { services } = prepServices(async () => ({ structured: { pre_read_md: `## Position\nround ${++n}` } }), { meeting: { prepRounds: 3 } })
    const { meetings, core } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    const first = preReadArtefactId(meetings.meeting(meeting.id).participants[0]!)!
    meetings.disarmPrep(meeting.id)
    await waitJob(services, meetings.runRound(meeting.id).job.id)
    const after = meetings.meeting(meeting.id)
    expect(preReadArtefactId(after.participants[0]!)).toBe(first)
    const art = core.store.artefacts.require(first)
    expect(art.revision).toBe(1)
    expect(art.content).toContain('round 2')
    expect(art.content).not.toContain('round 1')
    expect(core.store.audit.list({ type: 'artefact/revised' }).length).toBeGreaterThan(0)
    // The deck is revised in place too, so its id stays citable for the whole window.
    expect(after.deck_artefact_id).toBe(meetings.meeting(meeting.id).deck_artefact_id)
    expect(core.store.artefacts.require(after.deck_artefact_id!).content).toContain('**Prep round:** 2/3')
  })

  it('never publishes the narration of a persona that researched but submitted nothing', async () => {
    // A tool-using model talks between its calls ("Now let me read the repo"). That is a plan, not a Pre-read.
    const { services } = prepServices(async () => ({ text: 'Good start. Now let me dig into the drone-detector repo itself.' }))
    const { meetings, core } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Detection — what do we already have?', participants: ['engineering'], project_id: 'qwen-eval' })
    await waitJob(services, job!.id)
    const art = core.store.artefacts.list({ meeting_id: meeting.id }).find(a => a.title.startsWith('Pre-read'))!
    expect(art.content).not.toContain('drone-detector repo')
    expect(art.content).toContain('no pre-read this round')
    expect(core.store.audit.list({ type: 'meeting/pre-read-failed' })).toHaveLength(1)
  })

  it('keeps the Pre-read of an earlier round when a later one submits nothing', async () => {
    let n = 0
    const { services } = prepServices(async call => (call.spec.label.startsWith('pre-read/') && ++n > 1
      ? { text: 'Let me check the findings registry first.' }
      : { structured: { pre_read_md: '## Position\nthe evaluation contract must be locked first' } }), { meeting: { prepRounds: 3 } })
    const { meetings, core } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Detection — what do we already have?', participants: ['engineering'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    for (let i = 0; i < 2; i++) await waitJob(services, meetings.prepare(meeting.id, 'human').job.id)
    const id = preReadArtefactId(meetings.meeting(meeting.id).participants[0]!)!
    const art = core.store.artefacts.require(id)
    expect(art.content).toContain('evaluation contract must be locked')
    expect(art.content).not.toContain('findings registry')
  })

  it('a persona that says no_change twice rests in the rounds that follow', async () => {
    const calls: ScriptedCall[] = []
    const { services } = prepServices(async call => {
      calls.push(call)
      return calls.length === 1 ? { structured: { pre_read_md: '## Position\nsaid it all' } } : { structured: { no_change: true } }
    }, { meeting: { prepRounds: 5 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    meetings.disarmPrep(meeting.id)
    await waitJob(services, meetings.runRound(meeting.id).job.id)
    await waitJob(services, meetings.runRound(meeting.id).job.id)
    const m = meetings.meeting(meeting.id)
    expect(m.prep?.converged).toEqual(['business:qwen-eval:default'])
    // Everybody converged, so preparation is over before the window ended — and the human's inbox item is due.
    expect(m.prep?.stopped).toBe('converged')
    expect(m.status).toBe('ready')
    expect(preReadArtefactId(m.participants[0]!)).toBeTruthy()
  })

  it('stops on the turn ceiling — the bound that bites when every endpoint is free', async () => {
    const { services } = prepServices(async () => ({ structured: { pre_read_md: '## Position\nmore' } }), { meeting: { prepRounds: 8, prepMaxTurns: 2 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business', 'scientific'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    const m = meetings.meeting(meeting.id)
    expect(m.prep?.turns).toBe(2)
    expect(m.prep?.stopped).toBe('turns')
    expect(m.status).toBe('ready')
    expect(m.prep?.round).toBe(1)
  })

  it('offers a worker from the second round on, never in the first and never in the last two', async () => {
    const tools: Record<number, string[]> = {}
    let round = 0
    const { services } = prepServices(async call => {
      if (call.spec.label.startsWith('pre-read/')) tools[++round] = (call.spec.scopedTools ?? []).map(t => t.name)
      return { structured: { pre_read_md: `## Position\nround ${round}` } }
    }, { meeting: { prepRounds: 4 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    meetings.disarmPrep(meeting.id)
    for (let i = 0; i < 3; i++) { await waitJob(services, meetings.runRound(meeting.id).job.id); meetings.disarmPrep(meeting.id) }
    expect(tools[1]).not.toContain('companai_spawn_worker')
    expect(tools[2]).toContain('companai_spawn_worker')
    expect(tools[3]).not.toContain('companai_spawn_worker')
    expect(tools[4]).not.toContain('companai_spawn_worker')
  })

  it('lets a preparing persona write to participants and contributors, and to nobody else', async () => {
    let seen: ScriptedCall | undefined
    const { services } = prepServices(async call => { if (!seen && call.spec.label.startsWith('pre-read/')) seen = call; return { structured: { pre_read_md: '## Position\nasked around' } } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business', 'scientific'], contributors: ['budget'], project_id: 'qwen-eval' })
    await waitJob(services, job!.id)
    const m = meetings.meeting(meeting.id)
    expect(m.contributors.map(c => c.actor)).toEqual(['budget:qwen-eval:default'])
    // A contributor writes no Pre-read of its own and never joins the room.
    expect(m.participants.map(p => p.actor)).not.toContain('budget:qwen-eval:default')
    const names = (seen?.spec.scopedTools ?? []).map(t => t.name)
    expect(names).toContain('companai_send_message')
    expect(names).toContain('companai_await_reply')
    const send = (seen?.spec.scopedTools ?? []).find(t => t.name === 'companai_send_message')!
    expect(send.description).toContain('budget:qwen-eval:default')
    const refused = await (send as unknown as { execute: (a: unknown, e: unknown) => Promise<string> }).execute({ to: 'engineering:qwen-eval:default', kind: 'request', text: 'hi' }, {})
    expect(refused).toContain('only write to the people preparing this meeting')
  })

  it('starting early opens the room and arms no further round', async () => {
    const { services } = prepServices(async () => ({ structured: { pre_read_md: '## Position\nround' } }), { meeting: { prepRounds: 6 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    expect(meetings.meeting(meeting.id).status).toBe('preparing')
    const live = await meetings.start(meeting.id)
    expect(live.status).toBe('live')
    expect(live.prep?.round).toBe(1)
    expect(live.prep?.rounds).toBe(6)
  })

  it('re-arms the outstanding round after a restart instead of preparing from zero', async () => {
    const { services } = prepServices(async () => ({ structured: { pre_read_md: '## Position\nround' } }), { meeting: { prepRounds: 5 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    meetings.disarmPrep(meeting.id)
    expect(meetings.resumePrep()).toEqual([meeting.id])
    expect(meetings.meeting(meeting.id).prep?.round).toBe(1)
  })

  it('preparing again resumes the window instead of resetting the round counter and the ceilings', async () => {
    const { services } = prepServices(async () => ({ structured: { pre_read_md: '## Position\nround' } }), { meeting: { prepRounds: 5 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    meetings.disarmPrep(meeting.id)
    await waitJob(services, meetings.runRound(meeting.id).job.id)
    meetings.disarmPrep(meeting.id)
    const before = meetings.meeting(meeting.id).prep!
    expect(before.round).toBe(2)
    await waitJob(services, meetings.prepare(meeting.id).job.id)
    const after = meetings.meeting(meeting.id).prep!
    expect(after.round).toBe(3)
    expect(after.turns).toBeGreaterThanOrEqual(before.turns)
  })

  it('a preparation stopped by a ceiling arms no refresh — the budget is not reset by waiting', async () => {
    const { services } = prepServices(async () => ({ structured: { pre_read_md: '## Position\nmore' } }), { meeting: { prepRounds: 8, prepMaxTurns: 1 } })
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await waitJob(services, job!.id)
    const m = meetings.meeting(meeting.id)
    expect(m.prep?.stopped).toBe('turns')
    expect(m.prep?.next_at).toBeUndefined()
  })

  it('a round that finishes after an early start posts its Pre-read into the live room', async () => {
    let release = () => {}
    const held = new Promise<void>(r => { release = r })
    const { services } = prepServices(async call => {
      if (call.spec.label.startsWith('pre-read/')) await held
      return { structured: { pre_read_md: '## Position\nlanded late' } }
    }, { meeting: { prepRounds: 3 } })
    const { meetings, core } = services
    const injected: string[] = []
    const orig = core.createPersistentAgent.bind(core)
    core.createPersistentAgent = (async (spec: never, attr: never) => {
      const agent = await orig(spec, attr)
      return { ...agent, get sessionId() { return agent.sessionId }, inject: (t: string) => { injected.push(t); return agent.inject(t) } }
    }) as never
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval', scheduled_at: Date.now() + WEEK })
    await meetings.start(meeting.id)
    release()
    await waitJob(services, job!.id)
    expect(injected.some(t => t.startsWith('[pre-read you wrote'))).toBe(true)
    expect(core.store.audit.list({ type: 'meeting/pre-read-ready' }).length).toBe(1)
    // Nothing further is armed once the room is open.
    expect(meetings.meeting(meeting.id).prep?.next_at).toBeUndefined()
  })
})

describe('who the room is waiting for', () => {
  it('names the participant that is thinking, and lets go of it when the turn is over', async () => {
    const seen: { actor: string; state: string }[][] = []
    let services!: CompanaiServices
    const made = prepServices(async call => {
      // Captured from inside the turn: this is exactly the moment the room looks silent to the human.
      if (call.spec.label.startsWith('meeting/')) seen.push(services.meetings.workingOn(call.attribution.meeting_id!).map(w => ({ actor: w.actor, state: w.state })))
      return { text: 'The evaluation contract comes first.' }
    })
    services = made.services
    const { meetings } = services
    const { meeting, job } = meetings.schedule({ agenda_md: 'Detection — where do we stand?', participants: ['engineering'], project_id: 'qwen-eval' })
    await waitJob(services, job!.id)
    await meetings.start(meeting.id)
    await meetings.say(meeting.id, 'What do you need to start?').done
    expect(seen.some(rows => rows.some(r => r.actor.startsWith('engineering:') && r.state === 'thinking'))).toBe(true)
    expect(meetings.workingOn(meeting.id)).toEqual([])
  })
})
