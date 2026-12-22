/** A caller cannot record what it does under another person's name. */
import { describe, expect, it } from 'vitest'
import { CompanaiApi } from '../src/api.ts'
import { registerCompanaiTools } from '../src/tools.ts'
import { makeServices } from './harness.ts'

const YAML = `
id: one-gate
display_name: One gate
version: "0.1.0"
stages:
  - id: only
    display_name: Only
    owner: scientific
    metadata: { description: d }
    purpose: p
    description: d
    goal: g
    significance: s
    gate: { type: management, decided_by: human, require_artefact: false }
    steps:
      - { id: work, name: Work, agent_role: scientific }
    ends_line: true
`

function api(identity = true) {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
  const { core, engine, decisions, meetings, autonomy } = services
  core.applyConfig({ ...core.config, identity: { ...core.config.identity, enabled: identity } })
  const a = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
  engine.registerProcess(YAML, 'test', 'human')
  const anna = core.operators.identify({ 'remote-user': 'anna' })
  const bert = core.operators.identify({ 'remote-user': 'bert' })
  // Through `invoke`, the one path every HTTP and batched call takes.
  const call = (op: string, params: Record<string, unknown>) => core.operators.run(anna, () => (a as unknown as { invoke: (o: string, p: Record<string, unknown>) => Promise<{ status: number; body: { ok: boolean; value?: unknown; error?: { code: string } } }> }).invoke(op, params))
  const gate = async () => {
    const run = engine.createRun({ process_id: 'one-gate', initiator: 'human', run_context: {} })
    return (await engine.proposeGate(run.id, { proposer: 'scientific' })).id
  }
  return { call, gate, core, decisions, anna, bert }
}

describe('who a gate was decided by', () => {
  it('refuses a decision in another person\'s name and records nothing', async () => {
    const { call, gate, core, decisions } = api()
    const id = await gate()
    const r = await call('proposals.decide', { id, outcome: 'approved', reason: 'ok', decided_by: 'human:bert' })
    expect(r.status).toBe(403)
    expect(r.body.error?.code).toBe('FORBIDDEN')
    expect(decisions.proposal(id).status).toBe('pending')
    expect(core.store.decisions.list({})).toHaveLength(0)
  })

  it.each([undefined, 'human', 'human:you', 'human:anna'])('records the signed-in Operator when the caller says %s', async decided_by => {
    const { call, gate, core } = api()
    const r = await call('proposals.decide', { id: await gate(), outcome: 'approved', reason: 'ok', ...(decided_by ? { decided_by } : {}) })
    expect(r.status).toBe(200)
    expect(core.store.decisions.list({})[0]!.decided_by).toBe('human:anna')
  })

  it('still lets the console decide as a role', async () => {
    const { call, gate, core } = api()
    const r = await call('proposals.decide', { id: await gate(), outcome: 'approved', reason: 'ok', decided_by: 'chairman' })
    expect(r.status).toBe(200)
    expect(core.store.decisions.list({})[0]!.decided_by).toBe('chairman')
  })

  it('refuses a named person when identity is off, and keeps the console\'s own alias', async () => {
    const { call, gate, core } = api(false)
    const id = await gate()
    expect((await call('proposals.decide', { id, outcome: 'approved', reason: 'ok', decided_by: 'human:bert' })).status).toBe(403)
    expect((await call('proposals.decide', { id, outcome: 'approved', reason: 'ok', decided_by: 'human:you' })).status).toBe(200)
    expect(core.store.decisions.list({})[0]!.decided_by).toBe('human:you')
  })
})

describe('other fields that name a person', () => {
  it.each([
    ['models.decide', 'decided_by'],
    ['artefacts.rate', 'rated_by'],
    ['runs.steer', 'actor'],
    ['meetings.say', 'speaker'],
    ['collab.send', 'from'],
    ['meetings.schedule', 'created_by'],
    ['runs.create', 'initiator'],
  ])('%s refuses another person as %s', async (op, field) => {
    const { call, bert } = api()
    const r = await call(op, { id: 'x', [field]: `human:${bert!.id}` })
    expect(r.status).toBe(403)
  })

  it('leaves a read filtered by a person alone', async () => {
    const { call } = api()
    expect((await call('llm.sessions', { actor: 'human:bert' })).status).toBe(200)
  })
})

describe('the chat\'s gate tool', () => {
  it('cannot decide in a named person\'s name', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core, engine, decisions, meetings } = services
    engine.registerProcess(YAML, 'test', 'human')
    const run = engine.createRun({ process_id: 'one-gate', initiator: 'human', run_context: {} })
    const proposal = await engine.proposeGate(run.id, { proposer: 'scientific' })
    const tools = new Map<string, { execute: (a: unknown, e: unknown) => Promise<unknown> }>()
    registerCompanaiTools({ effect: (fn: () => unknown) => fn(), tools: { register: (t: { name: string }) => tools.set(t.name, t as never) } } as never, core, engine, decisions, meetings)
    await expect(tools.get('companai_gate')!.execute({ action: 'decide', proposal_id: proposal.id, outcome: 'approve', reason: 'ok', decided_by: 'human:bert' }, {})).rejects.toThrow(/cannot decide as human:bert/)
    expect(decisions.proposal(proposal.id).status).toBe('pending')
  })
})
