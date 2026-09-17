import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  guidelineBody, renderGuideline,
  parseProcessYaml, parseProcess, ProcessValidationError, renderManagementCard, renderProcessOverview, nextStageId,
  evaluatePolicy, synthesizeVotes, violatesAuthorReviewer, isAuthorizedDecider, deltaDiff, renderAbstract,
  computeAuditHash, verifyAuditChain, type AuditEvent,
  lexicalEmbedding, cosine, detectTemplate, extractMarkedDeltas, buildPersonaPrompt, costUsd, DEFAULT_PRICING, canonicalJson, stageFingerprint,
} from '../src/index.ts'

const root = resolve(import.meta.dirname, '../../..')

describe('process DSL', () => {
  it('parses the canonical research-to-product process', () => {
    const proc = parseProcessYaml(readFileSync(resolve(root, 'processes/examples/research-to-product.yaml'), 'utf8'))
    expect(proc.id).toBe('research-to-product')
    expect(proc.stages.map(s => s.id)).toEqual(['ideation', 'validation', 'prototyping', 'exploitation', 'publication'])
    for (const s of proc.stages) {
      expect(s.metadata.description.length).toBeGreaterThan(5)
      expect(s.metadata.key_questions.length).toBeGreaterThan(0)
      expect(renderManagementCard(s)).toContain(s.display_name)
    }
    expect(renderProcessOverview(proc)).toContain('## Stages')
    expect(nextStageId(proc, 'publication')).toBeUndefined()
    expect(nextStageId(proc, 'ideation')).toBe('validation')
  })
  it('gives a step no wall clock unless its process asks for one', () => {
    // A clock is opt-in and rare. The long housekeeping processes keep one because their steps grind through a
    // corpus and a runaway is worth cutting; `reflection` used to and no longer does — its 300s cut off a look-back
    // that had made 39 tool calls and was still working, and a cut-off step publishes nothing.
    const withClock = parseProcessYaml(readFileSync(resolve(root, 'processes/leit/knowledge-index.yaml'), 'utf8')).stages.flatMap(st => st.steps).filter(st => st.timeout_seconds > 0)
    expect(withClock.length).toBeGreaterThan(0)
    for (const file of ['processes/company/project-start.yaml', 'processes/company/reflection.yaml']) {
      const plain = parseProcessYaml(readFileSync(resolve(root, file), 'utf8'))
      for (const st of plain.stages.flatMap(x => x.steps)) expect(st.timeout_seconds, `${file} step ${st.id}`).toBe(0)
    }
  })

  it('parses the linked follow-up process with gate requirements', () => {
    const proc = parseProcessYaml(readFileSync(resolve(root, 'processes/examples/qwen-eval-followup.yaml'), 'utf8'))
    const req = proc.stages[0]!.gate.requires
    expect(req.map(r => r.id)).toEqual(['prior-evidence-spec', 'prior-knowledge-search'])
    expect(req[0]!.blocking).toBe(true)
    expect(req[1]!.blocking).toBe(false)
  })
  it('fails loud on missing metadata / duplicate ids', () => {
    expect(() => parseProcess({ id: 'x', display_name: 'X', stages: [{ id: 's', display_name: 'S', owner: 'scientific', metadata: {} }] })).toThrow(ProcessValidationError)
    expect(() => parseProcess({ id: 'x', display_name: 'X', stages: [
      { id: 's', display_name: 'S', owner: 'scientific', metadata: { description: 'd' } },
      { id: 's', display_name: 'S2', owner: 'scientific', metadata: { description: 'd' } },
    ] })).toThrow(/duplicate stage ids/)
    expect(() => parseProcess({ id: 'Bad Id', display_name: 'X', stages: [{ id: 's', display_name: 'S', owner: 'scientific', metadata: { description: 'd' } }] })).toThrow(/slug/)
  })
})

describe('decision policy + jury', () => {
  it('auto-approves only low-risk confident non-management gates', () => {
    expect(evaluatePolicy({ risk: 'low', confidence: 0.95, gate_type: 'peer_review' }).action).toBe('auto_approve')
    expect(evaluatePolicy({ risk: 'low', confidence: 0.95, gate_type: 'management' }).action).toBe('needs_review')
    expect(evaluatePolicy({ risk: 'medium', confidence: 0.95, gate_type: 'peer_review' }).action).toBe('needs_review')
  })
  it('synthesizes votes with budget veto', () => {
    const s = synthesizeVotes([
      { vote: 'approve', rationale: 'ok', role: 'scientific', missing: [] },
      { vote: 'approve', rationale: 'ok', role: 'engineering', missing: [] },
      { vote: 'reject', rationale: 'too expensive', role: 'budget', missing: [] },
    ])
    expect(s.recommendation).toBe('block')
    expect(s.budget_veto).toBe(true)
    expect(synthesizeVotes([{ vote: 'reject', rationale: '', role: 'a', missing: [] }, { vote: 'reject', rationale: '', role: 'b', missing: [] }, { vote: 'approve', rationale: '', role: 'c', missing: [] }]).recommendation).toBe('reject')
    expect(synthesizeVotes([{ vote: 'approve', rationale: '', role: 'a', missing: [] }, { vote: 'abstain', rationale: '', role: 'b', missing: [] }]).recommendation).toBe('approve')
  })
  it('enforces author ≠ reviewer and decider authorization', () => {
    expect(violatesAuthorReviewer('scientific', 'scientific')).toBe(true)
    expect(violatesAuthorReviewer('scientific', 'scientific:p:dr-aris')).toBe(true)
    expect(violatesAuthorReviewer('scientific:p:dr-aris', 'scientific:p:dr-chen')).toBe(false)
    expect(violatesAuthorReviewer('scientific', 'chairman')).toBe(false)
    expect(isAuthorizedDecider('budget', { type: 'budget_check', reviewers: ['budget'] })).toBe(true)
    expect(isAuthorizedDecider('engineering', { type: 'budget_check', reviewers: ['budget'] })).toBe(false)
    expect(isAuthorizedDecider('human:alice', { type: 'chairman', reviewers: [] })).toBe(true)
    // The console human is not one of the company's roles: the chairman persona may propose a gate and the human
    // still decides it, which is the whole point of there being a human.
    expect(violatesAuthorReviewer('chairman:company:default', 'human')).toBe(false)
    expect(violatesAuthorReviewer('chairman:company:default', 'human:you')).toBe(false)
    expect(violatesAuthorReviewer('chairman:company:default', 'chairman')).toBe(true)
  })
  it('computes deltas and abstracts', () => {
    const d = deltaDiff({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 })
    expect(d.map(x => x.op).sort()).toEqual(['add', 'replace'])
    const proc = parseProcessYaml(readFileSync(resolve(root, 'processes/examples/research-to-product.yaml'), 'utf8'))
    expect(renderAbstract(proc, proc.stages[0]!, 'go', ['Canvas'], false)).toContain('Ideation')
  })
})

describe('audit chain', () => {
  it('verifies and detects tamper', () => {
    const events: AuditEvent[] = []
    let prev = ''
    for (let i = 0; i < 3; i++) {
      const base = { seq: i + 1, ts: 1000 + i, type: 't', actor: 'a', payload: { i }, prev_hash: prev }
      const hash = computeAuditHash(base)
      events.push({ ...base, hash })
      prev = hash
    }
    expect(verifyAuditChain(events).ok).toBe(true)
    events[1]!.payload = { i: 99 }
    expect(verifyAuditChain(events).ok).toBe(false)
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}')
  })
})

describe('misc', () => {
  it('lexical embeddings rank related text higher', () => {
    const q = lexicalEmbedding('qwen benchmark results on MMLU')
    const a = lexicalEmbedding('The Qwen benchmark on MMLU shows a 12% lift')
    const b = lexicalEmbedding('Quarterly pricing strategy for enterprise customers')
    expect(cosine(q, a)).toBeGreaterThan(cosine(q, b))
  })
  it('meeting helpers', () => {
    expect(detectTemplate('Review validation evidence spec — should we tighten metrics?')).toBe('research')
    expect(detectTemplate('anything template: market')).toBe('market')
    expect(extractMarkedDeltas('GUIDELINE: Every evidence spec must include a negative case.\nACTION: update checklist now').map(d => d.kind)).toEqual(['guideline', 'action'])
  })
  it('persona prompt + cost', () => {
    const p = buildPersonaPrompt({ role: { role: 'scientific', display_name: 'Sci', persona_md: 'Cite or it did not happen.', tools: [] }, guidelines: [{ name: 'mission.md', text: 'Be good.' }], instance: { display_name: 'Dr Aris', character_id: 'dr-aris', seniority: 3, project_id: 'p' } })
    expect(p).toContain('Dr Aris')
    expect(p).toContain('mission.md')
    expect(costUsd(DEFAULT_PRICING, 'x', 'y', { input_tokens: 1000, output_tokens: 1000 })).toBeCloseTo(0.0035)
  })
})

describe('a guideline in a prompt', () => {
  const g = {
    id: 'gl_1', guideline_id: 'artefact-standards', version: '1.0.0', title: 'Artefact standards',
    body_md: '# Artefact standards\n\n- An artefact is an outcome, human-readable and self-contained.\n',
    applies_to: { roles: [], processes: [], stages: [] }, status: 'active', current: true, on_demand: false,
    content_hash: 'h', created_by: 'human', created_at: 1,
  } as never

  it('drops the title the file repeats: the prompt already names it', () => {
    expect(guidelineBody(g)).toBe('- An artefact is an outcome, human-readable and self-contained.')
  })

  it('keeps one heading when the whole guideline is rendered for a reader', () => {
    const text = renderGuideline(g)
    expect(text.split('\n')[0]).toBe('### Artefact standards (`artefact-standards` v1.0.0)')
    expect(text.match(/Artefact standards/g), 'named once, not three times').toHaveLength(1)
  })
})

describe('a gate that waits for a person', () => {
  const base = (requires: unknown[], steps: unknown[] = [{ id: 'work', name: 'Work', agent_role: 'scientific' }]) => ({
    id: 'old', display_name: 'Old',
    stages: [{ id: 's1', display_name: 'S1', owner: 'scientific', metadata: { description: 'd' }, gate: { type: 'management', requires }, steps }],
  })

  it('drops a requirement that was only a person\'s word, and says so', () => {
    const warnings: string[] = []
    const proc = parseProcess(base([
      { id: 'strategy-fit', kind: 'manual', description: 'Management confirms the fit' },
      { id: 'box', kind: 'checklist', description: 'Ticked' },
      { id: 'memo', kind: 'artefact', description: 'A memo exists' },
    ]), { onWarning: w => warnings.push(w) })
    expect(proc.stages[0]!.gate.requires.map(r => r.id)).toEqual(['memo'])
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toMatch(/strategy-fit.*person's word/)
  })

  it('keeps a web search as the evidence it always was', () => {
    const proc = parseProcess(base([{ id: 'searched', kind: 'web_search', description: 'The literature was searched' }]))
    expect(proc.stages[0]!.gate.requires[0]).toMatchObject({ id: 'searched', kind: 'artefact' })
  })

  it('refuses to load a requirement for an artefact type nothing produces', () => {
    expect(() => parseProcess(base([{ id: 'x', kind: 'artefact', artefact_type: 'legal-clearance', description: 'Cleared' }])))
      .toThrow(ProcessValidationError)
  })

  it('accepts that type when a step publishes it, or when a person supplies it', () => {
    const produced = parseProcess(base(
      [{ id: 'x', kind: 'artefact', artefact_type: 'novelty-assessment', description: 'Assessed' }],
      [{ id: 'work', name: 'Work', agent_role: 'scientific', expected_artefact_types: ['novelty-assessment'] }],
    ))
    expect(produced.stages[0]!.gate.requires[0]!.artefact_type).toBe('novelty-assessment')
    const supplied = parseProcess(base([{ id: 'x', kind: 'artefact', artefact_type: 'legal-clearance', human_supplied: true, description: 'Cleared' }]))
    expect(supplied.stages[0]!.gate.requires[0]!.human_supplied).toBe(true)
  })

  it('refuses a document requirement that no document could ever satisfy', () => {
    expect(() => parseProcess(base([{ id: 'x', kind: 'knowledge', human_supplied: true, query: 'clearance', description: 'Cleared' }])))
      .toThrow(/only an artefact requirement can be satisfied by a document/)
  })

  it('tells the reader of the card that the company may not decide an unrecoverable gate', () => {
    const proc = parseProcess({ ...base([]), stages: [{ ...base([]).stages[0], gate: { type: 'chairman', decided_by: 'human', requires: [] } }] })
    expect(renderManagementCard(proc.stages[0]!)).toMatch(/cannot be undone, so only a person may take it/)
  })
})

describe('what a stage is offering a gate', () => {
  const art = (title: string, hash: string, over: Record<string, unknown> = {}) => ({ title, content_hash: hash, step_id: 'work', tags: [] as string[], ...over })

  it('is the same offer however the deliverables are ordered', () => {
    expect(stageFingerprint([art('A', 'h1'), art('B', 'h2')])).toBe(stageFingerprint([art('B', 'h2'), art('A', 'h1')]))
  })

  it('changes when any deliverable changes', () => {
    expect(stageFingerprint([art('A', 'h1')])).not.toBe(stageFingerprint([art('A', 'h2')]))
    expect(stageFingerprint([art('A', 'h1')])).not.toBe(stageFingerprint([art('A', 'h1'), art('B', 'h2')]))
  })

  it('ignores the salvage note, which names the attempt that wrote it', () => {
    const withSalvage = [art('A', 'h1'), art('Salvage — Design (attempt 2)', 'h9', { step_id: 'salvage', tags: ['salvage'] })]
    expect(stageFingerprint(withSalvage)).toBe(stageFingerprint([art('A', 'h1')]))
  })

  it('is empty when the stage has nothing to offer, which is never equal to an offer', () => {
    expect(stageFingerprint([])).toBe('')
  })
})
