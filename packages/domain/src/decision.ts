/** Decision chain domain — proposals, policy routing, jury synthesis, decision records, abstracts. */
import { z } from 'zod'
import { canonicalJson, sha256 } from './ids.ts'
import type { Process, Stage, GateType } from './process.ts'
import { nextStageId } from './process.ts'

export const RiskLevel = z.enum(['low', 'medium', 'high', 'critical'])
export type RiskLevel = z.infer<typeof RiskLevel>

export const ProposalStatus = z.enum(['pending', 'approved', 'blocked', 'rejected', 'amended', 'escalated', 'auto_approved', 'auto_rejected', 'withdrawn'])
export type ProposalStatus = z.infer<typeof ProposalStatus>

/** `blocked`: feedback must be worked in and the stage reruns; `rejected`: the process cannot continue and aborts. */
export const DecisionOutcome = z.enum(['approved', 'blocked', 'rejected', 'amended', 'escalated', 'auto_approved', 'auto_rejected', 'aborted'])
export type DecisionOutcome = z.infer<typeof DecisionOutcome>

export const JuryVote = z.object({
  vote: z.enum(['approve', 'block', 'reject', 'needs_discussion', 'abstain']),
  rationale: z.string(),
  /** One clause (≤ 15 words) naming the decisive finding; the headline of the gate page. */
  finding: z.string().optional(),
  /** What the finding rests on: artefact titles or hashes, paths, numbers. */
  evidence: z.array(z.string()).default([]),
  /** What would flip the vote; prefilled as the block reason. */
  fix: z.string().optional(),
  /**
   * The deliverables this juror is done with, by `deliverableKey` — accepted even when the vote is `block`.
   *
   * A gate used to be one verdict over everything a stage produced, so a block sent every deliverable back,
   * including the ones the same juror had just called correct. A stage was reworked 23 times that way, its
   * design document rewritten again and again after two jurors had approved it. What a juror accepts here is
   * frozen: the next rework is told not to touch it, and the publish tool refuses if it tries.
   */
  accept: z.array(z.string()).default([]),
  role: z.string(),
  instance_id: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  missing: z.array(z.string()).default([]),
  agent_session_id: z.string().optional(),
  cost_usd: z.number().optional(),
})
export type JuryVote = z.infer<typeof JuryVote>

/** JSON schema handed to jury agents as their structured-output contract. */
export const JURY_VOTE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['vote', 'rationale', 'finding'],
  properties: {
    vote: { type: 'string', enum: ['approve', 'block', 'reject', 'needs_discussion', 'abstain'], description: 'approve = pass. block = not yet: name what must be fixed; the stage is reworked with your feedback and comes back. reject = the process cannot continue at all (fundamental flaw); it is aborted. needs_discussion = you cannot judge without more evidence.' },
    finding: { type: 'string', description: 'The decisive finding in one clause of at most 15 words, e.g. "Standing questions cites no search and states 4 publications where 399 exist". No preamble.' },
    rationale: { type: 'string', description: 'One paragraph, evidence-backed. Name the artefact (by title or hash) you base it on.' },
    evidence: { type: 'array', items: { type: 'string' }, description: 'One atomic fact per item, at most 15 words, starting with the artefact id or path it comes from, e.g. "art_5e74… Standing questions: cites no companai_catalogue_search". No prose, no lists inside an item.' },
    fix: { type: 'string', description: 'For block/needs_discussion: the steps that would flip your vote as numbered sentences ("1. … 2. …"), each one instruction to the author, at most 20 words.' },
    confidence: { type: 'number', description: '0..1 confidence in your verdict.' },
    missing: { type: 'array', items: { type: 'string' }, description: 'Concrete artefacts/evidence that would change your vote.' },
    accept: { type: 'array', items: { type: 'string' }, description: 'The deliverables you are DONE with, by their type (or exact title when they have no type) — list them even when you block. Anything listed here by every juror is frozen: the rework will not touch it and cannot republish it. Do not list a deliverable you have not read.' },
  },
} as const

export const JurySynthesis = z.object({
  recommendation: z.enum(['approve', 'block', 'reject', 'needs_discussion']),
  tallies: z.object({ approve: z.number(), reject: z.number(), needs_discussion: z.number(), abstain: z.number(), block: z.number().int().default(0) }),
  rationale: z.string(),
  budget_veto: z.boolean().default(false),
})
export type JurySynthesis = z.infer<typeof JurySynthesis>

export const Proposal = z.object({
  id: z.string(),
  run_id: z.string(),
  process_id: z.string(),
  process_version: z.string().optional(),
  stage_id: z.string(),
  gate_type: z.string(),
  status: ProposalStatus,
  proposer: z.string(),
  confidence: z.number().min(0).max(1),
  risk: RiskLevel,
  /** Everything management needs: card, artefact ids, metadata, participants, costs. */
  payload: z.record(z.string(), z.unknown()),
  prompt_hash: z.string(),
  sla_seconds: z.number().int(),
  escalation: z.string(),
  escalated_level: z.number().int().default(0),
  deadline_at: z.number(),
  jury: z.object({ votes: z.array(JuryVote), synthesis: JurySynthesis, ran_at: z.number() }).optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Proposal = z.infer<typeof Proposal>

export const DecisionRecord = z.object({
  id: z.string(),
  proposal_id: z.string(),
  run_id: z.string(),
  process_id: z.string(),
  stage_id: z.string(),
  /**
   * The `Attempt` this decision judged. Absent on records written before the field existed, which is what
   * `reward.ts` keeps its time-window fallback for; the chain is hash-chained, so the older records verify
   * unchanged. Without it the join from a Reward back to the work it is about is a reconstruction, and two gates
   * on one stage inside the same millisecond would label the wrong Attempt with nothing looking amiss (ADR 0021).
   */
  stage_run_id: z.string().optional(),
  outcome: DecisionOutcome,
  decided_by: z.string(),
  reason: z.string(),
  approved_payload_hash: z.string().optional(),
  delta: z.array(z.object({ op: z.enum(['add', 'remove', 'replace']), path: z.string(), value: z.unknown().optional(), old: z.unknown().optional() })).default([]),
  jury: z.unknown().optional(),
  prev_hash: z.string(),
  hash: z.string(),
  created_at: z.number(),
})
export type DecisionRecord = z.infer<typeof DecisionRecord>

export function computeDecisionHash(record: Omit<DecisionRecord, 'hash'>): string {
  return sha256(canonicalJson(record) + record.prev_hash)
}

export function proposalPromptHash(payload: unknown, confidence: number, risk: RiskLevel): string {
  return sha256(canonicalJson({ payload, confidence, risk })).slice(0, 16)
}

// ---------------------------------------------------------------------------
// Policy — routes a proposal to auto-approve or review.
// ---------------------------------------------------------------------------

export interface PolicyConfig {
  confidence_threshold: number
  /** Gate types that may auto-approve when risk is low and confidence is high. */
  auto_approve_gates: GateType[]
}

export const DEFAULT_POLICY: PolicyConfig = { confidence_threshold: 0.85, auto_approve_gates: ['peer_review', 'budget_check'] }

export type PolicyRoute = { action: 'auto_approve' | 'needs_review'; reason: string }

export function evaluatePolicy(p: Pick<Proposal, 'risk' | 'confidence' | 'gate_type'>, policy: PolicyConfig = DEFAULT_POLICY): PolicyRoute {
  if (p.risk === 'low' && p.confidence >= policy.confidence_threshold && (policy.auto_approve_gates as string[]).includes(p.gate_type)) {
    return { action: 'auto_approve', reason: 'low risk + high confidence + non-management gate' }
  }
  if (p.risk === 'critical') return { action: 'needs_review', reason: 'critical risk requires chairman/management' }
  if (p.confidence < policy.confidence_threshold) return { action: 'needs_review', reason: `confidence ${p.confidence.toFixed(2)} < threshold ${policy.confidence_threshold.toFixed(2)}` }
  if (p.gate_type === 'management' || p.gate_type === 'chairman') return { action: 'needs_review', reason: `gate ${p.gate_type} always requires review` }
  return { action: 'needs_review', reason: 'route to gate reviewers' }
}

/** Per gate type: default jury, who may decide (escalation ladder), risk. The runtime overrides this from config `gates`. */
export interface GateTypePolicy { jury: string[]; deciders: string[]; risk: RiskLevel }
export const DEFAULT_GATE_TYPES: Record<GateType, GateTypePolicy> = {
  none: { jury: [], deciders: [], risk: 'low' },
  peer_review: { jury: ['scientific', 'engineering'], deciders: ['management', 'chairman'], risk: 'medium' },
  budget_check: { jury: ['budget', 'management'], deciders: ['budget', 'management', 'chairman'], risk: 'medium' },
  management: { jury: ['management'], deciders: ['management', 'chairman'], risk: 'high' },
  chairman: { jury: ['chairman'], deciders: ['chairman'], risk: 'critical' },
}

export function inferRisk(gate: GateType, types: Record<GateType, GateTypePolicy> = DEFAULT_GATE_TYPES): RiskLevel {
  return types[gate]?.risk ?? 'medium'
}

/** Who may decide this gate: reviewers from the gate, the gate type's deciders, the human, and roles with final authority. */
export function isAuthorizedDecider(decidedBy: string, gate: Pick<Stage['gate'], 'type' | 'reviewers'>, opts: { types?: Record<GateType, GateTypePolicy>; final_authority?: string[] } = {}): boolean {
  const role = decidedBy.split(':')[0] ?? decidedBy
  if (role === 'human' || (opts.final_authority ?? ['chairman']).includes(role)) return true
  const allowed = new Set<string>([...gate.reviewers, ...gate.reviewers.map(r => r.split(':')[0] ?? r), ...((opts.types ?? DEFAULT_GATE_TYPES)[gate.type]?.deciders ?? [])])
  return allowed.has(decidedBy) || allowed.has(role)
}

/** Author ≠ reviewer: same actor (or same role for role-level actors) may not decide their own proposal. */
export function violatesAuthorReviewer(proposer: string, decidedBy: string): boolean {
  if (proposer === decidedBy) return true
  const pr = proposer.split(':')[0]
  const dr = decidedBy.split(':')[0]
  // role-level proposer vs same-role instance (or vice versa) is still self-review
  return (!proposer.includes(':') || !decidedBy.includes(':')) && pr === dr && pr !== 'human'
}

// ---------------------------------------------------------------------------
// Jury synthesis (deterministic; the management specialist reads it).
// ---------------------------------------------------------------------------

/**
 * The deliverables the jury is unanimously done with: accepted by every juror who cast a substantive vote.
 *
 * Unanimity rather than a majority, because freezing is one-way — a frozen deliverable is not looked at again,
 * so one juror who has not finished with it is reason enough to keep it open. An abstaining or crashed juror
 * does not block a freeze: it expressed nothing either way, and treating silence as objection would mean a
 * timed-out juror could hold the whole stage open forever.
 */
export function acceptedDeliverables(votes: JuryVote[]): string[] {
  const substantive = votes.filter(v => v.vote !== 'abstain')
  if (!substantive.length) return []
  const [first, ...rest] = substantive
  return first!.accept.filter(key => rest.every(v => v.accept.includes(key)))
}

export function synthesizeVotes(votes: JuryVote[], notes = '', opts: { form_roles?: string[] } = {}): JurySynthesis {
  const tallies = { approve: 0, block: 0, reject: 0, needs_discussion: 0, abstain: 0 }
  for (const v of votes) tallies[v.vote]++
  const voting = votes.length - tallies.abstain
  // Form reviewers (the secretary by default) do not count towards the abort majority.
  const formRoles = new Set(opts.form_roles ?? ['secretary'])
  const substantive = votes.filter(v => !formRoles.has(v.role) && v.vote !== 'abstain')
  let recommendation: JurySynthesis['recommendation'] = 'needs_discussion'
  // A rejecting majority (of substantive jurors) aborts; a single reject or any block sends the stage back for rework; a clear majority of approvals passes.
  if (substantive.length > 0 && substantive.filter(v => v.vote === 'reject').length > substantive.length / 2) recommendation = 'reject'
  else if (voting > 0 && (tallies.block > 0 || tallies.reject > 0)) recommendation = 'block'
  else if (voting > 0 && tallies.approve > voting / 2) recommendation = 'approve'
  let budget_veto = false
  const budget = votes.find(v => v.role === 'budget')
  if (budget && (budget.vote === 'reject' || budget.vote === 'block') && recommendation !== 'reject') { recommendation = 'block'; budget_veto = true }
  const parts = votes.map(v => `${v.instance_id ?? v.role}: ${v.vote}`)
  const rationale = `Jury of ${votes.length} (${parts.join('; ')}) → ${recommendation}.${budget_veto ? ' Budget veto: rework required.' : ''}${notes ? ` ${notes}` : ''}`
  return { recommendation, tallies, rationale, budget_veto }
}

// ---------------------------------------------------------------------------
// Delta + abstract
// ---------------------------------------------------------------------------

export function deltaDiff(original: Record<string, unknown>, amended: Record<string, unknown>): DecisionRecord['delta'] {
  const deltas: DecisionRecord['delta'] = []
  for (const k of new Set([...Object.keys(original), ...Object.keys(amended)])) {
    if (!(k in original)) deltas.push({ op: 'add', path: `/${k}`, value: amended[k] })
    else if (!(k in amended)) deltas.push({ op: 'remove', path: `/${k}` })
    else if (canonicalJson(original[k]) !== canonicalJson(amended[k])) deltas.push({ op: 'replace', path: `/${k}`, old: original[k], value: amended[k] })
  }
  return deltas
}

/** Hierarchical abstract propagated to the next stage — the next level sees this, not raw logs. */
export function renderAbstract(proc: Process, stage: Stage, reason: string, artefactTitles: string[], amended: boolean): string {
  const template = stage.metadata.abstract_for_next_level
  const next = nextStageId(proc, stage.id)
  if (template) {
    return template.replace(/\{stage\}/g, stage.display_name).replace(/\{process\}/g, proc.display_name).replace(/\{reason\}/g, reason || '—').replace(/\{next\}/g, next ?? 'process complete')
  }
  return [
    `**Abstract for the next hierarchy level** — stage \`${stage.display_name}\` (${stage.id}) in \`${proc.display_name}\` approved.`,
    `- Outcome: ${reason || '—'}`,
    `- Purpose served: ${stage.metadata.purpose ?? stage.metadata.description}`,
    `- Artefacts: ${artefactTitles.length ? [...artefactTitles.slice(0, 12).map(t => t.length > 120 ? `${t.slice(0, 120).trimEnd()} …` : t), ...(artefactTitles.length > 12 ? [`and ${artefactTitles.length - 12} more`] : [])].join('; ') : 'none'}`,
    `- Risks flagged: ${stage.metadata.risks.length ? stage.metadata.risks.join('; ') : 'none'}`,
    `- Amended by reviewer: ${amended ? 'yes — see decision delta' : 'no'}`,
    `- Next: ${next ?? 'process complete'}`,
  ].join('\n')
}

// -- one-line grammar shared by the gate page, the inbox and the run view ----------------------------------------------
export function voteCrashed(v: Pick<JuryVote, 'vote' | 'rationale'>): boolean { return v.vote === 'abstain' && v.rationale.startsWith('agent failed:') }
/** The juror's decisive clause: the structured `finding`, else the first sentence of the rationale. */
export function voteFinding(v: Pick<JuryVote, 'vote' | 'rationale' | 'finding'>): string {
  if (voteCrashed(v)) return `crashed: ${crashReason(v.rationale)}`
  return (v.finding?.trim() || firstSentence(v.rationale)).replace(/\s+/g, ' ')
}
/** The provider's error without the wrapper noise ("agent failed: TIMEOUT: pi-ai stream idle timeout after 45000ms" → "idle timeout after 45 s"). */
export function crashReason(rationale: string): string {
  const raw = rationale.replace(/^agent failed:\s*/, '').replace(/\s+/g, ' ').trim()
  const m = /idle timeout after (\d+)ms/i.exec(raw); if (m) return `idle timeout after ${Math.round(Number(m[1]) / 1000)} s`
  const t = /companai timeout after (\d+)ms/i.exec(raw); if (t) return `no answer within ${Math.round(Number(t[1]) / 1000)} s`
  const j = /"message":"([^"]+)"/.exec(raw); if (j) return j[1]!
  return raw.replace(/^(SERVER|TIMEOUT|PI_AI_ERROR):\s*/i, '')
}
export function firstSentence(text: string): string {
  const t = String(text).replace(/\s+/g, ' ').trim()
  const m = /^(.{20,}?[.!?])(?:\s|$)/.exec(t)
  return m ? m[1]! : t
}
const VOTE_WORD: Record<JuryVote['vote'], string> = { approve: 'approved', block: 'blocked', reject: 'rejected', needs_discussion: 'undecided', abstain: 'abstained' }
/**
 * Headline for a proposal: verdict first, reasons second. Examples:
 * "Jury indecisive: management undecided — no evidence of the memory calls; secretary crashed (idle timeout)."
 * "Jury blocked: secretary — Standing questions cites no search; management approved."
 * "Awaiting the jury." / "Approved by management: …"
 */
export function gateHeadline(p: { status: string; gate_type: string; jury?: { votes: JuryVote[] } | undefined; payload: Record<string, unknown> }): string {
  const votes = p.jury?.votes ?? []
  if (p.status !== 'pending') {
    const real = votes.filter(v => !voteCrashed(v))
    const status = p.status.replace(/_/g, ' ')
    if (!real.length) return `Gate ${status}.`
    return `${status[0]!.toUpperCase()}${status.slice(1)}: ${real.map(v => `${v.role} ${VOTE_WORD[v.vote]}${v.vote === 'approve' ? '' : ` — ${voteFinding(v)}`}`).join('; ')}.`
  }
  if (!votes.length) return `Awaiting the jury (${p.gate_type.replace('_', ' ')} gate).`
  const crashed = votes.filter(voteCrashed)
  const real = votes.filter(v => !voteCrashed(v))
  const part = (v: JuryVote) => `${v.role} ${VOTE_WORD[v.vote]}${v.vote === 'approve' ? '' : ` — ${voteFinding(v)}`}`
  const crashPart = crashed.length ? `${crashed.map(v => `${v.role} crashed (${crashReason(v.rationale)})`).join('; ')}` : ''
  if (!real.length) return `Jury crashed: ${crashPart}. Retried automatically${typeof p.payload.jury_failures === 'number' ? ` (${p.payload.jury_failures} of 3)` : ''}.`
  const lead = real.some(v => v.vote === 'reject') ? 'Jury rejects' : real.some(v => v.vote === 'block') ? 'Jury blocked' : real.every(v => v.vote === 'approve') ? 'Jury approved, nobody may decide' : 'Jury indecisive'
  return `${lead}: ${[...real.map(part), crashPart].filter(Boolean).join('; ')}.`
}
