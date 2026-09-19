import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { callTool, makeServices, ROOT, type Script } from './harness.ts'
import type { AgentSpec } from '../src/agents.ts'

/** Steps and meeting workers publish one markdown artefact and submit; jurors approve; briefs are one-liners. Steps also spawn one worker each so the worker tool wiring is exercised. Replies decline (the reply tool wiring, not its outcome, is under test). */
const script: Script = async (call, tools) => {
  if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: `fine (${call.spec.label})`, confidence: 0.9, missing: [] } }
  if (call.spec.label.startsWith('pre-read/')) return { structured: { pre_read_md: `Brief from ${call.spec.label}`, questions: [] } }
  if (call.spec.label.startsWith('reply/')) return { structured: { action: 'decline', reason: 'needs a proper task, not a short exchange' } }
  if (tools.has('companai_spawn_worker') && (call.spec.label.endsWith('/build-step') || call.spec.label.endsWith('/decide-step'))) {
    const started = String(await callTool(tools, 'companai_spawn_worker', { title: `subtask for ${call.spec.label}`, brief: 'Narrow sub-task with a verifiable output.', expected: 'A short summary.' }))
    const jobId = /worker (job_\w+) started/.exec(started)?.[1]
    if (!jobId) throw new Error(`spawn message without job id: ${started}`)
    await callTool(tools, 'companai_await_worker', { job_id: jobId, timeout_seconds: 30 })
  }
  if (tools.has('companai_publish_artefact')) {
    const r = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: `Report ${call.spec.label}`, content: `# Report\n\nEvidence for ${call.spec.label}.` }) as { artefact_id: string }
    if (call.spec.label.startsWith('worker/')) return { structured: { summary: 'worker done', artefact_ids: [r.artefact_id] } }
    return { structured: { summary: `did ${call.spec.label}`, artefact_ids: [r.artefact_id], open_questions: [] } }
  }
  return { text: 'ok' }
}

const PROBE_YAML = `id: tools-probe
version: 1.0.0
display_name: Tools probe
mission: Verify each persona runs with its own tools.
owners: [management]
kind: company
stages:
  - id: probe
    display_name: Probe
    owner: scientific
    metadata: { description: Run one step per role and capture the agent specs. }
    gate: { type: peer_review, jury: [scientific, engineering], sla_seconds: 3600, escalation: escalate, confidence_threshold: 0.5, require_artefact: true }
    steps:
      - id: science-step
        name: Gather evidence
        description: Read-only research step.
        agent_role: scientific
      - id: build-step
        name: Build the slice
        description: Implementation step with write tools and skills.
        agent_role: software_engineer
      - id: decide-step
        name: Decide next
        description: Management step with one step-level tool extra.
        agent_role: management
        allowed_tools: [todo_write]
`

function byStep(calls: { spec: AgentSpec }[], stepId: string): AgentSpec {
  const found = calls.map(c => c.spec).find(s => s.label.endsWith(`/${stepId}`))
  if (!found) throw new Error(`no agent spec captured for step ${stepId}; have ${calls.map(c => c.spec.label).join(', ')}`)
  return found
}

/** The spawn_worker tool description a persona saw (it must name the concrete tools its workers inherit). */
function spawnDescription(spec: AgentSpec): string {
  const tool = spec.scopedTools?.find(t => t.name === 'companai_spawn_worker')
  if (!tool) throw new Error(`no companai_spawn_worker on ${spec.label}; have ${spec.scopedTools?.map(t => t.name).join(', ')}`)
  return tool.description
}

describe('personas use their own tools and skills', () => {
  it('role files grant skill only to engineering roles; every role reads, writes and browses', () => {
    const { services } = makeServices(script)
    const { core } = services
    const roles = core.specialists.listRoles().map(r => r.role)
    expect(roles).toEqual(expect.arrayContaining(['scientific', 'engineering', 'software_engineer', 'business', 'budget', 'management', 'chairman', 'librarian']))
    const withSkill = roles.filter(r => core.specialists.role(r).tools.includes('skill')).sort()
    expect(withSkill).toEqual(['engineering', 'scientific', 'software_engineer'])
    // every role writes: what a role declares is the whole truth about its allowlist, and where a write may
    // land is the workspace guard's question, not the allowlist's (ADR 0035)
    for (const r of roles) {
      expect(core.specialists.role(r).tools, `${r} must hold write`).toContain('write')
      expect(core.specialists.role(r).tools, `${r} must hold edit`).toContain('edit')
    }
    for (const r of roles) {
      const tools = core.specialists.role(r).tools
      for (const t of ['bash', 'read', 'glob', 'grep', 'web_search', 'web_fetch']) expect(tools, `${r} must ${t}`).toContain(t)
    }
    // the maker and research doctrine promises the skill catalogue; other roles never see the `skill` tool
    for (const r of ['engineering', 'software_engineer', 'scientific']) {
      expect(core.specialists.role(r).persona_md, `${r} must point at the skill catalogue`).toMatch(/`skill` tool/)
    }
    for (const r of ['management', 'chairman', 'budget', 'business', 'librarian']) {
      expect(core.specialists.role(r).persona_md, `${r} must not promise skill usage`).not.toMatch(/`skill` tool/)
    }
  })

  it('the vendored skill catalogue is intact and wired into dsh (skill tool + skill-filesystem)', () => {
    // every vendored skill loads by its directory name and stays invokable by personas
    const dir = join(ROOT, 'skills/mattpocock')
    const names = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
    expect(names).toEqual(expect.arrayContaining(['setup-matt-pocock-skills', 'grill-with-docs', 'tdd', 'code-review', 'implement', 'to-spec', 'to-tickets']))
    for (const name of names) {
      let md: string
      try { md = readFileSync(join(dir, name, 'SKILL.md'), 'utf8') } catch { continue } // non-skill folders (e.g. LICENSE-only) are skipped
      expect(md, `${name}/SKILL.md`).toMatch(new RegExp(`^name: ${name}$`, 'm'))
      expect(md, `${name} must stay invokable through the skill tool`).not.toMatch(/disable-model-invocation/)
    }
    // the harness serves exactly this catalogue to agents that hold the `skill` tool, and nothing else
    const patch = readFileSync(join(ROOT, 'companai.dev.patch.yml'), 'utf8')
    expect(patch).toMatch(/- id: skill-filesystem\n  disabled: false\n  config:\n    includeDefaultRoots: false\n    customSkillDirs:\n      - !!js process\.env\.COMPANAI_ROOT \+ '\/skills\/mattpocock'/)
    expect(patch).toMatch(/- id: tool-skill\n  disabled: false/)
  })

  it('step runs hand each role its own tools (plus step extras), juries stay read-only', async () => {
    const { services, calls } = makeServices(script)
    const { core, engine, decisions } = services
    engine.registerProcess(PROBE_YAML, 'test', 'human')
    const run = engine.createRun({ process_id: 'tools-probe', initiator: 'human' })
    const sr = await engine.executeStageNow(run.id)
    expect(sr.state).toBe('done')

    const science = byStep(calls, 'science-step')
    expect([...science.allowTools ?? []].sort()).toEqual([...core.specialists.role('scientific').tools].sort())
    for (const t of ['skill', 'write', 'edit']) expect(science.allowTools, `scientific must hold ${t}`).toContain(t)
    expect(science.allowTools, 'scientific must not hold todo_write').not.toContain('todo_write')

    const build = byStep(calls, 'build-step')
    expect([...build.allowTools ?? []].sort()).toEqual([...core.specialists.role('software_engineer').tools].sort())
    for (const t of ['skill', 'write', 'edit']) expect(build.allowTools, `software_engineer must hold ${t}`).toContain(t)
    expect(build.persona).toContain('Jonas')
    expect(build.persona).toContain('skill')
    expect(science.persona).toContain('Aris')

    const decide = byStep(calls, 'decide-step')
    expect([...decide.allowTools ?? []].sort()).toEqual([...new Set([...core.specialists.role('management').tools, 'todo_write'])].sort())
    // every role writes — the workspace guard, not the allowlist, says where a write may land (ADR 0035)
    for (const t of ['write', 'edit']) expect(decide.allowTools, `management must hold ${t}`).toContain(t)
    expect(decide.allowTools, 'management must not hold skill').not.toContain('skill')
    expect(decide.persona).toContain('Council')

    // each persona is told exactly what its workers inherit: the concrete list, not a vague promise
    const sweSpawn = spawnDescription(build)
    for (const t of core.specialists.role('software_engineer').tools) expect(sweSpawn, `swe worker description must name ${t}`).toContain(t)
    const mgmtSpawn = spawnDescription(decide)
    expect(mgmtSpawn).toContain('read')
    // Management role has no skill tool, so the concrete list must not name it
    const mgmtToolList = mgmtSpawn.match(/inherits YOUR tools in a fresh context \(([^)]+)\)/)?.[1] ?? ''
    expect(mgmtToolList, 'management worker tool list must not include skill').not.toContain('skill')

    // workers inherit their own persona's role tools: the software engineer worker uses the vendored
    // skills, the management worker does not — and the audit says what each held
    const workerSpecs = calls.map(c => c.spec).filter(s => s.label.startsWith('worker/'))
    expect(workerSpecs).toHaveLength(2)
    const sweWorker = workerSpecs.find(w => w.label.includes('/build-step/'))!
    expect(sweWorker).toBeDefined()
    expect([...sweWorker.allowTools ?? []].sort()).toEqual([...core.specialists.role('software_engineer').tools].sort())
    expect(sweWorker.allowTools).toContain('skill')
    const mgmtWorker = workerSpecs.find(w => w.label.includes('/decide-step/'))!
    expect(mgmtWorker).toBeDefined()
    expect([...mgmtWorker.allowTools ?? []].sort()).toEqual([...core.specialists.role('management').tools].sort())
    expect(mgmtWorker.allowTools, 'management worker must not hold skill').not.toContain('skill')
    const spawned = core.store.audit.list({ type: 'worker/spawned' }) as { payload: { allow_tools?: string[] } }[]
    expect(spawned).toHaveLength(2)
    for (const e of spawned) expect(e.payload.allow_tools?.length).toBeGreaterThan(0)

    // the peer_review gate stays pending and the jurors vote with read-only tools, whatever their role grants.
    // The scientific persona wrote a step of this stage, so it does not sit on the jury that judges it.
    const proposal = await engine.proposeGate(run.id, { confidence: 0.9 })
    expect(proposal?.status).toBe('pending')
    const jury = await decisions.runJury(proposal!.id)
    expect(new Set(jury.votes.map(v => v.role))).toEqual(new Set(['engineering']))
    expect(core.store.audit.list({ type: 'jury/authors-excluded' })).toHaveLength(1)
    const jurySpecs = calls.map(c => c.spec).filter(s => s.label.startsWith('jury/'))
    expect(jurySpecs).toHaveLength(1)
    for (const j of jurySpecs) expect([...j.allowTools ?? []].sort()).toEqual(['glob', 'grep', 'read', 'read_image'])
  })

  it('meeting participants talk with scoped tools only; background workers get the role tools', async () => {
    const { services, calls } = makeServices(script, {
      json: (system: string) => system.includes('facilitate') ? { speakers: [] } : { summary_md: 'Agreed.', decisions: [], actions: [], guidelines: [], adaptations: [], ideas: [] },
      text: () => 'No further questions.',
    })
    const { core, meetings } = services
    const created: AgentSpec[] = []
    const orig = services.core.createPersistentAgent.bind(services.core)
    services.core.createPersistentAgent = (async (spec: AgentSpec, attr: never) => { created.push(spec); return orig(spec, attr) }) as never

    const { meeting } = meetings.schedule({ agenda_md: 'Decide the build slice.', participants: ['engineering', 'management'], prepare: false })
    const prep = meetings.prepare(meeting.id)
    await prep.done
    expect(meetings.meeting(meeting.id).status).toBe('ready')
    // A pre-read writer looks things up (read-only files plus the company's own catalogue), and changes nothing:
    // without any tool at all the personas used to submit `placeholder` instead of a brief.
    for (const b of created.filter(s => s.label.startsWith('pre-read/'))) {
      expect([...b.allowTools ?? []].sort()).toEqual(['bash', 'glob', 'grep', 'read', 'read_image', 'web_fetch', 'web_search'])
      // it researches, it does not change anything: no write, no edit, no skills, no worker to delegate to
      for (const t of ['write', 'edit', 'skill']) expect(b.allowTools, `a pre-read must not hold ${t}`).not.toContain(t)
      expect(b.scopedTools?.map(t => t.name)).not.toContain('companai_spawn_worker')
      expect(b.scopedTools?.map(t => t.name).sort()).toEqual(['companai_catalogue_search', 'companai_library_index', 'companai_read_artefact'])
    }

    await meetings.start(meeting.id)
    expect(created.map(c => c.label).filter(l => l.startsWith('meeting/'))).toHaveLength(2)
    for (const c of created.filter(c => c.label.startsWith('meeting/'))) {
      // In a turn a participant may look one thing up outside the company; everything else is a worker's job.
      for (const t of c.allowTools ?? []) expect(['web_search', 'web_fetch'], `a participant must not hold ${t} in a turn`).toContain(t)
      expect(c.scopedTools?.map(t => t.name)).toEqual(expect.arrayContaining(['companai_spawn_worker', 'companai_read_artefact']))
    }
    // meeting workers are told their concrete inheritance too: engineering can delegate code, management cannot
    const participant = (role: string) => created.find(c => c.label.startsWith('meeting/') && c.label.includes(role))!
    const engSpawn = spawnDescription(participant('engineering'))
    expect(engSpawn).toContain('skill')
    const partMgmtSpawn = spawnDescription(participant('management'))
    expect(partMgmtSpawn).toContain('read')
    expect(partMgmtSpawn, 'management meeting worker description must not promise skill').not.toContain('skill')

    const { done } = meetings.spawnWorker(meeting.id, 'engineering', 'Summarise the build risks as a memo.', 'human')
    await done
    const worker = calls.map(c => c.spec).find(s => s.label.startsWith('worker/'))
    expect(worker).toBeDefined()
    expect([...worker!.allowTools ?? []].sort()).toEqual([...core.specialists.role('engineering').tools].sort())
    expect(worker!.allowTools).toContain('skill')
    await meetings.close(meeting.id)
    expect(meetings.meeting(meeting.id).status).toBe('done')
  })

  it('scheduled replies are told exactly the tools they have (no phantom spawn worker)', async () => {
    const { services } = makeServices(script)
    const { core } = services
    const created: AgentSpec[] = []
    const orig = services.core.createPersistentAgent.bind(services.core)
    services.core.createPersistentAgent = (async (spec: AgentSpec, attr: never) => { created.push(spec); return orig(spec, attr) }) as never
    core.store.messages.put({ id: 'msg_clarity1', project_id: 'reply-p', channel_id: 'test-channel', from: 'management:reply-p:default', to: 'scientific:reply-p:default', kind: 'request', text: 'What is the falsifier for the baseline?', artefact_ids: [], read_by: [], created_at: Date.now() })
    const job = core.scheduler.onMessage(core.store.messages.get('msg_clarity1')!)
    expect(job).toBeDefined()
    const t0 = Date.now()
    while (!created.some(c => c.label.startsWith('reply/'))) {
      if (Date.now() - t0 > 8000) throw new Error('reply agent was never created')
      await new Promise(r => setTimeout(r, 15))
    }
    const reply = created.find(c => c.label.startsWith('reply/'))!
    expect(reply.allowTools ?? []).toEqual([])
    expect(reply.scopedTools?.map(t => t.name)).not.toContain('companai_spawn_worker')
    expect(reply.scopedTools?.map(t => t.name)).toEqual(expect.arrayContaining(['companai_send_message', 'companai_read_artefact', 'companai_read_messages']))
  })
})

describe('what reaches the model', () => {
  it('names a guideline once, and never repeats the heading the file carries', async () => {
    const { services } = makeServices(async () => ({ structured: { summary: 'done', artefact_ids: [] } }))
    const { core } = services
    const actor = core.specialists.resolveActor('engineering', 'prompt-p')
    const prompt = core.specialists.prompt(actor, [])
    const heads = prompt.split('\n').filter(l => /^#{1,3} .*artefact standards/i.test(l))
    expect(heads, `one heading per guideline, got:\n${heads.join('\n')}`).toHaveLength(1)
    expect(prompt).toContain('## Company guidelines (binding)')
  })
})
