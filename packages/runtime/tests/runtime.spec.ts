import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { callTool, makeServices, type Script } from './harness.ts'
import YAML from 'yaml'
import { costUsd, parsePricingYaml } from '@companai/domain'
import { parentRunId } from '../src/readmodels.ts'
import { questions as openQuestions } from '../src/runcontext.ts'
import type { ModelRoute } from '../src/config.ts'
import { endpointPolicy } from '../src/config.ts'
import type { ScheduleWindow } from '../src/allowance.ts'
import { inbox, timeline } from '../src/api.ts'
import { bashWriteTargets } from '../src/workspace.ts'

/** Channel lines of the form `- id | name | kind | members | purpose` in a brief. */
function channelsFromPrompt(prompt: string) {
  return prompt.split('\n').filter(l => /^- [\w-]+ \| /.test(l)).map(l => { const [id, name, kind, members, purpose] = l.slice(2).split('|').map(x => x.trim()); return { id, name, kind, members: members!.split(',').map(x => x.trim()).filter(Boolean), purpose: purpose ?? '' } })
}

/** Evaluate the dev overlay the way the harness does: `!!js` scalars are JS expressions over `process.env` (plus the
 * harness helper `dshHomePath`). `insert:` groups are flattened so plugins can be looked up by id. */
function evalPatch(text: string, env: Record<string, string>): { id: string; config?: unknown }[] {
  const proc = { env: { ...env } }
  const dshHomePath = (...parts: string[]) => ['<dsh-home>', ...parts].join('/')
  // The overlay's expressions run against the harness context as well as the environment. Nothing of it is stubbed
  // beyond existing: an expression that reaches for a service this early has to say what it wants when there is
  // none (`ctx.webRuntime?.trustedHosts ?? []`), and evaluating it here is how that stays true.
  const ctx = { webRuntime: undefined }
  const js = { tag: 'tag:yaml.org,2002:js', resolve: (src: string) => new Function('process', 'dshHomePath', 'ctx', `return (${src})`)(proc, dshHomePath, ctx) }
  const entries = YAML.parse(text, { customTags: [js as never] }) as ({ id: string; config?: unknown } | { insert: { id: string; config?: unknown }[] })[]
  return entries.flatMap(e => 'insert' in e ? e.insert : [e])
}

/** Step agents publish one markdown artefact and submit; jury votes approve; company-process tools are driven from the brief. */
const cooperative: Script = async (call, tools) => {
  if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: `looks fine (${call.spec.label})`, confidence: 0.8, missing: [] } }
  if (call.spec.label.startsWith('pre-read/')) return { structured: { pre_read_md: `Brief from ${call.spec.label}`, questions: ['Is the kill criterion falsifiable?'] } }
  if (call.spec.label.startsWith('ask/')) return { text: 'One point: the threshold is falsifiable because it names a number. Other facets: budget, timeline.' }
  if (tools.has('companai_staff_team') && call.prompt.includes('Project start')) await callTool(tools, 'companai_staff_team', { roles: ['scientific', 'engineering', 'business', 'budget'], rationale: 'roles of the first process' })
  if (tools.has('companai_init_workspace')) await callTool(tools, 'companai_init_workspace', {})
  if (tools.has('companai_confirm_project_templates') && call.spec.label.includes('/templates')) {
    const listing = String(await callTool(tools, 'companai_list_templates', {}))
    const ids = [...listing.matchAll(/^- ([\w-]+) v/gm)].map(m => m[1]!)
    if (ids.includes('artefact-report')) await callTool(tools, 'companai_set_project_template', { template_id: 'artefact-report', version: '1.0.0', title: 'Report artefact (project)', body_md: '# <Title>\n\n## Result\n<…>\n## Method\n<…>', change_summary: 'shorter for this project' })
    await callTool(tools, 'companai_confirm_project_templates', { decisions: ids.filter(i => i !== 'artefact-report').map(i => ({ template_id: i, action: 'inherit', reason: 'fits as is' })) })
  }
  // PM documents of the project-start plan stage: written straight into the project folder (real agents use the file tools)
  const root = /Project root: `([^`]+)`/.exec(call.spec.persona + call.prompt)?.[1]
  if (root && call.prompt.includes('PM/') && call.spec.label.includes('/plan/')) {
    mkdirSync(join(root, 'PM'), { recursive: true })
    for (const f of ['project-charter.md', 'financial-plan.md', 'market-analysis.md', 'risk-register.md']) if (!existsSync(join(root, 'PM', f))) writeFileSync(join(root, 'PM', f), `# ${f}\n\nwritten by ${call.spec.label}\n`)
    if (tools.has('companai_commit')) await callTool(tools, 'companai_commit', { message: `PM docs by ${call.spec.label.split('/').pop()}` })
  }
  if (tools.has('companai_propose_topology') && (call.prompt.includes('Suggested starting topology') || call.prompt.includes('Requested channels'))) {
    const channels = channelsFromPrompt(call.prompt)
    if (channels.length) await callTool(tools, 'companai_propose_topology', { channels, rationale: 'as suggested' })
  }
  if (tools.has('companai_list_memories')) {
    const listing = String(await callTool(tools, 'companai_list_memories', {}))
    const ids = [...listing.matchAll(/^- (know_\w+) \[/gm)].map(m => m[1]!)
    if (ids[0]) await callTool(tools, 'companai_memory_action', { action: 'keep', memory_id: ids[0], significance: 0.9, reason: 'still true' })
    if (ids[1]) await callTool(tools, 'companai_memory_action', { action: 'retire', memory_id: ids[1], reason: 'obsolete' })
    if (ids[0]) await callTool(tools, 'companai_nominate_global_memory', { memory_id: ids[0], rationale: 'holds everywhere' })
  }
  if (tools.has('companai_propose_guideline') && call.prompt.includes('# Guideline')) {
    const upd = /update: `([\w-]+)` \(current v(\d+)\.(\d+)\.(\d+)\)/.exec(call.prompt)
    const id = upd?.[1] ?? 'data-handling'
    const version = upd ? `${upd[2]}.${upd[3]}.${Number(upd[4]) + 1}` : '1.0.0'
    await callTool(tools, 'companai_propose_guideline', { guideline_id: id, version, title: 'Data handling', body_md: '# Data handling\n\n- record provenance', roles: ['scientific', 'engineering'], change_summary: 'test' })
  }
  if (tools.has('companai_propose_guideline_retirement') && call.prompt.includes('# Retire guideline')) {
    const id = /Retire guideline `([\w-]+)`/.exec(call.prompt)![1]!
    await callTool(tools, 'companai_propose_guideline_retirement', { guideline_id: id, replacement: 'artefact-standards' })
  }
  if (tools.has('companai_propose_template') && call.prompt.includes('# Template')) {
    const upd = /`([\w-]+)` \(current (?:project|company) v(\d+)\.(\d+)\.(\d+)\)/.exec(call.prompt)
    const isProject = call.prompt.includes('adaptation for project')
    const id = upd?.[1] ?? 'decision-memo'
    const version = upd && !isProject ? `${upd[2]}.${upd[3]}.${Number(upd[4]) + 1}` : upd && isProject && call.prompt.includes('current project') ? `${upd[2]}.${upd[3]}.${Number(upd[4]) + 1}` : '1.0.0'
    await callTool(tools, 'companai_propose_template', { template_id: id, version, title: isProject ? 'Decision memo (project)' : 'Decision memo', body_md: isProject ? '# Decision memo\n\n## Context (project specific)\n<…>' : '# Decision memo\n\n## Context\n<…>\n## Options\n<…>\n## Decision\n<…>', artefact_kinds: ['markdown'], change_summary: 'test' })
  }
  if (tools.has('companai_propose_process_version')) {
    const m = /companai_read_process\("([\w-]+)"\)/.exec(call.prompt)
    const yaml = String(await callTool(tools, 'companai_read_process', { process_id: m![1] }))
    const bumped = yaml.replace(/^version: (\d+)\.(\d+)\.(\d+)/m, (_x, a, b, c) => `version: ${a}.${b}.${Number(c) + 1}`)
    await callTool(tools, 'companai_propose_process_version', { yaml: bumped, summary: 'patch bump' })
  }
  if (call.spec.label.startsWith('reply/')) {
    if (call.prompt.includes('rewrite the whole pipeline')) return { structured: { action: 'decline', reason: 'out of scope for a message; file it as a step' } }
    const id = /message (msg_\w+)/.exec(call.prompt)![1]!
    if (call.prompt.includes('on my behalf')) {
      if (call.prompt.includes('please decline')) return { structured: { action: 'decline', reason: 'not my field' } }
      await callTool(tools, 'companai_send_message', { to: 'human', kind: 'answer', text: 'Roughly 20 engineer-minutes per wrong answer, from the support log.', in_reply_to: id })
      return { structured: { action: 'reply' } }
    }
    const to = /^(.+?) wrote/.exec(call.prompt)![1]!
    void to
    await callTool(tools, 'companai_send_message', { to: 'scientific:collab-p:default', kind: 'answer', text: 'An A100 80GB, see the assessment.', in_reply_to: id })
    return { structured: { action: 'reply' } }
  }
  if (tools.has('companai_answer_question')) {
    const ids = [...call.prompt.matchAll(/`(q_\w+)`/g)].map(m => m[1]!)
    if (call.spec.label.includes('/management')) { if (ids[0]) await callTool(tools, 'companai_answer_question', { question_id: ids[0], answer: 'The charter says: internal PDFs only.' }) }
    else if (ids[1]) await callTool(tools, 'companai_needs_human', { question_id: ids[1], why: 'customer intent, nobody here knows' })
  }
  if (tools.has('companai_remember') && call.prompt.includes('Reflection on the gate')) {
    await callTool(tools, 'companai_remember', { title: `Lesson from ${call.spec.label.split('/').pop()}`, content: 'Name the metric before the experiment.', scope: 'personal', specificity: 'stage', significance: 0.7 })
  }
  if (tools.has('companai_publish_artefact')) {
    const tpl = /^- `([\w-]+)` v[\d.]+/m.exec(call.prompt)?.[1]
    const r = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: `Report for ${call.spec.label.split('/').pop()}`, content: `# Report\n\nEvidence for ${call.spec.label}. qwen benchmark shows 12% lift.`, ...(tpl ? { template_id: tpl } : {}) }) as { artefact_id: string }
    return { structured: { summary: `Did ${call.spec.label}`, artefact_ids: [r.artefact_id], open_questions: [] } }
  }
  return { text: 'ok' }
}

/** Poll until `cond` holds (background company processes run asynchronously). */
async function until(cond: () => boolean, what = 'condition', ms = 8000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 15)) }
}
/** A project's first run waits for project-start; drive it and return the released run. */
async function projectReady(services: ReturnType<typeof makeServices>['services'], runId: string) {
  await until(() => services.engine.run(runId).state !== 'waiting_project_start', `project start for ${runId}`)
  return services.engine.run(runId)
}

describe('process engine end-to-end (scripted agents)', () => {
  it('walks research-to-product through all gates with audit chain intact', async () => {
    const { services, calls } = makeServices(cooperative)
    const { engine, decisions, core } = services
    expect(engine.listProcesses().map(p => p.id)).toEqual(expect.arrayContaining(['qwen-eval-followup', 'research-to-product', 'project-initiation', 'experiment-series', 'publication', 'deliverable']))

    const run = await projectReady(services, engine.createRun({ process_id: 'research-to-product', initiator: 'human:alice', project_id: 'qwen-eval', run_context: { topic: 'Evaluate Qwen 3.5 for document QA' } }).id)
    // project-start decided the topology; the released run may already have added a late-joining role (`joined`) on top
    expect(core.collaboration.versions('qwen-eval').some(v => v.source === 'project_start')).toBe(true)
    expect(['project_start', 'joined']).toContain(core.collaboration.topology('qwen-eval')?.source)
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
        // the gate's own roster plus the secretary as form reviewer (no config-wide default jury)
        const gate = proposal!.payload.gate as { reviewers: string[]; jury: string[] }
        const own = new Set([...gate.reviewers, ...gate.jury, 'secretary'])
        expect(jury.votes.length).toBeGreaterThanOrEqual(2)
        for (const v of jury.votes) expect(own.has(v.role) || own.size === 1).toBe(true)
        expect(jury.votes.some(v => v.role === 'secretary')).toBe(true)
        expect(jury.synthesis.recommendation).toBe('approve')
        const ask = await decisions.ask(proposal!.id, 'Is the threshold falsifiable?', 'scientific')
        expect(ask.answer.length).toBeLessThanOrEqual(400)
      }
      // author ≠ reviewer + authorization
      // The proposer here is the stage's owner, who did the work: refused as its author.
      await expect(decisions.decide(proposal!.id, 'approved', proposal!.proposer, 'self')).rejects.toThrow(/Author≠Reviewer/)
      expect(decisions.authorsOf(proposal!)).toContain(proposal!.proposer)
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
    const run = await projectReady(services, engine.createRun({ process_id: 'qwen-eval-followup', initiator: 'human' }).id)
    await engine.executeStageNow(run.id)
    await expect(engine.proposeGate(run.id)).rejects.toThrow(/blocked.*prior-evidence-spec/)
    const reqs = engine.evaluateRequirements(engine.currentStage(engine.run(run.id))!, engine.run(run.id))
    expect(reqs.find(r => r.id === 'prior-evidence-spec')!.satisfied).toBe(false)
    // produce the prior artefact via the discovery process in the same project
    const prior = await projectReady(services, engine.createRun({ process_id: 'research-to-product', initiator: 'human', project_id: 'qwen-eval' }).id)
    for (const approver of ['chairman', 'engineering']) {
      await engine.executeStageNow(prior.id)
      const p = await engine.proposeGate(prior.id)
      await services.decisions.decide(p!.id, 'approved', approver, 'ok')
    }
    const p2 = await engine.proposeGate(run.id)
    expect(p2!.status).toBe('pending')
  })

  it('parks a stage on a document only a person can supply, and moves on when they hand it over', async () => {
    // The publication process asks its steps for specific artefact kinds; publish whichever the step's prompt names.
    const kindly: Script = async (call, tools) => {
      const wanted = /MUST publish artefact kind\(s\): ([\w, ]+)\./.exec(call.prompt)?.[1]?.split(',')[0]?.trim()
      if (wanted && call.spec.label.includes('/clearance/') && tools.has('companai_publish_artefact')) {
        const r = await callTool(tools, 'companai_publish_artefact', { kind: wanted, title: `Report for ${call.spec.label.split('/').pop()}`, content: `# Report\n\n| a | b |\n|---|---|\n| 1 | 2 |` }) as { artefact_id: string }
        return { structured: { summary: `Did ${call.spec.label}`, artefact_ids: [r.artefact_id], open_questions: [] } }
      }
      return cooperative(call, tools)
    }
    const { services } = makeServices(kindly)
    const { engine, core } = services
    const run = await projectReady(services, engine.createRun({ process_id: 'publication', initiator: 'human', project_id: 'drone' }).id)
    await engine.executeStageNow(run.id)
    // The company produced the novelty assessment itself; legal's clearance comes from outside it, so the gate waits.
    await expect(engine.proposeGate(run.id)).rejects.toThrow(/legal-clearance/)
    const stage = engine.currentStage(engine.run(run.id))!
    const evaluated = engine.evaluateRequirements(stage, engine.run(run.id))
    expect(evaluated.find(r => r.id === 'novelty-assessment')!.satisfied).toBe(true)
    expect(evaluated.find(r => r.id === 'legal-clearance')).toMatchObject({ satisfied: false, human_supplied: true })
    // Parked on the person, the inbox asks for the document in the requirement's own words — not for a retry.
    core.store.runs.put({ ...engine.run(run.id), state: 'waiting_requirements', updated_at: Date.now() })
    const parked = inbox(core, engine, services.decisions, services.meetings).find(i => i.ref_id === run.id)!
    expect(parked.kind).toBe('requirement')
    expect(parked.title).toMatch(/Supply: Legal has cleared/)
    expect(parked.detail).toMatch(/only you can hand this to the company/)
    const { artefact } = engine.supplyArtefact(run.id, { artefact_type: 'legal-clearance', title: 'Legal clearance', content: 'Cleared by legal on 12 Sep 2026; no partner agreement applies.' })
    expect(artefact.created_by).toBe('human')
    expect(engine.evaluateRequirements(stage, engine.run(run.id)).find(r => r.id === 'legal-clearance')!.satisfied).toBe(true)
    await until(() => engine.run(run.id).state !== 'waiting_requirements', 'the supplied document resumes the run')
    const p = core.store.proposals.list({ run_id: run.id })[0]!
    expect(p.status).toBe('pending')
  })

  it('never lets a person\'s document count as the stage doing its work', async () => {
    const { services } = makeServices(cooperative)
    const { engine } = services
    const run = await projectReady(services, engine.createRun({ process_id: 'publication', initiator: 'human', project_id: 'drone' }).id)
    engine.supplyArtefact(run.id, { artefact_type: 'legal-clearance', title: 'Legal clearance', content: 'Cleared.' })
    // `require_artefact` asks whether the company did the work, which a handed-in document does not answer.
    await expect(engine.proposeGate(run.id)).rejects.toThrow(/requires at least one artefact/)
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

  it('never lets the clock approve a decision that cannot be undone', async () => {
    const { services } = makeServices(cooperative)
    const { engine, decisions, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    await engine.executeStageNow(run.id)
    const p = (await engine.proposeGate(run.id))!
    // `escalation: auto_approve` on a gate only a person may decide is a contradiction; the safe reading wins.
    const gate = { ...(p.payload.gate as Record<string, unknown>), decided_by: 'human' }
    core.store.proposals.put({ ...decisions.proposal(p.id), escalation: 'auto_approve', payload: { ...p.payload, gate }, deadline_at: Date.now() - 1 })
    expect(await decisions.tick(Date.now())).toEqual([{ proposal_id: p.id, action: 'blocked' }])
    expect(core.store.decisions.list({ run_id: run.id })[0]).toMatchObject({ outcome: 'blocked', decided_by: 'policy:sla' })
  })
})

describe('meetings (scripted agents)', () => {
  it('a reply that spends its budget on tool calls gets one wrap-up turn with tools closed instead of an error line', async () => {
    const { services } = makeServices(cooperative, { json: () => ({ speakers: ['business:qwen-eval:default'] }), text: () => '' })
    const { meetings, core } = services
    const sends: { label: string; prompt: string; toolsClosed?: string }[] = []
    core.createPersistentAgent = (async (spec) => ({
      sessionId: `ses_live_${spec.label}`, agent: {} as never, route: spec.route,
      async send(prompt: string, hooks: { onText?: (d: string) => void; toolsClosed?: string } = {}) {
        sends.push({ label: spec.label, prompt, ...(hooks.toolsClosed ? { toolsClosed: hooks.toolsClosed } : {}) })
        const base = { sessionId: `ses_live_${spec.label}`, usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0 }, retries: 0, route: spec.route, startSeq: 0, endSeq: 1 }
        if (!hooks.toolsClosed) return { ...base, text: '', toolCalls: [{ name: 'companai_catalogue_search', arguments: '{}' }, { name: 'companai_catalogue_search', arguments: '{}' }], turnEnd: 'aborted', error: 'aborted ({"kind":"hook","reason":"companai timeout after 240000ms"})' }
        const text = 'From the two searches: we hold drone-detection code and one NeurIPS paper; funding calls are not in the library yet.'
        hooks.onText?.(text)
        return { ...base, text, toolCalls: [], turnEnd: 'completed' }
      },
      inject() {}, cancel() {}, async dispose() {},
    })) as never
    const { meeting, job } = meetings.schedule({ agenda_md: 'Funding — market: where do we apply?', participants: ['business'], project_id: 'qwen-eval' })
    await waitJob(services, job!.id)
    await meetings.start(meeting.id)
    const { done } = meetings.say(meeting.id, 'Take a look at the index. How do we best find funding?')
    await done
    const reply = meetings.turns(meeting.id).find(t => t.kind === 'agent')!
    expect(reply.text).toContain('From the two searches')
    expect(reply.text).not.toContain('could not answer')
    // the pre-read writer is a persistent agent too now, so count this participant's turns only
    // (the opening round the room runs on the agenda is two of them: the turn and its wrap-up)
    const turnSends = sends.filter(x => x.label.startsWith('meeting/'))
    expect(turnSends.length).toBe(4)
    expect(turnSends[0]!.prompt).toMatch(/The meeting opens now/)
    expect(turnSends[3]!.toolsClosed).toMatch(/closed/)
    expect(turnSends[3]!.prompt).toMatch(/Time for this turn is up/)
    // …and a pre-read that spent its budget on lookups gets the same second chance
    const preReadSends = sends.filter(x => x.label.startsWith('pre-read/'))
    expect(preReadSends.length).toBe(2)
    expect(preReadSends[1]!.toolsClosed).toMatch(/closed/)
    expect(preReadSends[1]!.prompt).toMatch(/research time is up/)
    const rec = core.store.audit.list({ type: 'meeting/turn' }).find(e => (e.payload as { turn_id: string }).turn_id === reply.id) as { payload: { wrapped_up_after?: string; tool_calls: string[] } } | undefined
    expect(rec?.payload.wrapped_up_after).toMatch(/timeout/)
    expect(rec?.payload.tool_calls).toEqual(['companai_catalogue_search', 'companai_catalogue_search'])
  })


  it('opens on the agenda: starting a prepared meeting produces contributions without the human typing', async () => {
    const { services } = makeServices(cooperative, { json: () => ({ speakers: ['scientific:qwen-eval:default'] }), text: () => 'Which metric should be primary?' })
    const { meetings, core } = services
    core.createPersistentAgent = (async (spec) => ({
      sessionId: `ses_live_${spec.label}`, agent: {} as never, route: spec.route,
      async send(prompt: string, hooks: { onText?: (d: string) => void } = {}) {
        const text = 'The 12% MMLU lift is the point this agenda turns on (art hash abc).'
        hooks.onText?.(text)
        return { sessionId: `ses_live_${spec.label}`, text, usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0 }, toolCalls: [], retries: 0, turnEnd: 'completed', route: spec.route, startSeq: 0, endSeq: 1 }
      },
      inject() {}, cancel() {}, async dispose() {},
    })) as never
    const { meeting, job } = meetings.schedule({ agenda_md: 'Review validation evidence spec — research: should we tighten metrics?', participants: ['scientific', 'business'], project_id: 'qwen-eval' })
    await waitJob(services, job!.id)
    await meetings.start(meeting.id)
    // The opening round runs in the background; the next thing on the meeting's lock resolves after it.
    await meetings.invite(meeting.id, 'scientific')
    const turns = meetings.turns(meeting.id)
    expect(turns.some(t => t.kind === 'question' && t.speaker === 'facilitator' && t.text.includes('Review validation evidence spec'))).toBe(true)
    expect(turns.some(t => t.kind === 'agent')).toBe(true)
    // Starting again continues the conversation instead of reading the agenda into the room a second time.
    const openings = () => meetings.turns(meeting.id).filter(t => t.text.startsWith('Agenda of this meeting:')).length
    const before = openings()
    await meetings.start(meeting.id)
    expect(openings()).toBe(before)
  })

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
    // remove while live: agent gone, others told, turns and brief kept, can be invited back; last participant stays
    const removed = await meetings.remove(meeting.id, 'budget')
    expect(removed.participants.map(p => p.actor)).not.toContain('budget:qwen-eval:default')
    expect(removed.former_participants.map(p => p.actor)).toContain('budget:qwen-eval:default')
    expect(meetings.turns(meeting.id).some(t => t.kind === 'system' && t.text.includes('left the meeting'))).toBe(true)
    expect(core.store.audit.list({ type: 'meeting/removed' }).length).toBe(1)
    expect(meetings.people(meeting.id).present).toHaveLength(2)
    expect(meetings.people(meeting.id).company.some(p => p.role === 'budget')).toBe(false)
    await expect(meetings.remove(meeting.id, 'nobody')).rejects.toThrow(/not in meeting/)
    const back = await meetings.invite(meeting.id, 'budget')
    expect(back.participants.map(p => p.actor)).toContain('budget:qwen-eval:default')
    expect(back.former_participants).toHaveLength(0)
    await meetings.remove(meeting.id, 'budget')
    await meetings.remove(meeting.id, 'business')
    await expect(meetings.remove(meeting.id, 'scientific')).rejects.toThrow(/at least one participant/)
    expect(meetings.turns(meeting.id).filter(t => t.kind === 'system' && t.text.includes('left the meeting'))).toHaveLength(3)
    await meetings.invite(meeting.id, 'business')
    await meetings.invite(meeting.id, 'budget')
    expect(meetings.people(meeting.id).present).toHaveLength(3)

    const closed = await meetings.close(meeting.id)
    expect(closed.meeting.status).toBe('done')
    expect(core.store.artefacts.require(closed.summary_artefact_id!).content).not.toContain('Between us')
    expect(closed.deltas.some(d => d.kind === 'guideline' && d.content.includes('negative case'))).toBe(true)
    expect(closed.deltas.some(d => d.kind === 'action')).toBe(true)
    expect(core.store.artefacts.require(closed.summary_artefact_id!).content).toContain('Transcript')
    // guideline outcomes are not left to the human: each went to management as a guideline-change run
    const gl = closed.deltas.filter(d => d.kind === 'guideline' || d.kind === 'adaptation')
    expect(gl.length).toBeGreaterThan(0)
    for (const d of gl) { expect(d.status).toBe('submitted'); expect(core.store.runs.require(d.run_id!).process_id).toBe('guideline-change') }
    expect(core.store.audit.list({ type: 'guideline/delta-submitted' }).length).toBeGreaterThan(0)
    // reopen: back to live with fresh agents briefed on the transcript; closing again does not duplicate deltas
    const deltasBefore = meetings.deltas(meeting.id).length
    const reopened = await meetings.reopen(meeting.id)
    expect(reopened.status).toBe('live')
    expect(reopened.participants.every(p => p.agent_session_id)).toBe(true)
    expect(meetings.turns(meeting.id).some(t => t.kind === 'system' && t.text.includes('reopened'))).toBe(true)
    expect(core.store.audit.list({ type: 'meeting/reopened' }).length).toBe(1)
    await expect(meetings.reopen(meeting.id)).rejects.toThrow(/only closed or cancelled/)
    const closedAgain = await meetings.close(meeting.id)
    expect(closedAgain.meeting.status).toBe('done')
    expect(closedAgain.meeting.summary_artefact_id).not.toBe(closed.summary_artefact_id)
    expect(meetings.deltas(meeting.id).filter(d => d.kind === 'action').length).toBe(closed.deltas.filter(d => d.kind === 'action').length)
    expect(meetings.deltas(meeting.id).length).toBe(deltasBefore)
    expect(core.store.audit.verify().ok).toBe(true)
  })

  it('hands out step tools by named tool sets from the definition and refuses unknown ones', async () => {
    const { services } = makeServices({ replies: [] })
    const { core, engine } = services
    const sets = engine.listToolSets()
    expect(sets.find(t => t.name === 'topology')?.used_by).toContain('project-start')
    expect(sets.find(t => t.name === 'memory_review')?.used_by).toContain('memory-review')
    const base = core.store.processes.require('reflection')
    core.store.processes.put({ ...base, id: 'bad-tools', tool_sets: ['nope'] })
    expect(() => engine.createRun({ process_id: 'bad-tools', initiator: 'human', run_context: { topic: 'x', participants: ['scientific:auto-p:default'] } })).toThrow(/unknown tool set\(s\) nope/)
  })

  it('resolves company processes by role, role capabilities from front matter, gate types from config', async () => {
    const { services } = makeServices({ replies: [] }, {}, { gates: { peer_review: { jury: ['scientific'], deciders: [], risk: 'high' } }, defaultJury: ['budget'] })
    const { core, engine } = services
    // company roles: looked up by role, not id; a renamed definition keeps its job
    expect(engine.companyProcess('reflection')?.id).toBe('reflection')
    const base = core.store.processes.require('human-question')
    core.store.processes.put({ ...base, id: 'ask-the-boss', company_role: 'human_question', version: '9.0.0' })
    core.store.processes.put({ ...base, company_role: undefined as never, version: '9.0.1' }) // the old id no longer claims the role
    expect(engine.companyProcessId('human_question')).toBe('ask-the-boss')
    expect(engine.listCompanyRoles().find(r => r.role === 'project_start')?.process_id).toBe('project-start')
    // role capabilities come from specialists_configs front matter
    expect(core.specialists.rolesWith('approve_writes').sort()).toEqual(['chairman', 'management'])
    expect(core.specialists.rolesWith('form_review')).toEqual(['secretary'])
    expect(core.specialists.hasCapability('chairman:x:y', 'final_authority')).toBe(true)
    expect(core.specialists.role('management').model_change_decider).toBe('chairman')
    expect(core.specialists.listCapabilities().map(c => c.name)).toContain('topology_core')
    // the software engineer owns implementations and works through the vendored engineering skills
    const se = core.specialists.role('software_engineer')
    expect(se.display_name).toBe('Software Engineer')
    expect(se.tools).toContain('skill'); expect(se.tools).toContain('write'); expect(se.default_tier).toBe('medium')
    expect(core.specialists.role('engineering').tools).toContain('skill')
    expect(core.specialists.role('management').tools).not.toContain('skill')
    expect(se.persona_md).toMatch(/setup-matt-pocock-skills/); expect(se.persona_md).toMatch(/grill-with-docs/); expect(se.persona_md).toMatch(/to-tickets/)
    expect(core.store.processes.require('experiment-series').stages.flatMap(st => st.steps ?? []).find(x => x.id === 'implement')?.agent_role).toBe('software_engineer')
    const skillsDir = join(import.meta.dirname, '../../../skills/mattpocock')
    for (const name of ['setup-matt-pocock-skills', 'ask-matt', 'grill-with-docs', 'to-spec', 'to-tickets', 'implement', 'grilling', 'domain-modeling', 'tdd', 'code-review']) {
      const md = readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf8')
      expect(md).toMatch(new RegExp(`^name: ${name}$`, 'm'))
      expect(md, `${name} must be loadable by the persona through the skill tool`).not.toMatch(/disable-model-invocation/)
    }
    // large tier: Mistral Medium served by Mistral La Plateforme (companai.dev.patch.yml), priced per provider/model.
    // The overlay is evaluated (its `!!js` scalars run against a given env), not regexed: what matters is where each
    // provider sends requests, not how the expression is spelled.
    const repo = join(import.meta.dirname, '../../..')
    const patch = readFileSync(join(repo, 'companai.dev.patch.yml'), 'utf8')
    const providersWith = (env: Record<string, string>) => (evalPatch(patch, env).find(p => p.id === 'llm-pi-ai') as { config: { providers: Record<string, { baseURL: string; apiKeyEnv: string; headers?: Record<string, string>; models: { id: string }[] }> } }).config.providers
    const upstreams = { 'ait-internal': 'http://ait-internal.invalid/api', lmstudio: 'http://127.0.0.1:1234/v1', mistral: 'https://api.mistral.ai/v1' }
    const providers = providersWith({})
    // AIT's hosting for everything, LM Studio as the LAN box behind it, Mistral as the paid degrade path; no fourth
    // provider carries an LLM route.
    expect(Object.keys(providers).sort()).toEqual(['ait-internal', 'lmstudio', 'mistral'])
    for (const [name, upstream] of Object.entries(upstreams)) {
      expect(providers[name]!.baseURL, `${name} talks to its upstream directly`).toBe(upstream)
    }
    expect(providersWith({ LMSTUDIO_BASE_URL: 'http://lm.local:1234/v1' }).lmstudio!.baseURL).toBe('http://lm.local:1234/v1')
    expect(providersWith({ COMPANAI_MISTRAL_BASE_URL: 'https://mistral.example/v1' }).mistral!.baseURL).toBe('https://mistral.example/v1')
    expect(providers.mistral!.apiKeyEnv).toBe('MISTRAL_API_KEY')
    expect(providersWith({ COMPANAI_AIT_BASE_URL: 'http://ait.example/api' })['ait-internal']!.baseURL).toBe('http://ait.example/api')
    // Open WebUI sits in front of the AIT models, so the OpenAI-compatible path hangs off `/api`, not `/v1`.
    expect(providers['ait-internal']!.baseURL.endsWith('/api'), 'the AIT route keeps Open WebUI\'s `/api` prefix').toBe(true)
    expect(providers['ait-internal']!.apiKeyEnv).toBe('AIT_INTERN_LLM_API_KEY')
    // Tiers are a dict keyed by name; each lists its Candidates in the order a turn tries them.
    type TierRow = { rank: number; candidates: { endpoint: string; model: string }[] }
    const models = (env: Record<string, string>) => (evalPatch(patch, env).find(p => p.id === 'companai') as { config: { models: { tiers: Record<string, TierRow>; defaultTier: string; utilityTier: string } } }).config.models
    expect(models({}).tiers.large!.candidates[0]).toMatchObject({ endpoint: 'ait-internal', model: 'Ornith_1.5_AITF' })
    expect(models({ COMPANAI_LARGE_PROVIDER: 'mistral', COMPANAI_LARGE_MODEL: 'zai-glm-5-2' }).tiers.large!.candidates[0]).toMatchObject({ endpoint: 'mistral', model: 'zai-glm-5-2' })
    // Every institute tier spends both free Candidates before the paid one: an AIT outage must not fail a whole run,
    // and it must not start billing while the LAN box is idle either. A rate makes a turn wait rather than fail over
    // (docs/adr/0006-endpoint-allowances.md), so the office-hours throttle never reaches the LAN box; only a Down or
    // Exhausted AIT does.
    for (const name of ['small', 'medium']) {
      const candidates = models({}).tiers[name]!.candidates
      expect(candidates[0], `${name} runs on the institute's hosting first`).toMatchObject({ endpoint: 'ait-internal' })
      expect(candidates[1], `${name} degrades to the other free endpoint before it pays`).toMatchObject({ endpoint: 'lmstudio' })
      expect(candidates[2], `${name} reaches the paid endpoint only when both free ones are gone`).toMatchObject({ endpoint: 'mistral' })
    }
    // The office-hours Allowance is the whole schedule: `windowInForce` matches nothing outside it, and an Endpoint
    // with no Window in force is unlimited, so nights, weekends and holidays are unlimited by not being written down.
    const endpoints = (evalPatch(patch, {}).find(p => p.id === 'companai') as { config: { endpoints: Record<string, { free: boolean; schedule?: ScheduleWindow[] }> } }).config.endpoints
    expect(endpoints['ait-internal']!.free, 'institute hardware bills nothing').toBe(true)
    const schedule = endpoints['ait-internal']!.schedule ?? []
    expect(schedule).toHaveLength(1)
    expect(schedule[0]).toMatchObject({ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '07:30', to: '18:00', closed: false, label: 'Office hours' })
    // The rate is claimed per request (ADR 0032), so a minute of it has to cover a request: one costs 24k-106k
    // tokens, and a rate below that serves one request every half hour instead of pacing the company.
    expect(schedule[0]!.rate, 'a minute of rate must admit more than one request').toBeGreaterThan(150_000)
    // A total would take the Endpoint out of candidate selection and convert a busy afternoon into Mistral spend;
    // the rate only makes a turn wait. That asymmetry is the point, so guard it rather than leave it to a comment.
    expect(schedule[0]!.total, 'the throttle must not cause failover to the paid Candidate').toBe(0)
    expect(schedule[0]!.concurrency, 'the throttle paces tokens, not turns').toBe(0)
    // `description` is rendered verbatim into the staffing prompt (src/staffing.ts), so a stale one misinforms the
    // budget controller about what a tier costs. `large` no longer opens on a paid Candidate.
    for (const name of ['small', 'medium', 'large']) {
      expect(models({}).tiers[name]!.description, `${name}'s description must not still call it local`).not.toMatch(/\blocal\b/)
    }
    expect(models({}).tiers.large!.description, 'large no longer opens on a Candidate that costs money').toMatch(/free/)
    expect(models({}).defaultTier).toBe('medium')
    expect(models({}).utilityTier).toBe('small')
    const pricing = parsePricingYaml(readFileSync(join(repo, 'pricing.yaml'), 'utf8'))
    // Every model that costs money must be priced: costUsd falls back to `pricing.default` silently, so a catalogue
    // entry without a row books a made-up cost for as long as nobody notices. Free providers are metered at 0 and
    // never consult the table.
    // What counts as free is `endpointPolicy`'s question, not `freeProviders` alone: the per-Endpoint `free` row came
    // later and hardware that bills nothing must not be made to carry a price. Asked through the exported function,
    // so this guard cannot drift from the rule it is guarding.
    const policyConfig = { endpoints, freeProviders: core.config.freeProviders }
    const free = new Set(Object.keys(providers).filter(name => endpointPolicy(policyConfig, name).free))
    expect(free, 'the local route is metered at zero').toContain('lmstudio')
    expect(free, "the institute's own hosting is metered at zero").toContain('ait-internal')
    for (const [name, provider] of Object.entries(providers)) {
      if (free.has(name)) continue
      for (const m of provider.models) {
        expect(pricing.models[`${name}/${m.id}`] ?? pricing.models[m.id], `${name}/${m.id} needs a pricing.yaml row`).toBeDefined()
      }
    }
    expect(pricing.models['mistral/mistral-medium-latest']).toMatchObject({ input_per_1k: 0.0015, output_per_1k: 0.0075 })
    expect(costUsd(pricing, 'mistral', 'mistral-medium-latest', { input_tokens: 1000, output_tokens: 1000 })).toBeCloseTo(0.009, 6)
    // The degrade path is stated, not accidental: the local tiers list a hosted Candidate second (asserted above),
    // so an LM Studio outage moves the next turn instead of failing the run. It costs money, so `runAgent` takes it
    // only while the budget covers it (packages/runtime/tests/failover.spec.ts).
    expect(readFileSync(join(repo, '.env.example'), 'utf8')).toMatch(/^MISTRAL_API_KEY=/m)
    // gate types: config overrides the domain defaults field by field
    expect(core.gateTypes.peer_review).toEqual({ jury: ['scientific'], deciders: ['management', 'chairman'], risk: 'high' })
    expect(core.gateTypes.chairman.deciders).toEqual(['chairman'])
    expect(core.config.defaultJury).toEqual(['budget'])
    // meeting purposes registry feeds the console form
    const purposes = services.meetings.purposes()
    expect(purposes.find(p => p.id === 'new_project')?.participants).toEqual(['management', 'business', 'budget'])
    expect(purposes.find(p => p.id === 'process_change')?.needs).toBe('process')
  })

  it('removes a project with its runs, meetings, personas and memories but keeps audit, decisions and ledger', async () => {
    const { services } = makeServices({ replies: [] })
    const { core, engine } = services
    core.specialists.createProject({ id: 'old-test', display_name: 'Old test' })
    const run = engine.createRun({ process_id: 'reflection', initiator: 'human', project_id: 'old-test', deferred: true, run_context: { topic: 'x', participants: ['scientific:old-test:default'] } })
    const persona = core.specialists.resolveActor('scientific', 'old-test')
    await core.specialists.remember(persona.actor, { title: 'm', content: 'remember me', tags: [], process_id: 'reflection', stage_id: 'reflect', run_id: run.id, scope: 'instance' } as never)
    const m = services.meetings.schedule({ agenda_md: 'old', participants: ['management'], project_id: 'old-test' }).meeting
    expect(() => engine.removeProject('old-test', 'management:old-test:default')).toThrow(/only the human/)
    expect(() => engine.removeProject('old-test', 'chairman')).toThrow(/only the human/)
    expect(() => engine.removeProject('old-test')).toThrow(/meeting in progress/)
    await services.meetings.cancel(m.id)
    const auditBefore = core.store.audit.count()
    const out = engine.removeProject('old-test', 'human', 'test cleanup')
    expect(out.removed.runs).toBe(1); expect(out.removed.meetings).toBe(1); expect(out.removed.projects).toBe(1)
    expect(out.removed.personas ?? 0).toBeGreaterThan(0); expect(out.removed.memories ?? 0).toBeGreaterThan(0)
    expect(core.store.projects.has('old-test')).toBe(false); expect(core.store.runs.has(run.id)).toBe(false); expect(core.store.meetings.has(m.id)).toBe(false)
    expect(core.store.personas.list({ project_id: 'old-test' })).toEqual([])
    expect(core.store.audit.count()).toBeGreaterThan(auditBefore)
    expect(core.store.audit.list({ type: 'project/removed' }).at(-1)?.payload.project_id).toBe('old-test')
    expect(core.store.audit.verify().ok).toBe(true)
    expect(() => engine.removeProject('old-test')).toThrow()
  })

  it('removes one run with its housekeeping, and one meeting, keeping the audit chain intact', async () => {
    const { services } = makeServices({ replies: [] })
    const { core, engine } = services
    core.specialists.createProject({ id: 'debug-run', display_name: 'Debug run' })
    const run = engine.createRun({ process_id: 'reflection', initiator: 'human', project_id: 'debug-run', deferred: true, run_context: { topic: 'x', participants: ['scientific:debug-run:default'] } })
    // A reflection booked on that run is housekeeping: it has no lane of its own and must go with its parent.
    const child = engine.createRun({ process_id: 'reflection', initiator: 'human', project_id: 'debug-run', deferred: true, run_context: { topic: 'y', source_run_id: run.id, participants: ['scientific:debug-run:default'] } })
    expect(() => engine.removeRun(run.id, 'chairman')).toThrow(/only the human/)
    const out = engine.removeRun(run.id, 'human', 'debugging leftover')
    expect(out.removed.runs).toBe(2)
    expect(core.store.runs.has(run.id)).toBe(false)
    expect(core.store.runs.has(child.id)).toBe(false)
    expect(core.store.audit.list({ type: 'run/removed' }).at(-1)?.payload.run_id).toBe(run.id)

    const m = services.meetings.schedule({ agenda_md: 'debug', participants: ['management'], project_id: 'debug-run' }).meeting
    expect(() => engine.removeMeeting(m.id, 'human')).toThrow(/cancel or close it first/)
    await services.meetings.cancel(m.id)
    const gone = engine.removeMeeting(m.id, 'human', 'debugging leftover')
    expect(gone.removed.meetings).toBe(1)
    expect(core.store.meetings.has(m.id)).toBe(false)
    // The project itself is untouched, and the chain still verifies after both removals.
    expect(core.store.projects.has('debug-run')).toBe(true)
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
    // briefs are the participants' own preparation: listed as artefacts and linked per participant, never a chat turn
    expect(meetings.turns(meeting.id).filter(t => t.kind === 'worker').length).toBe(0)
    expect(core.store.audit.list({ type: 'meeting/pre-read-ready' }).filter(e => e.payload.meeting_id === meeting.id).length).toBe(2)
    expect(meetings.meeting(meeting.id).participants.every(p => p.pre_read_artefact_id)).toBe(true)
    // a brief landing in a live room reaches its author as its own and the others as a colleague's, each with the artefact id
    expect(injected.some(t => t.startsWith('[pre-read you wrote'))).toBe(true)
    expect(injected.some(t => /^\[pre-read from /.test(t))).toBe(true)
    for (const t of injected.filter(x => x.startsWith('[pre-read'))) expect(t).toMatch(/artefact art_\w+/)
    expect(meetings.meeting(meeting.id).deck_artefact_id).toBeDefined()
  })
})

describe('company processes: project start, messaging, topology change, reflection, memory review, process change', () => {
  it('runs the company on itself with gated, audited processes', async () => {
    const { services, ctx } = makeServices(cooperative, { json: () => ({ speakers: [] }) })
    const { engine, core } = services
    const collab = core.collaboration
    const events: string[] = []
    ctx.on('companai/event', e => events.push(e.type))

    // project start: the first project run waits; project-start staffs the team, proposes the topology, the chairman jury approves
    const created = engine.createRun({ process_id: 'research-to-product', project_id: 'collab-p', run_context: { topic: 'collab test' } })
    expect(created.state).toBe('waiting_project_start')
    const run = await projectReady(services, created.id)
    expect(run.state).toBe('running')
    const start = core.store.runs.list({ process_id: 'project-start', project_id: 'collab-p' })[0]!
    expect(engine.run(start.id).state).toBe('completed')
    const t1 = collab.versions('collab-p').find(v => v.source === 'project_start')!
    expect(t1, 'project-start decided a topology').toBeDefined()
    expect(t1.run_id).toBe(start.id)
    // while project-start ran, the staffed team already had a default topology; the approved one replaced it
    expect(collab.versions('collab-p').map(v => v.source)).toEqual(expect.arrayContaining(['default', 'project_start']))
    expect(collab.approved('collab-p')!.version).toBeGreaterThanOrEqual(t1.version) // the decided one, or a later `joined` version on top of it
    expect(events).toEqual(expect.arrayContaining(['project/start-scheduled', 'project/staffed', 'topology/proposed', 'jury/vote', 'decision/approved', 'process/effect-applied', 'topology/initialized', 'process/released']))
    const decision = core.store.decisions.list({ run_id: start.id }).find(d => d.stage_id === 'plan')!
    expect(decision.decided_by).toBe('chairman:company:default')
    expect(core.specialists.listInstances({ project_id: 'collab-p' }).map(i => i.role).sort()).toEqual(expect.arrayContaining(['scientific', 'engineering', 'business', 'budget', 'management']))
    expect(core.specialists.listInstances({ project_id: 'company' }).map(i => i.role)).toContain('chairman')
    // workspace: layout per the guideline, git initialised and committed at the gates, PM documents present, artefacts mirrored
    const ws = core.workspace.check('collab-p')
    expect(ws.ok).toBe(true)
    expect(ws.guideline?.id).toBe('project-folder-structure')
    expect(ws.git.initialised).toBe(true)
    expect(ws.git.commits).toBeGreaterThan(1)
    expect(core.workspace.filesExist('collab-p', ['PM/project-charter.md', 'PM/financial-plan.md', 'PM/market-analysis.md', 'PM/risk-register.md']).ok).toBe(true)
    expect(existsSync(join(ws.root, 'Personas', 'scientific--default'))).toBe(true)
    expect(core.store.artefacts.list({ project_id: 'collab-p' }).length).toBeGreaterThan(0)
    expect(existsSync(join(ws.root, 'Results', 'artefacts'))).toBe(true)
    expect(events).toEqual(expect.arrayContaining(['workspace/initialized', 'workspace/committed']))
    expect(core.store.audit.list({ type: 'guideline/created' }).length).toBeGreaterThan(5)
    // guidelines: seeded from files, selected per role/process; the staffing step saw the persona-initialization guideline
    expect(core.guidelines.current('project-folder-structure')?.version).toBe('1.0.0')
    // the secretary decided the project's templates in project-start; gate 1 checked it
    expect(core.templates.reviewStatus('collab-p').ok).toBe(true)
    expect(core.templates.current('artefact-report', 'collab-p')?.scope).toBe('project')
    expect(core.store.audit.list({ type: 'template/project-reviewed' }).length).toBeGreaterThan(3)
    expect(core.guidelines.select({ role: 'management', process_id: 'project-start' }).map(g => g.guideline_id)).toEqual(expect.arrayContaining(['persona-initialization', 'project-management', 'mission']))
    expect(core.guidelines.select({ role: 'scientific', process_id: 'research-to-product' }).map(g => g.guideline_id)).not.toContain('persona-initialization')
    expect(core.guidelines.references('project-folder-structure').some(r => r.process_id === 'project-start')).toBe(true)

    // messaging follows the topology: working group reaches peers; an outsider is blocked
    const m = collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'engineering:collab-p:default', kind: 'finding', text: 'p95 is 4.1s on the 27B model', run_id: run.id })
    expect(m.channel_id).toBe('working-group')
    expect(() => collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'research:collab-p:default', text: 'hi' })).toThrow(/no shared channel/)
    // a bare role name addresses the member of that role the sender can reach
    expect(collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'engineering', kind: 'info', text: 'by role', run_id: run.id }).to).toBe('engineering:collab-p:default')
    // and never the sender: a persona writing to its own role means the others, and resolving it to itself would
    // deliver to nobody while reporting success. Unresolved, it fails loudly and the persona can correct itself.
    expect(() => collab.send({ project_id: 'collab-p', from: 'engineering:collab-p:default', to: 'engineering', kind: 'info', text: 'to my own role' })).toThrow(/cannot reach engineering/)
    // an operator acts as `human:<name>` but sits in the topology as `human`: their answer reaches the persona, and the reply comes back
    expect(collab.send({ project_id: 'collab-p', from: 'human:alice', to: 'engineering:collab-p:default', kind: 'answer', text: 'yes, funded' }).from).toBe('human:alice')
    expect(collab.send({ project_id: 'collab-p', from: 'engineering:collab-p:default', to: 'human:alice', kind: 'answer', text: 'thanks' }).to).toBe('human:alice')
    expect(events).toContain('message/blocked')
    const digest = collab.inboxDigest('collab-p', 'engineering:collab-p:default', { run_id: run.id })
    expect(digest).toContain('p95 is 4.1s')
    expect(collab.visible('collab-p', 'engineering:collab-p:default', { unreadOnly: true })).toHaveLength(0)
    expect(events).toContain('message/delivered')

    // topology change: a worker requests a pair; budget assesses and submits; management + budget jury approve → v2
    const change = collab.requestChange({ project_id: 'collab-p', requested_by: 'business:collab-p:default', rationale: 'need a direct line for market constraints', channels: [...t1.channels, { id: 'biz-eng', name: 'biz ↔ eng', kind: 'pair', members: ['business:collab-p:default', 'engineering:collab-p:default'], purpose: 'market constraints', cross_project: false }] })
    expect(change.process_id).toBe('topology-change')
    await until(() => engine.run(change.id).state === 'completed', 'topology change')
    const t2 = collab.topology('collab-p')!
    expect(t2.version).toBe(t1.version + 1)
    expect(t2.source).toBe('topology_change')
    expect(collab.send({ project_id: 'collab-p', from: 'business:collab-p:default', to: 'engineering:collab-p:default', text: 'ship it' }).channel_id).toBe('biz-eng')
    expect(events).toEqual(expect.arrayContaining(['topology/change-requested', 'topology/changed']))

    // a persona created after the decided topology joins it: report line to management, working group, broadcasts
    const late = core.specialists.createInstance({ role: 'software_engineer', project_id: 'collab-p', character_id: 'late' })
    const tJoin = collab.ensureTopology('collab-p')!
    expect(tJoin.source).toBe('joined'); expect(tJoin.version).toBe(t2.version + 1)
    expect(tJoin.channels.find(c => c.kind === 'report' && c.members.includes(late.id))?.members).toContain('management:collab-p:default')
    expect(tJoin.channels.find(c => c.id === 'all-hands')?.members).toContain(late.id)
    expect(tJoin.channels.find(c => c.id === 'biz-eng')?.members).not.toContain(late.id)
    expect(collab.ensureTopology('collab-p')!.id).toBe(tJoin.id) // idempotent
    expect(collab.send({ project_id: 'collab-p', from: late.id, to: 'management:collab-p:default', kind: 'info', text: 'joined' }).channel_id).toBe(`report-${late.id.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`)

    // reflection: decided gates create a deferred reflection run that the idle scheduler executes (participants store memories) — except trivial stages (one cheap step, approved cleanly), which are skipped and audited
    await until(() => core.store.runs.list({ process_id: 'reflection', project_id: 'collab-p' }).some(r => r.run_context.deferred === true), 'deferred reflection run')
    expect(core.store.audit.list({ type: 'process/deferred' }).length).toBeGreaterThan(0)
    await until(() => { void core.memory.scheduleIfIdle(); return core.store.runs.list({ process_id: 'reflection', project_id: 'collab-p' }).some(r => r.state === 'completed') }, 'reflection run')
    const reflections = core.store.runs.list({ process_id: 'reflection', project_id: 'collab-p' })
    expect(reflections.some(r => (r.run_context.source as { run_id: string; stage_id: string }).run_id === start.id && (r.run_context.source as { stage_id: string }).stage_id === 'plan')).toBe(true)
    expect(reflections.some(r => (r.run_context.source as { run_id: string }).run_id === change.id)).toBe(false)
    expect(core.store.audit.list({ type: 'memory/reflection-skipped' }).some(e => e.payload.source_run_id === change.id)).toBe(true)
    expect(reflections.some(r => (r.run_context.source as { process_id: string }).process_id === 'reflection')).toBe(false)
    await until(() => core.store.knowledge.list({ scopes: [{ scope: 'instance', owner: 'budget:collab-p:default' }] }).some(k => k.source === 'reflection'), 'reflection memory')
    const mem = core.store.knowledge.list({ scopes: [{ scope: 'instance', owner: 'budget:collab-p:default' }] }).find(k => k.source === 'reflection')!
    expect(mem.specificity).toBe('stage')
    expect(mem.stage_id).toBe('plan')
    expect(mem.process_id).toBe('project-start')

    // scheduling: a request schedules the addressee, who answers in the thread; the requester can wait for it
    const req = collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'engineering:collab-p:default', kind: 'request', text: 'Which GPU did you assume?', run_id: run.id })
    await until(() => core.store.messages.list({ project_id: 'collab-p' }).some(x => x.in_reply_to === req.id), 'scheduled reply')
    const answer = core.store.messages.list({ project_id: 'collab-p' }).find(x => x.in_reply_to === req.id)!
    expect(answer.from).toBe('engineering:collab-p:default')
    expect(answer.kind).toBe('answer')
    expect(events).toEqual(expect.arrayContaining(['schedule/reply-queued', 'message/answered']))
    const decl = collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'engineering:collab-p:default', kind: 'request', text: 'Please rewrite the whole pipeline tonight.', run_id: run.id })
    await until(() => core.store.messages.list({ project_id: 'collab-p' }).some(x => x.in_reply_to === decl.id), 'declined reply')
    expect(core.store.messages.list({ project_id: 'collab-p' }).find(x => x.in_reply_to === decl.id)!.text).toMatch(/^Declined/)
    expect(events).toContain('message/declined')
    // info messages are not scheduled; they wait for the next task
    collab.send({ project_id: 'collab-p', from: 'scientific:collab-p:default', to: 'engineering:collab-p:default', kind: 'info', text: 'FYI' })
    expect(core.store.jobs.list({ kind: 'message-reply' }).length).toBe(2)

    // memory review: the psychiatrist curates (keep / retire / nominate), management proposes, psychiatrist jury approves → global
    await core.specialists.remember('scientific:collab-p:default', { title: 'Old habit', content: 'obsolete', significance: 0.3 })
    const review = core.memory.startReview('collab-p', 'human', ['test'])
    await until(() => engine.run(review.id).state === 'completed', 'memory review', 10000)
    expect(core.store.knowledge.list({ scopes: [{ scope: 'global' }] }).length).toBeGreaterThan(0)
    expect(core.store.knowledge.list({ status: 'retired' }).length).toBeGreaterThan(0)
    expect(events).toEqual(expect.arrayContaining(['memory/review-started', 'memory/kept', 'memory/retired', 'memory/nominated-global', 'memory/promoted-global', 'memory/review-completed']))
    // recall: global memory is always shown and flagged; retired never
    const recall = await core.specialists.recall('engineering:collab-p:default', 'anything', 5, { process_id: 'research-to-product', stage_id: 'ideation' })
    expect(recall.global.length).toBeGreaterThan(0)
    expect(core.specialists.renderRecall(recall)).toContain('IMPORTANT')

    // process change: from a reflection's proposal, management drafts, chairman jury approves → new version stored
    const before = engine.process('research-to-product').version
    const pc = core.memory.proposeProcessChange({ process_id: 'research-to-product', requested_by: 'scientific:collab-p:default', rationale: 'ideation needs a kill criterion', change: 'bump', project_id: 'collab-p' })
    await until(() => engine.run(pc.id).state === 'completed', 'process change', 10000)
    expect(engine.process('research-to-product').version).not.toBe(before)
    expect(events).toContain('process/definition-changed')

    // guideline change: research drafts, management jury approves → new version current, old kept; retirement via the chairman
    const gc = core.guidelines.requestChange({ requested_by: 'scientific:collab-p:default', rationale: 'data handling rules', change: 'create data-handling guideline' })
    await until(() => engine.run(gc.id).state === 'completed', 'guideline change', 10000)
    expect(core.guidelines.current('data-handling')?.version).toBe('1.0.0')
    const gu = core.guidelines.requestChange({ guideline_id: 'data-handling', requested_by: 'human', rationale: 'tighten', change: 'add licence rule' })
    await until(() => engine.run(gu.id).state === 'completed', 'guideline update', 10000)
    expect(core.guidelines.current('data-handling')?.version).toBe('1.0.1')
    expect(core.guidelines.versions('data-handling')).toHaveLength(2)
    expect(core.guidelines.select({ role: 'scientific' }).some(g => g.guideline_id === 'data-handling')).toBe(true)
    const gr = core.guidelines.requestRetire({ guideline_id: 'data-handling', requested_by: 'human', reason: 'folded into artefact-standards' })
    await until(() => engine.run(gr.id).state === 'completed', 'guideline retire', 10000)
    expect(core.guidelines.current('data-handling')).toBeUndefined()
    expect(events).toEqual(expect.arrayContaining(['guideline/proposed', 'guideline/updated', 'guideline/retired']))

    // workers: spawned by a step owner, result on the job, audited
    const stepRun = core.store.stepRuns.list({ run_id: change.id })[0]!
    const job = collab.spawnWorker({ actor: stepRun.actor, run: engine.run(change.id), stage_id: stepRun.step_id, step_id: stepRun.step_id, step_run_id: stepRun.id, stage_run_id: stepRun.stage_run_id, process_id: change.process_id, process_version: change.process_version, title: 'extract table', brief: 'pull the numbers', expected: 'a summary', allowTools: [] })
    const finished = await collab.awaitWorker(job.id, 10_000)
    expect(finished.status).toBe('done')
    expect(events).toEqual(expect.arrayContaining(['worker/spawned', 'worker/done']))
    // let background reflections settle before verifying the chain
    await until(() => !core.store.jobs.list({ status: 'running' }).length && !core.store.jobs.list({ status: 'queued' }).length, 'background jobs', 15000)
    expect(core.store.audit.verify().ok).toBe(true)
  })
})

describe('autonomy and human questions', () => {
  it('runs a project process end to end without a human click; questions are triaged before they reach the human', async () => {
    let asked = false
    const script: Script = async (call, tools) => {
      if (call.spec.label.endsWith('/ideation/frame_problem') && !asked) {
        asked = true
        const r = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: 'Canvas', content: '# Canvas' }) as { artefact_id: string }
        return { structured: { summary: 'canvas', artefact_ids: [r.artefact_id], open_questions: ['Which document classes matter most?', 'What does a wrong answer cost the customer today?'] } }
      }
      return cooperative(call, tools)
    }
    const { services } = makeServices(script, { json: () => ({ speakers: [] }) }, { autonomy: true })
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', project_id: 'auto-p', run_context: { topic: 'autonomy test' } })
    await until(() => engine.run(run.id).state === 'completed', 'autonomous run', 30000)
    expect(engine.run(run.id).completed_stages.length).toBe(engine.process('research-to-product').stages.length)
    // no human decided anything: every gate settled by its jury (or auto policy)
    expect(core.store.decisions.list({ run_id: run.id }).every(d => d.decided_by !== 'human')).toBe(true)
    // the two questions went through triage: management answered one, the other was escalated to the human
    await until(() => core.store.runs.list({ process_id: 'human-question', project_id: 'auto-p' }).some(r => r.state === 'completed'), 'triage', 15000)
    const qs = openQuestions(engine.run(run.id))
    expect(qs).toHaveLength(2)
    expect(qs.filter(q => q.answer && q.answered_by?.startsWith('management:'))).toHaveLength(1)
    expect(qs.filter(q => !q.answer && q.escalated_at)).toHaveLength(1)
    expect(core.store.audit.list({ type: 'process/questions-escalated' }).length).toBe(1)
    // the answer reached the asker as a message and later prompts carry it
    expect(core.store.messages.list({ project_id: 'auto-p' }).some(m => m.kind === 'answer' && m.text.includes('internal PDFs only'))).toBe(true)
    // the human forwards the escalated one: first to engineering, who declines (it comes back), then to scientific, who answers on the human's behalf
    const open = qs.find(q => !q.answer)!
    const q = () => openQuestions(engine.run(run.id)).find(x => x.id === open.id)!
    engine.forwardQuestion(run.id, open.id, 'engineering', 'please decline', 'human')
    expect(q().forwarded_to).toBe('engineering:auto-p:default')
    expect(core.store.messages.list({ project_id: 'auto-p' }).some(m => m.kind === 'request' && m.from === 'human' && m.text.includes('on my behalf'))).toBe(true)
    await until(() => Boolean(q().forward_declined), 'declined forward', 15000)
    expect(q().forward_declined).toContain('engineering declined')
    expect(q().answer).toBeUndefined()
    engine.forwardQuestion(run.id, open.id, 'business', '', 'human')
    await until(() => Boolean(q().answer), 'forwarded answer', 15000)
    expect(q().answered_by).toBe('business:auto-p:default')
    expect(q().answer).toContain('engineer-minutes')
    expect(core.store.audit.list({ type: 'process/question-forwarded' }).length).toBe(2)
    expect(core.store.audit.list({ type: 'process/question-forward-returned' }).length).toBe(1)
    // the asker got the answer as a message
    expect(core.store.messages.list({ project_id: 'auto-p' }).some(m => m.kind === 'answer' && m.from === 'business:auto-p:default' && m.text.includes('engineer-minutes') && m.to !== 'human')).toBe(true)
    expect(openQuestions(engine.run(run.id)).every(x => x.answer)).toBe(true)
    // console grouping: housekeeping runs (question triage, reflections) hang off their parent run instead of getting their own calendar lane or inbox group
    const triage = core.store.runs.list({ process_id: 'human-question', project_id: 'auto-p' })
    expect(triage.length).toBeGreaterThan(0)
    expect(parentRunId(triage[0]!)).toBe(run.id)
    const tl = timeline(core)
    expect(tl.lanes.some(l => l.run_id === triage[0]!.id)).toBe(false)
    const lane = tl.lanes.find(l => l.run_id === run.id)!
    expect(lane.housekeeping.some(h => h.run_id === triage[0]!.id && h.process_id === 'human-question')).toBe(true)
    // a job a restart closed is not an inbox item; a failed job of a housekeeping run is tagged with its parent
    core.store.jobs.put({ id: 'job_restart', kind: 'stage-execution', title: 'x', status: 'failed', error: 'interrupted by restart', requested_by: 'human', ref: { run_id: run.id }, created_at: Date.now(), updated_at: Date.now() })
    core.store.runs.put({ ...triage[0]!, state: 'failed', last_error: 'boom', updated_at: Date.now() })
    core.store.jobs.put({ id: 'job_hk', kind: 'stage-execution', title: 'triage step', status: 'failed', error: 'boom', requested_by: 'human', ref: { run_id: triage[0]!.id }, created_at: Date.now(), updated_at: Date.now() })
    const items = inbox(core, engine, services.decisions, services.meetings)
    expect(items.some(i => i.id === 'job:job_restart')).toBe(false)
    const hk = items.find(i => i.id === 'job:job_hk')
    expect(hk?.parent_run_id).toBe(run.id)
    expect(hk?.project_id).toBe('auto-p')
    expect(hk?.detail).toMatch(/a side task of research-to-product/)
  })
})

describe('gate verdicts: block reworks the stage, reject aborts', () => {
  it('a blocked gate reruns the stage with the feedback in the prompt; a rejected gate aborts the run', async () => {
    let round = 0
    const prompts: string[] = []
    const script: Script = async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) {
        if (!call.prompt.includes('research-to-product')) return { structured: { vote: 'approve', rationale: 'ok', confidence: 0.9, missing: [] } }
        round++; return { structured: { vote: round <= 2 ? 'block' : 'approve', rationale: round <= 2 ? 'the canvas lacks a kill criterion' : 'fixed', confidence: 0.9, missing: round <= 2 ? ['kill criterion with a number'] : [] } }
      }
      if (!call.spec.label.startsWith('jury/')) prompts.push(call.prompt)
      return cooperative(call, tools)
    }
    const { services } = makeServices(script, { json: () => ({ speakers: [] }) }, { autonomy: true })
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', project_id: 'gate-p', run_context: { topic: 'gate verdicts' } })
    // the first gate the policy does not auto-approve is blocked twice, reworked, then approved
    await until(() => Object.values((engine.run(run.id).run_context.gate_feedback as Record<string, unknown[]> | undefined) ?? {}).some(f => f.length >= 1), 'a blocked gate', 30000)
    await until(() => engine.run(run.id).state === 'completed', 'run completes after rework', 40000)
    const fb = Object.values(engine.run(run.id).run_context.gate_feedback as Record<string, unknown[]>).flat()
    expect(fb.length).toBeGreaterThanOrEqual(1)
    expect(core.store.audit.list({ type: 'process/gate-blocked' }).length).toBeGreaterThanOrEqual(1)
    expect(prompts.some(p => p.includes('Gate feedback to work in') && p.includes('kill criterion'))).toBe(true)
    expect(core.store.decisions.list({ run_id: run.id }).some(d => d.outcome === 'blocked')).toBe(true)
    // after a rework the gate pack carries one artefact per title (the latest); the earlier versions are listed as superseded
    const reworked = core.store.proposals.list({ run_id: run.id }, { orderBy: 'created_at DESC', limit: 50 }).find(p => (p.payload.superseded_artefact_ids as string[] | undefined)?.length)
    expect(reworked).toBeTruthy()
    const titles = (reworked!.payload.artefacts as { title: string }[]).map(a => a.title.toLowerCase())
    expect(new Set(titles).size).toBe(titles.length)
    for (const id of reworked!.payload.superseded_artefact_ids as string[]) expect(reworked!.payload.artefact_ids as string[]).not.toContain(id)
    // reject aborts
    const { services: s2 } = makeServices(async (call, tools) => call.spec.label.startsWith('jury/') && call.prompt.includes('research-to-product') ? { structured: { vote: 'reject', rationale: 'no market at all', confidence: 0.95, missing: [] } } : cooperative(call, tools), { json: () => ({ speakers: [] }) }, { autonomy: true })
    const r2 = s2.engine.createRun({ process_id: 'research-to-product', project_id: 'gate-q', run_context: { topic: 'reject' } })
    await until(() => s2.engine.run(r2.id).state === 'aborted', 'aborted run', 30000)
    expect(s2.engine.run(r2.id).last_error).toMatch(/rejected/)
  }, 120_000)
})

describe('templates and the secretary', () => {
  it('seeds company templates, adapts one per project via the gated processes, and the secretary sits on project juries', async () => {
    const jurors: string[] = []
    const script: Script = async (call, tools) => { if (call.spec.label.startsWith('jury/')) jurors.push(call.spec.label.split('/').pop()!); return cooperative(call, tools) }
    const { services } = makeServices(script, { json: () => ({ speakers: [] }) })
    const { engine, core } = services
    // seeded from templates/*.md, resolved per project (company set when no adaptation exists)
    expect(core.templates.current('artefact-report')?.version).toBe('1.0.0')
    expect(core.templates.resolved('tpl-p').some(t => t.template_id === 'pm-project-charter')).toBe(true)
    expect(core.templates.forStep({ project_id: 'tpl-p', process_id: 'project-start', stage_id: 'plan', step_id: 'charter' }).map(t => t.template_id)).toEqual(expect.arrayContaining(['pm-project-charter', 'artefact-report']))
    expect(core.templates.forStep({ process_id: 'reflection', stage_id: 'reflect' }).map(t => t.template_id)).not.toContain('pm-project-charter')
    // secretary is one persona for the whole company
    expect(core.specialists.resolveActor('secretary', 'tpl-p').actor).toBe('secretary:company:default')
    expect(core.specialists.resolveActor('secretary', 'other').actor).toBe('secretary:company:default')
    // company template change: secretary drafts, management + chairman jury approve
    const change = core.templates.requestChange({ requested_by: 'human', rationale: 'we need decision memos', change: 'create a decision-memo template' })
    await until(() => engine.run(change.id).state === 'completed', 'template change', 15000)
    expect(core.templates.current('decision-memo')?.version).toBe('1.0.0')
    expect(core.templates.current('decision-memo')?.scope).toBe('company')
    // project adaptation: inherits, overrides only for that project, gated by the project's management
    const adapt = core.templates.requestChange({ template_id: 'decision-memo', project_id: 'tpl-p', requested_by: 'management:tpl-p:default', rationale: 'our decisions need the customer context', change: 'add a project-specific context section' })
    expect(adapt.process_id).toBe('project-template-change')
    await until(() => ['completed', 'failed', 'waiting_gate'].includes(engine.run(adapt.id).state), 'adaptation run', 15000)
    if (engine.run(adapt.id).state === 'waiting_gate') { const p = core.store.proposals.list({ run_id: adapt.id })[0]!; await services.decisions.decide(p.id, 'approved', 'human', 'ok') }
    await until(() => engine.run(adapt.id).state === 'completed', 'adaptation applied', 15000)
    const mine = core.templates.current('decision-memo', 'tpl-p')!
    expect(mine.scope).toBe('project')
    expect(mine.parent_id).toBe(core.templates.current('decision-memo')!.id)
    expect(core.templates.current('decision-memo', 'other')!.scope).toBe('company')
    expect(core.templates.resolved('tpl-p').find(t => t.template_id === 'decision-memo')!.scope).toBe('project')
    // the secretary joins project-process juries (not company-process ones)
    const run = await projectReady(services, engine.createRun({ process_id: 'research-to-product', project_id: 'tpl-p', run_context: { topic: 'templates' } }).id)
    await engine.executeStageNow(run.id)
    await engine.proposeGate(run.id, { confidence: 0.5 })
    const prop = core.store.proposals.list({ run_id: run.id })[0]!
    await services.decisions.runJury(prop.id)
    expect(core.store.proposals.require(prop.id).jury!.votes.some(v => v.role === 'secretary')).toBe(true)
    // artefacts record the template they follow
    const arts = core.store.artefacts.list({ run_id: run.id })
    expect(arts.length).toBeGreaterThan(0)
    expect(core.store.audit.list({ type: 'template/created' }).length).toBeGreaterThan(5)
  }, 60_000)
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

describe('Leitprojekt: umbrella work without a deliverable, booking, catalogue', () => {
  it('creates a Leitprojekt with charter (leit-start staffs, sets up and gates its topology), books unassignable spend to it, runs knowledge-index and fills the catalogue', async () => {
    // A small world on disk: a git repo with a README, publications as .tex/.md, a data folder, a contracts folder (catalogued like anything else).
    const world = mkdtempSync(join(tmpdir(), 'companai-world-'))
    const repo = join(world, 'Code', 'FlowDiffusion')
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'README.md'), '# FlowDiffusion\n\nOptical flow estimation with diffusion models for UAV footage.\n')
    writeFileSync(join(repo, 'src', 'train.py'), 'print(1)\n')
    writeFileSync(join(repo, 'src', 'model.py'), 'print(2)\n')
    execFileSync('git', ['-C', repo, 'init', '-q'])
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'])
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first'])
    mkdirSync(join(world, 'Documents', 'publications', 'SENSORS 2024'), { recursive: true })
    writeFileSync(join(world, 'Documents', 'publications', 'SENSORS 2024', 'paper.tex'), '\\title{Sleep staging from wrist actigraphy}\n\\begin{document}Deep learning for sleep.\\end{document}\n')
    writeFileSync(join(world, 'Documents', 'publications', 'notes.md'), '# Reading notes\n\nOn sleep staging.\n')
    mkdirSync(join(world, 'Documents', 'Verträge'), { recursive: true })
    writeFileSync(join(world, 'Documents', 'Verträge', 'contract.md'), '# Secret contract\n\nsalary 1e6\n')
    mkdirSync(join(world, 'Data', 'flights'), { recursive: true })
    for (let i = 0; i < 15; i++) writeFileSync(join(world, 'Data', 'flights', `run${i}.csv`), 'a,b\n1,2\n')
    mkdirSync(join(world, 'Outside'), { recursive: true })

    const annotated: string[] = []
    const script: Script = async (call, tools) => {
      const label = call.spec.label
      if (label.includes('/survey/')) {
        const r = String(await callTool(tools, 'companai_catalogue_scan', {}))
        expect(r).toMatch(/repo 1/)
        expect(r).toMatch(new RegExp(`- ${join(world, 'Code').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: repo 1`))
        // anything outside the charter is refused
        expect(String(await callTool(tools, 'companai_catalogue_scan', { roots: [join(world, 'Outside')] }))).toMatch(/outside the charter roots/)
        const a = await callTool(tools, 'companai_publish_artefact', { kind: 'table', title: 'Survey report', content: `| root | kind | n |\n|---|---|---|\n| x | repo | 1 |\n\n${r}` }) as { artefact_id: string }
        return { structured: { summary: 'scanned', artefact_ids: [a.artefact_id], open_questions: [] } }
      }
      if (label.includes('/annotate/')) {
        // A lazy librarian: annotates at most two entries per attempt; the tool-set check must continue the step until done.
        const listing = String(await callTool(tools, 'companai_catalogue_list', { annotated: false, limit: 60 }))
        const all = [...listing.matchAll(/^### (cat_\w+) \[(\w+)\]/gm)].map(m => ({ id: m[1]!, kind: m[2]! }))
        const ids = all.slice(0, 2)
        const required = all.slice(2).filter(x => ['repo', 'publication', 'dataset'].includes(x.kind))
        if (ids.length) {
          const r = String(await callTool(tools, 'companai_catalogue_annotate', { entries: ids.map(x => ({ id: x.id, summary: `A ${x.kind} we own; useful for testing.`, tags: [x.kind, 'test'], related_projects: ['proj-a'] })) }))
          expect(r).toMatch(/Annotated \d+/)
          annotated.push(...ids.map(x => x.id))
        }
        // publishes only when no repo/publication/dataset is left: earlier attempts end without an artefact and must count as progress
        if (required.length) return { structured: { summary: `annotated ${ids.length}, ${required.length} more to do`, artefact_ids: [], open_questions: [] } }
        const a = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: 'Catalogue additions', content: `# Additions\n\n${ids.length} annotated` }) as { artefact_id: string }
        return { structured: { summary: 'annotated', artefact_ids: [a.artefact_id], open_questions: [] } }
      }
      if (label.includes('/index/')) {
        const r = String(await callTool(tools, 'companai_catalogue_write_index', {}))
        expect(r).toMatch(/published it as artefact art_/)
        const hit = String(await callTool(tools, 'companai_catalogue_search', { query: 'optical flow' }))
        expect(hit).toContain('FlowDiffusion')
        const a = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: 'Standing questions', content: '# Standing questions\n\nFlowDiffusion.' }) as { artefact_id: string }
        return { structured: { summary: 'index written', artefact_ids: [a.artefact_id], open_questions: [] } }
      }
      return cooperative(call, tools)
    }
    const { services } = makeServices(script, { json: () => ({ speakers: [] }) }, { autonomy: true })
    const { core, engine } = services
    const leit = core.specialists.createProject({ id: 'library', display_name: 'Knowledge & Library', kind: 'leit', charter: { mission: 'Know what we have.', standing_questions: ['What optical-flow code exists?'], roots: [join(world, 'Code'), join(world, 'Documents'), join(world, 'Data')] }, monthly_cap_usd: 50, default_booking: true })
    expect(leit.kind).toBe('leit')
    expect(leit.default_booking).toBe(true)
    expect(() => core.specialists.createProject({ id: 'plain', display_name: 'Plain', charter: { roots: ['/'] } })).toThrow(/Leitprojekt/)
    expect(core.store.audit.list({ type: 'project/created' }).length).toBe(1)
    // unassignable spend (no run, no meeting, no persona project) lands on the default-booking Leitprojekt
    core.meter({ provider: 'test', model: 'fake-model', usage: { inputTokens: 1000, outputTokens: 100 }, sessionId: 'ses_adhoc' }, { actor: 'human:chat' })
    expect(core.store.ledger.list({ project_id: 'library' })).toHaveLength(1)
    // a second default-booking Leitprojekt takes the flag over
    const other = core.specialists.createProject({ id: 'strategy', display_name: 'Strategy', kind: 'leit', default_booking: true })
    expect(other.default_booking).toBe(true)
    expect(core.store.projects.get('library')?.default_booking).toBe(false)
    core.specialists.updateProject('library', { default_booking: true, monthly_cap_usd: 20 })
    expect(core.store.projects.get('strategy')?.default_booking).toBe(false)
    expect(core.store.projects.get('library')?.monthly_cap_usd).toBe(20)
    expect(core.defaultBookingProject()?.id).toBe('library')

    // Creating the Leitprojekt started `leit-start` (not project-start): team, folder, charter, topology gated by the chairman.
    const start = core.store.runs.list({ project_id: 'library' }).find(r => r.process_id === 'leit-start')!
    expect(start).toBeDefined()
    expect(core.store.runs.list({ project_id: 'library' }).some(r => r.process_id === 'project-start')).toBe(false)
    // the Leitprojekt's own runs wait for it like any project run waits for project-start
    const created = engine.createRun({ process_id: 'knowledge-index', project_id: 'library', run_context: { topic: 'first survey' }, budget_cap_usd: 10 })
    expect(created.state).toBe('waiting_project_start')
    const run = await projectReady(services, created.id)
    expect(engine.run(start.id).state).toBe('completed')
    // leit-start decided the topology. The released knowledge-index run may already have started its first stage, which
    // adds the librarian (a role leit-start's proposal did not have) as a later `joined` version — so assert on the
    // decided version, not on whichever is active at this instant.
    const versions = core.collaboration.versions('library')
    const decided = versions.find(v => v.source === 'project_start')!
    expect(decided, `a project_start topology among ${versions.map(v => v.source).join(', ')}`).toBeDefined()
    expect(decided.run_id).toBe(start.id)
    const topo = core.collaboration.approved('library')!
    expect(['project_start', 'joined']).toContain(topo.source)
    expect(topo.version).toBeGreaterThanOrEqual(decided.version)
    expect(core.workspace.filesExist('library', ['PM/project-charter.md']).ok).toBe(true)
    await until(() => engine.run(run.id).state === 'completed', 'knowledge-index run', 40000)
    // the catalogue holds the world: repo, tex publication as document, note, dataset, the contract with its excerpt
    const entries = core.store.catalogue.list({ project_id: 'library' }, 100)
    const byPath = (p: string) => entries.find(e => e.path === p)
    expect(byPath(repo)?.kind).toBe('repo')
    expect((byPath(repo)?.meta as { languages: Record<string, number> }).languages.Python).toBe(2)
    expect(byPath(repo)?.excerpt).toContain('Optical flow')
    expect(byPath(join(world, 'Documents', 'publications', 'SENSORS 2024', 'paper.tex'))?.title).toBe('Sleep staging from wrist actigraphy')
    expect(byPath(join(world, 'Data', 'flights'))?.kind).toBe('dataset')
    expect(byPath(join(world, 'Documents', 'Verträge', 'contract.md'))?.excerpt).toContain('salary')
    expect(entries.every(e => e.annotated_at)).toBe(true)
    expect(annotated.length).toBe(entries.length)
    // the engine continued the annotate steps (own step runs, audited) until the catalogue check passed
    expect(core.store.audit.list({ type: 'process/step-continued' }).length).toBeGreaterThan(0)
    expect(core.store.audit.list({ type: 'process/step-progress' }).length).toBeGreaterThan(0)
    expect(core.store.stepRuns.list({ run_id: run.id }).filter(s => s.step_id === 'repos-and-publications').length).toBeGreaterThan(1)
    // the index tool published the artefact itself and the step counted it
    expect(core.store.artefacts.list({ run_id: run.id }).filter(a => a.title === 'Library index')).toHaveLength(1)
    // the index was written into the Leitprojekt folder and the prompt carried the charter
    const indexPath = join(core.workspace.rootFor('library'), 'Library', 'INDEX.md')
    expect(existsSync(indexPath)).toBe(true)
    expect(readFileSync(indexPath, 'utf8')).toContain('FlowDiffusion')
    expect(core.store.audit.list({ type: 'catalogue/scanned' }).length).toBeGreaterThan(0)
    expect(core.store.audit.list({ type: 'catalogue/index-written' }).length).toBe(1)
    // every run step got the catalogue search tool; the run's spend is booked to the Leitprojekt
    expect(core.projectSpend('library')).toBeGreaterThan(0)
    expect(core.store.ledger.list({ run_id: run.id }).every(e => e.project_id === 'library')).toBe(true)
    // the index tool: whole index, one section, unknown library
    const indexTool = core.catalogue.indexTool()
    const idx = String(await indexTool.execute({} as never, {} as never))
    expect(idx).toContain('# Library index')
    expect(idx).toContain('FlowDiffusion')
    expect(String(await indexTool.execute({ kind: 'repo' } as never, {} as never))).toMatch(/^## Code repositories/)
    expect(String(await indexTool.execute({ project_id: 'nope' } as never, {} as never))).toMatch(/has no catalogue/)
    // a re-scan changes nothing and keeps every annotation
    const again = core.catalogue.scan('library', 'human')
    expect(again.changed).toBe(0)
    expect(again.created).toBe(0)
    expect(core.store.catalogue.count({ project_id: 'library', annotated: false })).toBe(0)
    // the monthly cap blocks a new run's pre-flight once this month's spend is at the cap
    core.specialists.updateProject('library', { monthly_cap_usd: 0.0000001 })
    const run2 = engine.createRun({ process_id: 'knowledge-index', project_id: 'library', run_context: { topic: 'again' } })
    await until(() => engine.run(run2.id).state === 'blocked_budget', 'monthly cap block', 15000)
    expect(engine.run(run2.id).last_error).toMatch(/monthly cap/)
    expect(core.store.audit.verify().ok).toBe(true)
  })
})

describe('restart recovery', () => {
  it('re-executes interrupted stages, keeps live meetings and respawns their workers, re-prepares, caps crash loops', async () => {
    const { recoverAfterRestart } = await import('../src/recovery.ts')
    // Process A: the librarian and a meeting worker hang forever, as if the process died mid-step.
    const never = new Promise<never>(() => {})
    const lib: Script = async (call, tools) => {
      const label = call.spec.label
      if (label.startsWith('worker/')) { await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: 'Memo', content: '# Memo' }); return { structured: { summary: 'memo written', artefact_ids: [] } } }
      if (label.includes('/survey/')) { const a = await callTool(tools, 'companai_publish_artefact', { kind: 'table', title: 'Survey report', content: '| root | kind | n |\n|---|---|---|' }) as { artefact_id: string }; return { structured: { summary: 'scanned', artefact_ids: [a.artefact_id], open_questions: [] } } }
      if (label.includes('/annotate/') || label.includes('/index/')) { const a = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: label.includes('/index/') ? 'Standing questions' : 'Catalogue additions', content: '# ok' }) as { artefact_id: string }; return { structured: { summary: 'done', artefact_ids: [a.artefact_id], open_questions: [] } } }
      return cooperative(call, tools)
    }
    const hanging: Script = async (call, tools) => { if (call.spec.label.includes('/annotate/') || call.spec.label.startsWith('worker/')) await never; return lib(call, tools) }
    const injected: string[] = []
    const stubAgents = (svc: ReturnType<typeof makeServices>['services']) => { svc.core.createPersistentAgent = (async (spec) => ({ sessionId: `ses_${spec.label}`, agent: {} as never, route: spec.route, async send() { return { sessionId: 's', text: 'Yes, we are back.', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }, toolCalls: [], retries: 0, turnEnd: 'completed', route: spec.route, startSeq: 0, endSeq: 1 } }, inject(t: string) { injected.push(t) }, cancel() {}, async dispose() {} })) as never }
    const A = makeServices(hanging, { json: () => ({ speakers: [] }) }, { autonomy: true })
    stubAgents(A.services)
    A.services.core.specialists.createProject({ id: 'lib2', display_name: 'Library 2', kind: 'leit', charter: { roots: [] } })
    const run = A.services.engine.createRun({ process_id: 'knowledge-index', project_id: 'lib2', run_context: { topic: 'restart test' } })
    await until(() => A.services.engine.run(run.id).state === 'executing' && A.services.engine.run(run.id).completed_stages.includes('survey'), 'annotate stage hanging', 20000)
    const { meeting } = await A.services.meetings.meetNow({ agenda_md: 'restart test', participants: ['management'], project_id: 'lib2' })
    await until(() => A.services.meetings.meeting(meeting.id).status === 'live', 'meeting live')
    const { job: worker } = A.services.meetings.spawnWorker(meeting.id, 'management:lib2:default', 'write a memo', 'human')
    const prep = A.services.meetings.schedule({ agenda_md: 'prepare me', participants: ['management'], project_id: 'lib2', prepare: false }).meeting
    A.services.core.store.meetings.put({ ...prep, status: 'preparing', updated_at: Date.now() })
    const looping = A.services.engine.createRun({ process_id: 'knowledge-index', project_id: 'lib2', run_context: { topic: 'crash loop', restart_recoveries: 3 }, deferred: true })
    A.services.core.store.runs.put({ ...A.services.engine.run(looping.id), state: 'executing', updated_at: Date.now() })
    await until(() => A.services.core.store.jobs.list({ status: 'running' }).length >= 2, 'jobs running')

    // Process B: same database, fresh memory, agents that finish their work.
    const B = makeServices(lib, { json: () => ({ speakers: [] }) }, { autonomy: true, dataDir: A.dir })
    stubAgents(B.services)
    const rec = recoverAfterRestart(B.services, { recover: true, readyAfterMs: 0 })
    const { core, engine, meetings } = B.services
    expect(rec.jobs_interrupted).toBeGreaterThanOrEqual(2)
    expect(core.store.jobs.list({ status: ['queued', 'running'] }).filter(j => j.created_at < rec.jobs_interrupted)).toHaveLength(0)
    expect(core.store.stepRuns.list({ run_id: run.id }).some(sr => sr.state === 'running')).toBe(false)
    expect(core.store.stepRuns.list({ run_id: run.id }).some(sr => sr.state === 'cancelled' && sr.error === 'interrupted by restart')).toBe(true)
    expect(core.store.jobs.get(worker.id)?.status).toBe('failed')
    expect(core.store.jobs.get(worker.id)?.error).toBe('interrupted by restart')
    // the interrupted stage runs again and the run finishes; the crash-looping run is parked with a reason
    expect(rec.runs_reexecuted).toContain(run.id)
    expect(rec.runs_given_up).toContain(looping.id)
    expect(engine.run(looping.id).state).toBe('failed')
    expect(engine.run(looping.id).last_error).toMatch(/3 restarts in a row/)
    expect(engine.run(run.id).run_context.restart_recoveries).toBe(1)
    await until(() => engine.run(run.id).state === 'completed', 'recovered run completes', 40000)
    expect(core.store.audit.list({ type: 'process/resumed' }).some(e => e.payload.run_id === run.id)).toBe(true)
    // the live meeting stayed live; its worker was spawned again and reported into the meeting
    expect(rec.meetings_kept_live).toContain(meeting.id)
    expect(meetings.meeting(meeting.id).status).toBe('live')
    expect(rec.workers_respawned).toHaveLength(1)
    const again = core.store.jobs.get(rec.workers_respawned[0]!)!
    expect(again.ref.restarted_from).toBe(worker.id)
    expect(again.ref.task).toBe('write a memo')
    await until(() => core.store.jobs.get(again.id)?.status === 'done', 'respawned worker done')
    expect(meetings.turns(meeting.id).some(t => t.kind === 'worker' && t.text.includes('memo written'))).toBe(true)
    // the participants rejoin with the transcript on the next turn
    const said = meetings.say(meeting.id, 'are we back?')
    await said.done
    expect(meetings.turns(meeting.id).some(t => t.kind === 'system' && t.text.includes('restarted'))).toBe(true)
    expect(injected.some(t => t.includes('You rejoin this meeting in progress') && t.includes('memo written'))).toBe(true)
    // the preparing meeting is prepared again
    expect(rec.meetings_reprepared).toContain(prep.id)
    await until(() => ['ready', 'scheduled'].includes(meetings.meeting(prep.id).status) && Boolean(meetings.meeting(prep.id).deck_artefact_id), 'meeting re-prepared', 20000)
    expect(core.store.audit.list({ type: 'system/recovered' })).toHaveLength(1)
    expect(core.store.audit.verify().ok).toBe(true)

    // Recovery off: interrupted work is parked, not re-entered.
    core.store.runs.put({ ...engine.run(run.id), state: 'executing', updated_at: Date.now() })
    const off = recoverAfterRestart(B.services, { recover: false, readyAfterMs: 0 })
    expect(off.runs_reexecuted).toHaveLength(0)
    expect(engine.run(run.id).state).toBe('failed')
    expect(engine.run(run.id).last_error).toMatch(/resume to retry/)
  })
})

describe('jury retry', () => {
  it('re-fires a jury whose jurors crashed, with backoff, then decides; gives up after the retries', async () => {
    let crash = false
    const jurySpecs: { allowTools?: string[]; cwd?: string; role: string }[] = []
    const script: Script = async (call, tools) => {
      if (call.spec.label.startsWith('jury/')) jurySpecs.push({ role: call.spec.label.split('/').pop()!.split(':')[0]!, ...(call.spec.allowTools ? { allowTools: call.spec.allowTools } : {}), ...(call.spec.cwd ? { cwd: call.spec.cwd } : {}) })
      if (call.spec.label.startsWith('jury/') && crash) return { error: 'SERVER: Engine protocol predict stream returned an error', text: '' }
      if (call.spec.label.includes('/survey/')) { const a = await callTool(tools, 'companai_publish_artefact', { kind: 'table', title: 'Survey report', content: '| a |\n|---|' }) as { artefact_id: string }; return { structured: { summary: 'ok', artefact_ids: [a.artefact_id], open_questions: [] } } }
      if (call.spec.label.includes('/annotate/') || call.spec.label.includes('/index/')) { const a = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: 'x', content: '# x' }) as { artefact_id: string }; return { structured: { summary: 'ok', artefact_ids: [a.artefact_id], open_questions: [] } } }
      return cooperative(call, tools)
    }
    const { services } = makeServices(script, { json: () => ({ speakers: [] }) }, { autonomy: true })
    const { core, engine, decisions } = services
    core.specialists.createProject({ id: 'lib3', display_name: 'Library 3', kind: 'leit', charter: { roots: [] } })
    // leit-start passes its gates with a working jury; the crashing jury below is the one of the knowledge-index run
    const run = await projectReady(services, engine.createRun({ process_id: 'knowledge-index', project_id: 'lib3', run_context: { topic: 'jury retry' } }).id)
    jurySpecs.length = 0
    crash = true
    await until(() => engine.run(run.id).state === 'waiting_gate' && core.store.audit.list({ type: 'decision/jury-failed' }).length === 1, 'jury crashed once', 30000)
    const p = () => decisions.pending().find(x => x.run_id === run.id)!
    expect(p().payload.jury_failures).toBe(1)
    expect(p().jury?.votes.every(v => v.vote === 'abstain' && v.rationale.startsWith('agent failed'))).toBe(true)
    // before the backoff nothing happens; after it the tick re-fires the jury (still crashing → second failure)
    expect((await decisions.tick(Date.now())).some(a => a.action.startsWith('jury-refired'))).toBe(false)
    expect((await decisions.tick(Date.now() + 61_000)).some(a => a.action.startsWith('jury-refired'))).toBe(true)
    // while that jury is voting a later tick must not fire a second one
    expect((await decisions.tick(Date.now() + 62_000)).some(a => a.action.startsWith('jury-refired'))).toBe(false)
    await until(() => core.store.audit.list({ type: 'decision/jury-failed' }).length === 2, 'second failure')
    expect(p().payload.jury_inflight).toBeNull()
    expect(p().payload.jury_failures).toBe(2)
    // the model is back: the next retry decides the gate and the run finishes without a human
    crash = false
    await decisions.tick(Date.now() + 10 * 60_000)
    await until(() => engine.run(run.id).state === 'completed', 'decided after retry', 30000)
    expect(core.store.decisions.list({ run_id: run.id }).some(d => d.decided_by.startsWith('management:'))).toBe(true)
    // jurors can read the project folder to verify claims (read-only harness tools, cwd = project root), never write
    expect(jurySpecs.length).toBeGreaterThan(0)
    for (const j of jurySpecs) { expect(j.allowTools).toEqual(['read', 'glob', 'grep', 'read_image']); expect(j.cwd).toBe(core.workspace.rootFor('lib3')) }
    // a management gate is judged by its own jury (management + the secretary as form reviewer), never by the config-wide default jury
    expect(new Set(jurySpecs.map(j => j.role))).toEqual(new Set(['management', 'secretary']))
    // a jury that never recovers is left to the human after MAX_JURY_RETRIES
    crash = true
    const run2 = engine.createRun({ process_id: 'knowledge-index', project_id: 'lib3', run_context: { topic: 'gives up' } })
    await until(() => engine.run(run2.id).state === 'waiting_gate' && core.store.audit.list({ type: 'decision/jury-failed' }).length === 3, 'first failure of run 2', 30000)
    for (let i = 0; i < 4; i++) { await decisions.tick(Date.now() + (i + 1) * 30 * 60_000); await new Promise(r => setTimeout(r, 150)) }
    await until(() => core.store.audit.list({ type: 'decision/jury-given-up' }).length === 1, 'gave up')
    const p2 = decisions.pending().find(x => x.run_id === run2.id)!
    expect(p2.status).toBe('pending')
    expect(p2.payload.jury_retry_at).toBeNull()
    expect((await decisions.tick(Date.now() + 60 * 60_000)).filter(a => a.proposal_id === p2.id && a.action.startsWith('jury-refired'))).toHaveLength(0)
    expect(core.store.audit.verify().ok).toBe(true)
  })
})

describe('workspace guard: bash write intent', () => {
  it('holds only commands that write outside, never reads, regex tokens or awk programs', () => {
    expect(bashWriteTargets('ls -la /home/me/Code | head')).toEqual([])
    expect(bashWriteTargets("grep -rl 'optical' /home/me/Documents /home/me/Notizen | wc -l")).toEqual([])
    expect(bashWriteTargets("awk '/^-/{f=0} /^##/{print}' /home/me/Documents/x.md")).toEqual([])
    expect(bashWriteTargets('find /home/me/Code -maxdepth 2 -name "*.py" | sort')).toEqual([])
    expect(bashWriteTargets('cat /home/me/a.txt > /home/me/out.txt')).toEqual(['/home/me/out.txt'])
    expect(bashWriteTargets('echo hi >> /home/me/log.txt 2>/dev/null')).toEqual(['/home/me/log.txt'])
    expect(bashWriteTargets('ls | tee /home/me/listing.txt')).toEqual(['/home/me/listing.txt'])
    expect(bashWriteTargets('mkdir -p /home/me/new && cp /home/me/a /home/me/new/b')).toEqual(['/home/me/new', '/home/me/a', '/home/me/new/b'])
    expect(bashWriteTargets("sed -i 's/a/b/' /home/me/f.txt")).toEqual(['/home/me/f.txt'])
    expect(bashWriteTargets("sed -n '1,5p' /home/me/f.txt")).toEqual([])
    expect(bashWriteTargets('rm -rf /home/me/tmpdir')).toEqual(['/home/me/tmpdir'])
    expect(bashWriteTargets('git clone https://x/y.git /home/me/y')).toEqual(['/home/me/y'])
    expect(bashWriteTargets('git -C /home/me/Code/x log -1')).toEqual([])
    expect(bashWriteTargets('tar -xzf a.tgz -C /home/me/unpack')).toEqual(['/home/me/unpack'])
    expect(bashWriteTargets('pdftotext -l 1 /home/me/paper.pdf -')).toEqual([])
    expect(bashWriteTargets('pdftotext /home/me/paper.pdf /home/me/paper.txt')).toEqual([])
  })

  it('keeps a quoted or escaped path whole, so a project folder with a space in its name is not read as its parent', () => {
    expect(bashWriteTargets('cp /home/me/a "/home/me/My Projects/p/b.md"')).toEqual(['/home/me/a', '/home/me/My Projects/p/b.md'])
    // A persona works from the project root and writes relative paths; the guard resolves them against its cwd.
    expect(bashWriteTargets('mkdir -p Data/raw/deep')).toEqual(['Data/raw/deep'])
    expect(bashWriteTargets('cp Work/a.csv Data/raw/a.csv')).toEqual(['Work/a.csv', 'Data/raw/a.csv'])
    expect(bashWriteTargets('echo hi > Data/raw/z.txt')).toEqual(['Data/raw/z.txt'])
    expect(bashWriteTargets("sed -i 's/a/b/' Data/raw/f.csv")).toEqual(['Data/raw/f.csv'])
    expect(bashWriteTargets('tar -xf a.tar -C Data/raw')).toEqual(['Data/raw'])
    expect(bashWriteTargets('git clone https://x/y.git Data/raw/y')).toEqual(['Data/raw/y'])
    expect(bashWriteTargets("mkdir -p '/home/me/My Projects/p/Work'")).toEqual(['/home/me/My Projects/p/Work'])
    expect(bashWriteTargets('touch /home/me/My\\ Projects/p/x')).toEqual(['/home/me/My Projects/p/x'])
    expect(bashWriteTargets('echo hi > "/home/me/My Projects/p/out.txt"')).toEqual(['/home/me/My Projects/p/out.txt'])
    // A `;` inside quotes is text, not the end of the command.
    expect(bashWriteTargets(`sed -i 's/a;b/c/' "/home/me/My Projects/p/f.txt"`)).toEqual(['/home/me/My Projects/p/f.txt'])
  })

  it('expands ~ and leaves what it cannot resolve alone', () => {
    expect(bashWriteTargets('touch ~/notes.txt')).toEqual([`${homedir()}/notes.txt`])
    expect(bashWriteTargets('touch "~/notes.txt"'), 'quoted tilde is a literal directory named ~, as in any shell').toEqual(['~/notes.txt'])
    expect(bashWriteTargets('cp /home/me/a "$DEST/b"'), 'an unexpanded variable is not a path this guard claims to know').toEqual(['/home/me/a'])
  })
})

describe('workspace: the project folder a step writes in', () => {
  it('creates the folder instead of falling back, so the setup step is not held for writing its own README', async () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const root = core.workspace.rootFor('fresh-p')
    expect(existsSync(root), 'not created before the first step').toBe(false)
    const cwd = core.workspace.cwdFor('fresh-p', 'engineering:fresh-p:default')
    // The cwd the harness sandbox bounds writes by, and the root the guard bounds them by, are the same folder.
    expect(cwd).toBe(root)
    expect(existsSync(root)).toBe(true)
    const guard = core.workspace.guardFor({ project_id: 'fresh-p', actor: 'engineering:fresh-p:default', cwd })
    expect(guard({ name: 'write', arguments: { file_path: 'README.md' } } as never), 'its own README is not a held write').toBeUndefined()
    expect(guard({ name: 'write', arguments: { file_path: join(root, 'PM', 'charter.md') } } as never)).toBeUndefined()
    const held = guard({ name: 'write', arguments: { file_path: '/etc/companai-probe' } } as never)
    expect(String(held), 'a write that really is outside is refused').toMatch(/outside the project folder/)
    expect(core.workspace.pending('fresh-p'), 'and asks nobody until the persona does').toHaveLength(0)
  })

  it('holds str_replace_editor the same as write, and reads through it freely', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('sre-p', 'engineering:sre-p:default')
    const guard = core.workspace.guardFor({ project_id: 'sre-p', actor: 'engineering:sre-p:default', cwd })
    expect(guard({ name: 'str_replace_editor', arguments: { command: 'view', path: '/etc/hosts' } } as never), 'reading is never held').toBeUndefined()
    expect(guard({ name: 'str_replace_editor', arguments: { command: 'create', path: join(cwd, 'PM', 'x.md') } } as never)).toBeUndefined()
    expect(String(guard({ name: 'str_replace_editor', arguments: { command: 'create', path: '/etc/companai-probe' } } as never))).toMatch(/outside the project folder/)
  })

  it('approves the path it was asked about, not the folder it sits in', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const outside = join(tmpdir(), 'companai-scope-test')
    const cwd = core.workspace.cwdFor('scope-p', 'engineering:scope-p:default')
    const guard = core.workspace.guardFor({ project_id: 'scope-p', actor: 'engineering:scope-p:default', cwd })
    expect(String(guard({ name: 'write', arguments: { file_path: join(outside, 'a.md') } } as never))).toMatch(/outside the project folder/)
    core.workspace.askForWrite({ project_id: 'scope-p', actor: 'engineering:scope-p:default', path: join(outside, 'a.md'), why: 'the comparison table the other project reads' })
    const held = core.workspace.pending('scope-p')[0]!
    expect(held.scope, 'a held write is about one path until somebody widens it').toBe('path')
    expect(held.arguments, 'what the persona was doing is kept with the request').toContain('a.md')
    core.workspace.decideWrite(held.id, 'approved', 'human', 'ok')
    expect(guard({ name: 'write', arguments: { file_path: join(outside, 'a.md') } } as never), 'the approved path goes through').toBeUndefined()
    expect(String(guard({ name: 'write', arguments: { file_path: join(outside, 'b.md') } } as never)), 'its sibling does not').toMatch(/outside the project folder/)
    core.workspace.askForWrite({ project_id: 'scope-p', actor: 'engineering:scope-p:default', path: join(outside, 'b.md'), why: 'the same table, second half' })
    const sibling = core.workspace.pending('scope-p')[0]!
    core.workspace.decideWrite(sibling.id, 'approved', 'human', 'stop asking about this folder', 'subtree')
    expect(guard({ name: 'write', arguments: { file_path: join(outside, 'deep', 'c.md') } } as never), 'a subtree approval covers the folder the path sits in').toBeUndefined()
  })
})

describe('protected folders', () => {
  it('refuses a write into one, names the tool that asks, and opens the folder only for the run a jury let in', async () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core, engine } = services
    const cwd = core.workspace.cwdFor('prot-p', 'engineering:prot-p:default')
    core.workspace.setProtectedDirs('prot-p', [{ path: 'Data/raw', jury: ['budget'], reason: 'the measurements are what everything else is checked against' }], 'human')
    const run = engine.createRun({ process_id: 'project-start', project_id: 'prot-p', initiator: 'human' })
    const guard = core.workspace.guardFor({ project_id: 'prot-p', actor: 'engineering:prot-p:default', cwd, run_id: run.id })
    expect(guard({ name: 'write', arguments: { file_path: join(cwd, 'Work', 'notes.md') } } as never), 'the rest of the project is untouched').toBeUndefined()
    expect(guard({ name: 'read', arguments: { file_path: join(cwd, 'Data', 'raw', 'x.csv') } } as never), 'reading is never restricted').toBeUndefined()
    const held = String(guard({ name: 'write', arguments: { file_path: join(cwd, 'Data', 'raw', 'x.csv') } } as never))
    expect(held).toMatch(/companai_claim_write/)
    expect(core.workspace.pending('prot-p'), 'a protected folder is not a held write: it is a claim').toHaveLength(0)
    // Creating a directory under one is itself a write.
    expect(String(guard({ name: 'bash', arguments: { command: 'mkdir -p Data/raw/deep' } } as never))).toMatch(/companai_claim_write/)
    expect(core.workspace.readOnlyRootsFor('prot-p', run.id)).toEqual([join(cwd, 'Data/raw')])

    const claim = core.workspace.claimWrite({ project_id: 'prot-p', actor: 'engineering:prot-p:default', run, path: 'Data/raw/x.csv', intent: 'Write the calibration table the analysis stage needs, which has nowhere else to live.' })
    expect(claim.run_context.gate_jury, "the folder's own jury judges entry to it").toEqual(['budget'])
    expect(() => core.workspace.claimWrite({ project_id: 'prot-p', actor: 'engineering:prot-p:default', run, path: 'Data/raw/y.csv', intent: 'Something else entirely that also wants to live in there.' }), 'one claim per folder per run while it is being judged').toThrow(/already being judged/)
    // A claim that fell over was judged by nobody, so the persona may ask again; one a jury refused may not.
    core.store.runs.put({ ...core.store.runs.require(claim.id), state: 'failed' })
    const again = core.workspace.claimWrite({ project_id: 'prot-p', actor: 'engineering:prot-p:default', run, path: 'Data/raw/x.csv', intent: 'Write the calibration table the analysis stage needs, which has nowhere else to live.' })
    core.store.runs.put({ ...core.store.runs.require(again.id), state: 'interrupted' })
    expect(() => core.workspace.claimWrite({ project_id: 'prot-p', actor: 'engineering:prot-p:default', run, path: 'Data/raw/x.csv', intent: 'Write the calibration table the analysis stage needs, which has nowhere else to live.' }), 'a refusal survives the run that earned it').toThrow(/already judged in this run/)
    core.store.runs.put({ ...core.store.runs.require(again.id), state: 'completed' })

    // The jury approving completes a claim's own run, and that run IS the grant.
    expect(core.workspace.readOnlyRootsFor('prot-p', run.id), 'the carve-out is gone for the run that was let in').toEqual([])
    expect(guard({ name: 'write', arguments: { file_path: join(cwd, 'Data', 'raw', 'x.csv') } } as never)).toBeUndefined()
    const other = engine.createRun({ process_id: 'project-start', project_id: 'prot-p', initiator: 'human' })
    expect(core.workspace.readOnlyRootsFor('prot-p', other.id), 'another run was let into nothing').toEqual([join(cwd, 'Data/raw')])
  })

  it('lets a person ask the persona that claimed, and the jurors that judged it', async () => {
    const { services } = makeServices(cooperative, { json: () => ({}), text: () => 'I blocked it because the calibration table belongs in Work/, not in the raw measurements.' })
    const { core, engine } = services
    const cwd = core.workspace.cwdFor('chat-p', 'engineering:chat-p:default')
    core.workspace.setProtectedDirs('chat-p', [{ path: 'Data/raw', jury: ['budget'] }], 'human')
    const run = engine.createRun({ process_id: 'project-start', project_id: 'chat-p', initiator: 'human' })
    const claim = core.workspace.claimWrite({ project_id: 'chat-p', actor: 'engineering:chat-p:default', run, path: 'Data/raw/x.csv', intent: 'Write the calibration table the analysis stage needs, which has nowhere else to live.' })
    expect(core.workspace.claimVoices(core.store.runs.require(claim.id)), 'before a vote, only the persona that asked').toEqual(['engineering:chat-p:default'])
    await expect(core.workspace.chatClaim(claim.id, 'budget:chat-p:default', 'Why did you block it?')).rejects.toThrow(/did not make or judge/)
    const answered = await core.workspace.chatClaim(claim.id, 'engineering:chat-p:default', 'Why not Work/?')
    const chat = answered.run_context.claim_chat as { role: string; actor?: string }[]
    expect(chat.map(t => t.role)).toEqual(['human', 'persona'])
    expect(chat[1]!.actor).toBe('engineering:chat-p:default')
    expect(String(cwd)).toContain('chat-p')
  })

  it('refuses to protect what the project needs to work', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    for (const path of ['.git', 'Personas', '.', '/', 'Personas/engineering--default']) {
      expect(() => core.workspace.setProtectedDirs('brick-p', [{ path }], 'human'), path).toThrow()
    }
    expect(() => core.workspace.setProtectedDirs('brick-p', [{ path: 'Data/raw' }, { path: './Data/raw/' }], 'human'), 'two spellings of one folder').toThrow(/listed twice/)
  })
})

describe('a write outside the project folder', () => {
  it('is refused on the spot and asks nobody, until the persona asks for it', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('ask-p', 'engineering:ask-p:default')
    const guard = core.workspace.guardFor({ project_id: 'ask-p', actor: 'engineering:ask-p:default', cwd })
    const path = join(tmpdir(), 'companai-ask', 'probe.md')
    const refused = String(guard({ name: 'write', arguments: { file_path: path, content: 'x' } } as never))
    expect(refused, 'the persona is told in the tool result, in the same turn, so it can write elsewhere at once').toMatch(/Not asked for/)
    expect(refused).toMatch(/companai_request_write/)
    expect(core.workspace.pending('ask-p'), 'touching a path is not asking for it').toHaveLength(0)

    const asked = core.workspace.askForWrite({ project_id: 'ask-p', actor: 'engineering:ask-p:default', path, why: 'the shared folder is where the other project reads it from' })
    expect(asked.reason, "the persona's own words, so the person deciding knows what it is for").toContain('other project reads it')
    expect(core.workspace.pending('ask-p').map(r => r.id)).toEqual([asked.id])

    // Asking twice is the same ask, and the gate says what is already waiting rather than refusing afresh.
    expect(core.workspace.askForWrite({ project_id: 'ask-p', actor: 'engineering:ask-p:default', path, why: 'again' }).id).toBe(asked.id)
    expect(String(guard({ name: 'write', arguments: { file_path: path, content: 'x' } } as never))).toMatch(/Already asked for and waiting/)

    core.workspace.decideWrite(asked.id, 'approved', 'human', 'fine')
    expect(guard({ name: 'write', arguments: { file_path: path, content: 'x' } } as never), 'an approved path is simply written').toBeUndefined()
  })

  it('refuses to be asked for what needs no asking, or for nothing', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const root = core.workspace.cwdFor('in-p', 'engineering:in-p:default')
    expect(() => core.workspace.askForWrite({ project_id: 'in-p', actor: 'engineering:in-p:default', path: join(root, 'Work', 'notes.md'), why: 'because' }),
      'a path inside the folder is the persona\'s to write').toThrow(/nobody needs to approve it/)
    expect(() => core.workspace.askForWrite({ project_id: 'in-p', actor: 'engineering:in-p:default', path: join(tmpdir(), 'x.md'), why: '  ' })).toThrow(/why the work needs it/)
  })

  it('is asked for through the persona\'s own tool, and refuses what needs no asking', async () => {
    const { services, calls } = makeServices(async (call, tools) => {
      if (call.spec.label.includes('write_outside')) {
        await callTool(tools, 'companai_request_write', { path: join(tmpdir(), 'companai-tool', 'probe.md'), why: 'the other project reads the table from there' })
      }
      return { text: 'done' }
    }, { json: () => ({}) })
    const { core } = services
    core.workspace.cwdFor('tool-p', 'engineering:tool-p:default')
    const run = { id: 'run_tool', project_id: 'tool-p', run_context: {}, process_id: 'p', process_version: '1' } as never
    const tools = new Map(core.workspace.escalationTools(run, 'engineering:tool-p:default', 'stp_tool').map(t => [t.name, t]))
    expect([...tools.keys()], 'the persona can reach the ask at all — the whole point of refusing rather than filing').toContain('companai_request_write')

    const said = String(await callTool(tools, 'companai_request_write', { path: join(tmpdir(), 'companai-tool', 'probe.md'), why: 'the other project reads the table from there' }))
    expect(said).toMatch(/a person has been asked/)
    const asked = core.workspace.pending('tool-p')[0]!
    expect(asked.reason).toContain('other project reads')
    expect(asked.run_id).toBe('run_tool')
    expect(asked.step_run_id, 'the same keys a held write carried, so an explanation can still find the step').toBe('stp_tool')

    // A tool answers in prose, never by throwing: a persona reads the refusal and carries on.
    const inside = String(await callTool(tools, 'companai_request_write', { path: 'Work/notes.md', why: 'because' }))
    expect(inside).toMatch(/nobody needs to approve it/)
    expect(calls.length, 'no agent turn was needed for any of this').toBe(0)
  })

  it('says which paths are waiting and which were never asked for, in one call', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('mix-p', 'engineering:mix-p:default')
    const guard = core.workspace.guardFor({ project_id: 'mix-p', actor: 'engineering:mix-p:default', cwd })
    // Two targets in one call, which only bash has. Relative, because the guard resolves them against the cwd.
    core.workspace.askForWrite({ project_id: 'mix-p', actor: 'engineering:mix-p:default', path: '../asked.md', why: 'the shared table' })
    const said = String(guard({ name: 'bash', arguments: { command: 'echo x > ../asked.md && echo y > ../fresh.md' } } as never))
    const lines = said.split('\n')
    expect(lines.find(l => l.startsWith('Already asked for')), 'the waiting path is not one to ask about again').toContain('asked.md')
    expect(lines.find(l => l.startsWith('Not asked for')), 'and the fresh one still needs asking').toContain('fresh.md')
    expect(lines.find(l => l.startsWith('Already asked for'))).not.toContain('fresh.md')
  })

  it('takes the better of two tellings, rather than keeping the first', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    core.workspace.cwdFor('twice-p', 'engineering:twice-p:default')
    const path = join(tmpdir(), 'companai-twice', 'probe.md')
    const first = core.workspace.askForWrite({ project_id: 'twice-p', actor: 'engineering:twice-p:default', path, why: 'I need it' })
    const second = core.workspace.askForWrite({ project_id: 'twice-p', actor: 'engineering:twice-p:default', path, why: 'the benchmark reads its baseline from there, and it is not mine to move' })
    expect(second.id, 'one ask, not two').toBe(first.id)
    expect(second.reason, 'a person reads what the persona understands now').toContain('baseline')
    expect(core.workspace.pending('twice-p')).toHaveLength(1)
  })

  it('refuses to be asked for a path already approved', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    core.workspace.cwdFor('yes-p', 'engineering:yes-p:default')
    const path = join(tmpdir(), 'companai-yes', 'probe.md')
    const asked = core.workspace.askForWrite({ project_id: 'yes-p', actor: 'engineering:yes-p:default', path, why: 'the shared table' })
    core.workspace.decideWrite(asked.id, 'approved', 'human', 'fine')
    expect(() => core.workspace.askForWrite({ project_id: 'yes-p', actor: 'engineering:yes-p:default', path, why: 'again' })).toThrow(/already approved/)
  })

  it('sends a persona whose path was refused to the appeal, not back to the ask', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    core.workspace.cwdFor('again-p', 'engineering:again-p:default')
    const path = join(tmpdir(), 'companai-again', 'probe.md')
    const asked = core.workspace.askForWrite({ project_id: 'again-p', actor: 'engineering:again-p:default', path, why: 'the other project reads it' })
    core.workspace.decideWrite(asked.id, 'rejected', 'human', 'that folder is not ours')
    expect(() => core.workspace.askForWrite({ project_id: 'again-p', actor: 'engineering:again-p:default', path, why: 'but I need it' }),
      'otherwise the ask is a way around the refusal').toThrow(/companai_appeal_write/)
  })
})

describe('a refused write', () => {
  it('is refused again with the reason, and re-asking needs something to have changed', async () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('no-p', 'engineering:no-p:default')
    const guard = core.workspace.guardFor({ project_id: 'no-p', actor: 'engineering:no-p:default', cwd })
    const write = { name: 'write', arguments: { file_path: join(tmpdir(), 'companai-no', 'probe.md'), content: 'x' } } as never

    expect(String(guard(write)), 'touching a path is refused, and asks nobody').toMatch(/Not asked for/)
    expect(core.workspace.pending('no-p'), 'nothing reaches a person until the persona asks').toHaveLength(0)
    core.workspace.askForWrite({ project_id: 'no-p', actor: 'engineering:no-p:default', path: join(tmpdir(), 'companai-no', 'probe.md'), why: 'the other project reads it from there' })
    const held = core.workspace.pending('no-p')[0]!
    core.workspace.decideWrite(held.id, 'rejected', 'human', 'that folder is shared with another project; write it to Results/')

    // The decision is an answer, so the persona hears it rather than filing the same request again.
    const refused = String(guard(write))
    expect(refused).toContain('that folder is shared with another project')
    expect(refused).toMatch(/companai_appeal_write/)
    expect(core.workspace.pending('no-p'), 'and nothing goes back to the inbox').toHaveLength(0)

    const appeal = core.workspace.appealWrite({ project_id: 'no-p', actor: 'engineering:no-p:default', path: join(tmpdir(), 'companai-no', 'probe.md'), reasoning: 'Results/ is read-only for this run; I will write a copy, not the original.' })
    expect(appeal.supersedes).toBe(held.id)
    expect(appeal.reason).toContain('read-only')
    expect(core.workspace.pending('no-p').map(r => r.id), 'the appeal is what a person decides next').toEqual([appeal.id])

    // While the appeal waits, the guard says so rather than refusing a decision nobody has made yet.
    expect(String(guard(write))).toMatch(/Already asked for and waiting on a person/)
    expect(() => core.workspace.appealWrite({ project_id: 'no-p', actor: 'engineering:no-p:default', path: join(tmpdir(), 'companai-no', 'probe.md'), reasoning: 'please' }), 'one appeal per refusal').toThrow(/already asked again/)
  })

  it('refuses an appeal to a path nobody refused, and one with nothing to say', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('bare-p', 'engineering:bare-p:default')
    const path = join(tmpdir(), 'companai-bare', 'probe.md')
    expect(() => core.workspace.appealWrite({ project_id: 'bare-p', actor: 'engineering:bare-p:default', path, reasoning: 'I want it' })).toThrow(/no rejected write/)
    const guard = core.workspace.guardFor({ project_id: 'bare-p', actor: 'engineering:bare-p:default', cwd })
    guard({ name: 'write', arguments: { file_path: path, content: 'x' } } as never)
    core.workspace.askForWrite({ project_id: 'bare-p', actor: 'engineering:bare-p:default', path, why: 'a copy for the other project' })
    core.workspace.decideWrite(core.workspace.pending('bare-p')[0]!.id, 'rejected', 'human', '')
    expect(() => core.workspace.appealWrite({ project_id: 'bare-p', actor: 'engineering:bare-p:default', path, reasoning: '   ' }), 'an appeal that says nothing is not one').toThrow(/what has changed/)
  })

  it('is the end of it once an appeal is refused too', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('end-p', 'engineering:end-p:default')
    const path = join(tmpdir(), 'companai-end', 'probe.md')
    const guard = core.workspace.guardFor({ project_id: 'end-p', actor: 'engineering:end-p:default', cwd })
    core.workspace.askForWrite({ project_id: 'end-p', actor: 'engineering:end-p:default', path, why: 'a copy for the other project' })
    core.workspace.decideWrite(core.workspace.pending('end-p')[0]!.id, 'rejected', 'human', 'no')
    const appeal = core.workspace.appealWrite({ project_id: 'end-p', actor: 'engineering:end-p:default', path, reasoning: 'the file moved' })
    core.workspace.decideWrite(appeal.id, 'rejected', 'human', 'still no, and this is final')
    expect(() => core.workspace.appealWrite({ project_id: 'end-p', actor: 'engineering:end-p:default', path, reasoning: 'but now it really moved' }),
      'otherwise a persona outwaits any refusal, one "what changed" at a time').toThrow(/do not ask a third time/)
    expect(String(guard({ name: 'write', arguments: { file_path: path, content: 'x' } } as never))).toContain('still no, and this is final')
  })

  it('records a reason nobody typed, so the persona is never told an empty string', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const cwd = core.workspace.cwdFor('plain-p', 'engineering:plain-p:default')
    const guard = core.workspace.guardFor({ project_id: 'plain-p', actor: 'engineering:plain-p:default', cwd })
    core.workspace.askForWrite({ project_id: 'plain-p', actor: 'engineering:plain-p:default', path: join(tmpdir(), 'companai-plain', 'probe.md'), why: 'a copy for the other project' })
    const decided = core.workspace.decideWrite(core.workspace.pending('plain-p')[0]!.id, 'rejected', 'human', '   ')
    expect(decided.decision_reason).toBe('rejected by the human')
  })

  it('is one persona\'s answer, not the company\'s', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const path = join(tmpdir(), 'companai-two', 'probe.md')
    const write = { name: 'write', arguments: { file_path: path, content: 'x' } } as never
    const mine = core.workspace.guardFor({ project_id: 'two-p', actor: 'engineering:two-p:default', cwd: core.workspace.cwdFor('two-p', 'engineering:two-p:default') })
    mine(write)
    core.workspace.askForWrite({ project_id: 'two-p', actor: 'engineering:two-p:default', path, why: 'a copy for the other project' })
    core.workspace.decideWrite(core.workspace.pending('two-p')[0]!.id, 'rejected', 'human', 'not from engineering')
    const theirs = core.workspace.guardFor({ project_id: 'two-p', actor: 'scientific:two-p:default', cwd: core.workspace.cwdFor('two-p', 'scientific:two-p:default') })
    expect(String(theirs(write)), 'a refusal answers the persona it was given to, and asks nothing of the others').toMatch(/Not asked for/)
  })

  it('takes the path as the persona asked for it, relative to the project folder', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const root = core.workspace.cwdFor('rel-p', 'engineering:rel-p:default')
    const guard = core.workspace.guardFor({ project_id: 'rel-p', actor: 'engineering:rel-p:default', cwd: root })
    core.workspace.askForWrite({ project_id: 'rel-p', actor: 'engineering:rel-p:default', path: '../outside-the-folder.md', why: 'the other project reads it from there' })
    core.workspace.decideWrite(core.workspace.pending('rel-p')[0]!.id, 'rejected', 'human', 'that is another project')
    const appeal = core.workspace.appealWrite({ project_id: 'rel-p', actor: 'engineering:rel-p:default', path: '../outside-the-folder.md', reasoning: 'it is mine now' })
    expect(appeal.path).toBe(join(root, '..', 'outside-the-folder.md'))
  })
})

describe('the why on a write waiting for a person', () => {
  it('asks the persona that made the write, keeps what it wrote, and asks only once', async () => {
    let asked = 0
    const { services } = makeServices(cooperative, {
      json: (_system, user) => { asked++; return { what: `Writes ${user.includes('probe.md') ? 'probe.md' : 'something'} outside the folder. It carries the extracted table.`, why: 'The step needs it there. Second sentence. Third sentence the persona chose to write.' } },
      text: () => 'Because the shared folder is where the other project reads it from.',
    })
    const { core } = services
    const cwd = core.workspace.cwdFor('why-p', 'engineering:why-p:default')
    const guard = core.workspace.guardFor({ project_id: 'why-p', actor: 'engineering:why-p:default', cwd })
    guard({ name: 'write', arguments: { file_path: join(tmpdir(), 'companai-why', 'probe.md'), content: 'x' } } as never)
    const held = core.workspace.askForWrite({ project_id: 'why-p', actor: 'engineering:why-p:default', path: join(tmpdir(), 'companai-why', 'probe.md'), why: 'the shared folder' })
    expect(held.arguments, 'the call it was refused for is carried into the ask').toContain('probe.md')
    const explained = await core.workspace.explainWrite(held.id)
    expect(explained.explanation!.what).toContain('probe.md')
    expect(explained.explanation!.why, 'two sentences is what the task asks for, not a cap the answer is cut to').toBe('The step needs it there. Second sentence. Third sentence the persona chose to write.')
    await core.workspace.explainWrite(held.id)
    expect(asked, 'the same context and the same prompt buy the same two sentences twice').toBe(1)
    const chatted = await core.workspace.chatWrite(held.id, 'Why not inside the project?')
    expect(chatted.chat.map(t => t.role)).toEqual(['human', 'persona'])
    expect(chatted.chat[1]!.text).toContain('shared folder')
  })

  it('records the asking, and the raw error when the answer never came', async () => {
    const { services } = makeServices(cooperative, {
      json: () => { throw new Error('llm ait-internal/qwen3.8-27b returned only reasoning, no answer, within its 300 token budget') },
    })
    const { core } = services
    const cwd = core.workspace.cwdFor('fail-p', 'engineering:fail-p:default')
    const guard = core.workspace.guardFor({ project_id: 'fail-p', actor: 'engineering:fail-p:default', cwd })
    guard({ name: 'write', arguments: { file_path: join(tmpdir(), 'companai-fail', 'probe.md'), content: 'x' } } as never)
    const held = core.workspace.askForWrite({ project_id: 'fail-p', actor: 'engineering:fail-p:default', path: join(tmpdir(), 'companai-fail', 'probe.md'), why: 'the shared folder' })

    const asked = core.workspace.requestExplanation(held.id, 'human')
    expect(asked.explanation_asks, 'the asking is on the request before the model is called').toHaveLength(1)
    expect(core.workspace.explaining(asked), 'and the page can say it is still running').toBe(true)

    // Pressing again while one is in flight asks nothing twice.
    core.workspace.requestExplanation(held.id, 'human')
    expect(core.store.writeRequests.require(held.id).explanation_asks).toHaveLength(1)

    await until(() => Boolean(core.store.writeRequests.require(held.id).explanation_asks.at(-1)!.error), 'the failed attempt is recorded on the request')
    const failed = core.store.writeRequests.require(held.id)
    expect(failed.explanation, 'a failed asking leaves no explanation behind').toBeUndefined()
    expect(failed.explanation_asks.at(-1)!.error, 'the raw provider message, not a tidied one').toContain('only reasoning')
    expect(core.workspace.explaining(failed), 'and the page offers to ask again').toBe(false)

    const again = core.workspace.requestExplanation(held.id, 'human')
    expect(again.explanation_asks).toHaveLength(2)
  })
})

describe('the answer ceiling', () => {
  it('staffs no higher than the model can write, and lets a persona raise it up to that', () => {
    const { services } = makeServices(cooperative, { json: () => ({}) })
    const { core } = services
    const route = { provider: 'test', model: 'fake-model' }
    // No Endpoint profile in a bare test context: the configured cap stands and a raise is bounded by the multiple.
    const staffed = core.maxTokensFor(route)
    expect(staffed).toBe(core.config.agents.maxTokens)
    expect(core.ceilingLimitFor(route, staffed)).toBe(staffed * core.config.agents.answerCeilingRaiseMax)
    // A stage staffed below the default may still only quadruple it.
    expect(core.ceilingLimitFor(route, 2_000)).toBe(8_000)
  })
})

describe('documents: companai_read_pdf', () => {
  it('reads the text layer per page, reports pages without text, and degrades to text when no image store is mounted', async () => {
    const { services } = makeServices(cooperative, { json: () => ({ speakers: [] }) })
    const dir = mkdtempSync(join(tmpdir(), 'companai-pdf-test-'))
    const pdf = join(dir, 'paper.pdf')
    // two pages: one with text, one blank (as a scanned page would be)
    execFileSync('gs', ['-q', '-sDEVICE=pdfwrite', `-o${pdf}`, '-c', '/Helvetica findfont 24 scalefont setfont 72 700 moveto (Hello PDF 42 optical flow) show showpage showpage'])
    const tool = services.core.documents.tools()[0]!
    const tools = new Map([[tool.name, tool]])
    const v = await callTool(tools, 'companai_read_pdf', { path: pdf }) as { pages_total: number; text: string; text_pages: number[]; notes: string[]; images: unknown[] }
    expect(v.pages_total).toBe(2)
    expect(v.text).toContain('Hello PDF 42 optical flow')
    expect(v.text_pages).toEqual([1])
    expect(v.notes.some(n => /no text layer on page 2/.test(n))).toBe(true)
    // auto mode wanted to render page 2; the test host has no attachment store, so it says so instead of failing
    expect(v.images).toHaveLength(0)
    expect(v.notes.some(n => /no image attachment store/.test(n))).toBe(true)
    const t = await callTool(tools, 'companai_read_pdf', { path: pdf, pages: '2', mode: 'text' }) as { text: string; text_pages: number[] }
    expect(t.text_pages).toEqual([])
    const rendered = (tool as unknown as { output: { render: (a: unknown, v: unknown) => { type: string; text?: string }[] } }).output.render({}, v)
    expect(rendered[0]!.type).toBe('text')
    expect(rendered[0]!.text).toContain('<pdf pages="2"')
    await expect(callTool(tools, 'companai_read_pdf', { path: join(dir, 'missing.pdf') })).rejects.toThrow(/file not found/)
    // every role may look at images; the harness gates the tool on the route's image modality
    for (const r of services.core.specialists.listRoles()) expect(r.tools).toContain('read_image')
    // vector and exotic images are rasterised to PNG for the model: SVG, EPS, a PDF page
    writeFileSync(join(dir, 'v.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="white"/><text x="20" y="60" font-size="28">VEC 7</text></svg>')
    execFileSync('gs', ['-q', '-sDEVICE=eps2write', `-o${join(dir, 'v.eps')}`, '-c', '/Helvetica findfont 24 scalefont setfont 20 40 moveto (EPS 9) show showpage'])
    const isPng = (b: Buffer) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    expect(isPng(services.core.documents.rasterise(join(dir, 'v.svg')))).toBe(true)
    expect(isPng(services.core.documents.rasterise(join(dir, 'v.eps')))).toBe(true)
    expect(isPng(services.core.documents.rasterise(pdf, { page: 1, width: 400 }))).toBe(true)
    // the tool set: read_pdf and render_image everywhere; download only with a project root
    expect(services.core.documents.tools().map(t => t.name)).toEqual(['companai_read_pdf', 'companai_render_image'])
    expect(services.core.documents.tools({ projectRoot: dir }).map(t => t.name)).toContain('companai_download')
  })
})

describe('web search provider (OpenRouter Sonar)', () => {
  it('reads sources from OpenAI-style annotations, Perplexity search_results and citations, de-duplicated; reports unavailable without a key', async () => {
    const { mapSonarResponse, SonarSearchProvider } = await import('../src/websearch.ts')
    const r = mapSonarResponse({
      choices: [{ message: { content: 'Deadline 28 October 2026.[1]', annotations: [{ type: 'url_citation', url_citation: { url: 'https://eic.ec.europa.eu/pathfinder', title: 'EIC Pathfinder' } }, { type: 'url_citation', url_citation: { url: 'https://eic.ec.europa.eu/pathfinder' } }, { type: 'other' }] } }],
      search_results: [{ url: 'https://ffg.at/kpass', title: 'K-PASS', date: '2026-08-01' }],
      citations: ['https://eic.ec.europa.eu/pathfinder', 'https://example.org/x', 'not a url'],
    })
    expect(r.content).toBe('Deadline 28 October 2026.[1]')
    expect(r.sources.map(s => s.url)).toEqual(['https://eic.ec.europa.eu/pathfinder', 'https://ffg.at/kpass', 'https://example.org/x'])
    expect(r.sources[0]!.title).toBe('EIC Pathfinder')
    expect(r.sources[1]!.publishedAt).toBe('2026-08-01')
    const ctx = new Context() as never
    expect(new SonarSearchProvider(ctx, { id: 'openrouter-sonar', apiKey: '', baseURL: 'https://openrouter.ai/api/v1', model: 'perplexity/sonar', maxTokens: 1024, retries: 2, retryBackoffMs: 1500 }).available()).toBe(false)
    expect(new SonarSearchProvider(ctx, { id: 'openrouter-sonar', apiKey: 'k', baseURL: 'https://openrouter.ai/api/v1', model: 'perplexity/sonar', maxTokens: 1024, retries: 2, retryBackoffMs: 1500 }).available()).toBe(true)
  })
})

describe('default topology', () => {
  it('a staffed project without project-start gets a default topology that grows with the team, does not release waiting runs, and is replaced by the approved one', async () => {
    const { services } = makeServices(cooperative, { json: () => ({ speakers: [] }) })
    const { engine, core } = services
    const collab = core.collaboration
    expect(collab.ensureTopology('fresh-p')).toBeUndefined()
    core.specialists.resolveActor('management', 'fresh-p')
    core.specialists.resolveActor('scientific', 'fresh-p')
    const d1 = collab.ensureTopology('fresh-p')!
    expect(d1.source).toBe('default')
    expect(d1.channels.map(c => c.kind).sort()).toEqual(['broadcast', 'report'])
    expect(collab.approved('fresh-p')).toBeUndefined()
    // messages travel along it
    const msg = collab.send({ project_id: 'fresh-p', from: 'scientific:fresh-p:default', to: 'management:fresh-p:default', kind: 'finding', text: 'p95 is fine' })
    expect(msg.channel_id).toBe('report-scientific-fresh-p-default')
    // a new persona gets its lines on the next call; unchanged teams keep their version
    expect(collab.ensureTopology('fresh-p')!.id).toBe(d1.id)
    core.specialists.resolveActor('engineering', 'fresh-p')
    const d2 = collab.ensureTopology('fresh-p')!
    expect(d2.version).toBe(2)
    expect(d2.channels.some(c => c.id === 'working-group')).toBe(true)
    expect(core.store.audit.list({ type: 'topology/default' }).length).toBe(2)
    expect(core.store.audit.list({ type: 'topology/initialized' }).length).toBe(0)
    // a project process still waits for project-start: the default does not count as decided
    const created = engine.createRun({ process_id: 'research-to-product', project_id: 'fresh-p', run_context: { topic: 'x' } })
    expect(created.state).toBe('waiting_project_start')
    // the human deciding a topology counts, releases the run, and reads as the initialisation
    const h = collab.set('fresh-p', d2.channels, 'human', 'as suggested')
    expect(h.source).toBe('human')
    expect(collab.approved('fresh-p')?.id).toBe(h.id)
    expect(core.store.audit.list({ type: 'topology/initialized' }).length).toBe(1)
    expect(engine.run(created.id).state).toBe('running')
  })
})

describe('transient provider errors', () => {
  it('a step that fails on a provider 500 before any progress is retried with a fresh agent and then succeeds', async () => {
    const { transientError } = await import('../src/engine.ts')
    expect(transientError('SERVER: Engine protocol predict stream returned an error: {"code":500,"message":"The model produced output that does not match the expected peg-native format","type":"server_error"}')).toBe(true)
    expect(transientError('PI_AI_ERROR: Model is unloaded.')).toBe(true) // LM Studio swapped the model out between two personas' turns
    expect(transientError('PI_AI_ERROR: EngineCore encountered an issue. See stack trace (above) for the root cause.')).toBe(true) // vLLM's engine died
    expect(transientError('SERVER: 400 status code (no body)')).toBe(true)
    expect(transientError('aborted ({"kind":"hook","reason":"companai timeout after 600000ms"})')).toBe(false)
    expect(transientError('step produced no artefact (findings must be published with companai_publish_artefact)')).toBe(false)
    let failures = 0
    const script: Script = async (call, tools) => {
      if (call.spec.label.includes('/survey/') && failures < 1) { failures++; return { error: 'SERVER: Engine protocol predict stream returned an error: {"code":500,"message":"peg-native format","type":"server_error"}', text: '' } }
      if (call.spec.label.includes('/survey/') || call.spec.label.includes('/annotate/') || call.spec.label.includes('/index/')) { const a = await callTool(tools, 'companai_publish_artefact', { kind: 'markdown', title: 'x', content: '# x' }) as { artefact_id: string }; return { structured: { summary: 'ok', artefact_ids: [a.artefact_id], open_questions: [] } } }
      return cooperative(call, tools)
    }
    const { services } = makeServices(script, { json: () => ({ speakers: [] }) }, { autonomy: true })
    const { core, engine } = services
    core.specialists.createProject({ id: 'lib4', display_name: 'Library 4', kind: 'leit', charter: { roots: [] } })
    const run = await projectReady(services, engine.createRun({ process_id: 'knowledge-index', project_id: 'lib4', run_context: { topic: 'retry' } }).id)
    await until(() => ['completed', 'waiting_gate', 'failed'].includes(engine.run(run.id).state) && engine.run(run.id).completed_stages.includes('survey'), 'survey passed', 30000)
    expect(engine.run(run.id).state).not.toBe('failed')
    const retried = core.store.audit.list({ type: 'process/step-retried', ref_id: run.id })
    expect(retried.length).toBe(1)
    expect((retried[0]!.payload as { error: string }).error).toMatch(/500/)
    expect(core.store.stepRuns.list({ run_id: run.id }).filter(s => s.step_id === 'scan').map(s => s.state).sort()).toEqual(['done', 'failed'])
  })
})

describe('tier sync', () => {
  it('personas follow their tier when the tier table moves to another model; personas without a tier are untouched', () => {
    const { services } = makeServices(cooperative)
    const { core } = services
    const inst = core.specialists.resolveActor('management', 'sync-p').instance!
    const small = core.specialists.tiers[0]!
    expect(inst.tier).toBe(small.name)
    expect(inst.model).toBe(small.model)
    const manual = core.specialists.createInstance({ role: 'scientific', project_id: 'sync-p', character_id: 'pinned', model: 'my-own-model', provider: 'lmstudio' })
    core.specialists.tiers = core.specialists.tiers.map(t => t.name === small.name ? { ...t, model: 'new-small-model' } : t)
    const changed = core.specialists.syncTiers()
    expect(changed.map(c => c.id)).toEqual([inst.id])
    expect(core.specialists.getInstance(inst.id)?.model).toBe('new-small-model')
    expect(core.specialists.getInstance(manual.id)?.model).toBe('my-own-model')
    expect(core.store.audit.list({ type: 'persona/tier-synced' }).length).toBe(1)
    expect(core.specialists.syncTiers()).toEqual([])
  })
})
