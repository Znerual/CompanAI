/**
 * Staffing — which model tier a persona runs on, and how that changes.
 *
 * - When a persona is first needed on a project, the budget controller (utility model) picks a tier from the role,
 *   the run brief and the remaining budget; the decision is audited (`persona/staffed`).
 * - A worker may demote itself at any time (self-service, applied immediately, audited).
 * - A promotion is a request: the budget controller adds a cost view, the next hierarchy level decides
 *   (scientific/engineering/business → management → chairman). Pending requests appear in the inbox.
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { newId, type PersonaInstance, type ProcessRun } from '@companai/domain'
import type { ModelChangeRequest } from '@companai/store'
import type { ModelTier } from './config.ts'
import type { Companai } from './core.ts'
import { ProcessError } from './engine.ts'

const Pick = z.object({ tier: z.string(), rationale: z.string() })

export class Staffing {
  constructor(private readonly ctx: Context, private readonly core: Companai) {}
  private get tiers(): ModelTier[] { return this.core.models.tiers }
  private get store() { return this.core.store }

  /** Ensure a persona has an explicitly decided tier before it works on a run. Runs once per persona. */
  async ensureStaffed(inst: PersonaInstance, run?: ProcessRun): Promise<PersonaInstance> {
    if (inst.tier_source !== 'default' || this.tiers.length < 2) return inst
    const brief = run ? String(run.run_context.topic ?? run.run_context.goal ?? '') : ''
    const cap = run ? this.core.runCap(run.id) : this.core.config.budget.defaultRunCapUsd
    const spent = run ? this.core.runSpend(run.id) : 0
    const fallback = this.core.specialists.defaultTierFor(inst.role)!
    let chosen = fallback
    let rationale = 'default tier for the role (no staffing model available)'
    try {
      const { value } = await this.core.llm.json(this.core.route('utility'),
        `You are the budget and resource controller of a research institute. Assign a model tier to a new AI persona. Tiers, small to large:\n${this.tiers.map(t => `- ${t.name}: ${t.provider}/${t.model}${t.description ? ` — ${t.description}` : ''} (list price in ${this.core.pricing.models[`${t.provider}/${t.model}`] ? 'pricing table' : 'default pricing'})`).join('\n')}\nRule of thumb: coordination and review roles run small; roles that write code, analyse data or draft long documents run medium; large only when the brief demands frontier reasoning and the budget allows. Answer {"tier": name, "rationale": one sentence}.`,
        `Role: ${inst.role} (${this.core.specialists.role(inst.role).display_name}). Project: ${inst.project_id}. Seniority: ${inst.seniority}.\nRun brief: ${brief || 'none yet'}.\nBudget: cap $${cap.toFixed(2)}, spent $${spent.toFixed(2)}.`, v => Pick.parse(v), { maxTokens: 200, attribution: { actor: this.core.config.roles.staffer, ...(inst.project_id !== 'company' ? { project_id: inst.project_id } : {}), ...(run ? { run_id: run.id } : {}) } })
      const t = this.core.specialists.tier(value.tier)
      if (t) { chosen = t; rationale = value.rationale }
    } catch (error) { this.ctx.logger.debug('companai staffing decision failed, using default: %s', String(error)) }
    const updated = this.core.specialists.setTier(inst.id, chosen.name, 'staffing')
    this.core.record('persona/staffed', this.core.config.roles.staffer, { instance_id: inst.id, role: inst.role, project_id: inst.project_id, tier: chosen.name, provider: chosen.provider, model: chosen.model, rationale, run_id: run?.id ?? null }, { kind: 'persona', id: inst.id })
    return updated
  }

  tierIndex(name: string | undefined): number { return Math.max(0, this.tiers.findIndex(t => t.name === name)) }

  /** Budget controller's deterministic cost view on a tier change. */
  budgetView(inst: PersonaInstance, to: ModelTier, run?: ProcessRun): string {
    const from = this.core.specialists.tier(inst.tier) ?? this.tiers[0]!
    const price = (t: ModelTier) => { const p = this.core.pricing.models[`${t.provider}/${t.model}`] ?? this.core.pricing.models[t.model] ?? this.core.pricing.default; return p.input_per_1k + p.output_per_1k }
    const ratio = price(from) > 0 ? price(to) / price(from) : 1
    const spent = run ? this.core.runSpend(run.id) : 0
    const cap = run ? this.core.runCap(run.id) : this.core.config.budget.defaultRunCapUsd
    const personaSpend = this.store.ledger.list({}, 100000).filter(l => l.actor === inst.id).reduce((a, l) => a + l.cost_usd, 0)
    return `Tier ${from.name} → ${to.name}: about ${ratio.toFixed(1)}× the token price. This persona has spent $${personaSpend.toFixed(3)} so far${run ? `; run ${run.id} is at $${spent.toFixed(2)} of $${cap.toFixed(2)}` : ''}. ${ratio > 1 && run && spent * ratio > cap ? 'At this rate the run would exceed its cap — raise the cap or narrow the task.' : ratio > 1 ? 'Affordable within the current cap if the task stays bounded.' : 'Saves budget; watch quality on the next artefact.'}`
  }

  /** Down: applied immediately (self-service). Up: pending request for the next hierarchy level. */
  request(instanceId: string, direction: 'up' | 'down', reason: string, requestedBy: string, runId?: string): ModelChangeRequest {
    const inst = this.store.personas.require(instanceId)
    const idx = this.tierIndex(inst.tier)
    const targetIdx = direction === 'up' ? idx + 1 : idx - 1
    const target = this.tiers[targetIdx]
    if (!target) throw new ProcessError(`${inst.id} is already on the ${direction === 'up' ? 'largest' : 'smallest'} tier (${inst.tier ?? this.tiers[0]?.name})`, 'BAD_REQUEST')
    const run = runId ? this.store.runs.get(runId) : undefined
    const now = Date.now()
    const base = { id: newId('job').replace('job_', 'mcr_'), instance_id: inst.id, role: inst.role, project_id: inst.project_id, direction, from_tier: inst.tier ?? this.tiers[0]!.name, to_tier: target.name, reason, requested_by: requestedBy, budget_view: this.budgetView(inst, target, run), created_at: now, updated_at: now, ...(runId ? { run_id: runId } : {}) }
    if (direction === 'down') {
      this.core.specialists.setTier(inst.id, target.name, 'demotion')
      const rec = this.store.modelRequests.put({ ...base, status: 'applied' })
      this.core.record('persona/model-demoted', requestedBy, { request_id: rec.id, instance_id: inst.id, from: rec.from_tier, to: rec.to_tier, reason, run_id: runId ?? null }, { kind: 'persona', id: inst.id })
      return rec
    }
    // Who decides a role's model changes comes from the role file (`model_change_decider`), default the company's default addressee.
    const decider = this.core.specialists.role(inst.role)?.model_change_decider ?? this.core.config.roles.defaultAddressee
    const rec = this.store.modelRequests.put({ ...base, status: 'pending', decider })
    this.core.record('persona/model-promotion-requested', requestedBy, { request_id: rec.id, instance_id: inst.id, from: rec.from_tier, to: rec.to_tier, reason, decider, budget_view: rec.budget_view, run_id: runId ?? null }, { kind: 'persona', id: inst.id })
    return rec
  }

  decide(requestId: string, outcome: 'approved' | 'rejected', decidedBy: string, reason: string): ModelChangeRequest {
    const rec = this.store.modelRequests.require(requestId)
    if (rec.status !== 'pending') throw new ProcessError(`request ${requestId} is ${rec.status}`, 'ALREADY_DECIDED')
    const role = decidedBy.split(':')[0]!
    if (role !== 'human' && !this.core.specialists.hasCapability(role, 'final_authority') && role !== rec.decider) throw new ProcessError(`${decidedBy} may not decide this request; it waits for ${rec.decider}`, 'NOT_AUTHORIZED')
    if (outcome === 'approved') this.core.specialists.setTier(rec.instance_id, rec.to_tier, 'promotion')
    const updated = this.store.modelRequests.put({ ...rec, status: outcome, decided_by: decidedBy, decision_reason: reason, updated_at: Date.now() })
    this.core.record(outcome === 'approved' ? 'persona/model-promoted' : 'persona/model-promotion-rejected', decidedBy, { request_id: rec.id, instance_id: rec.instance_id, from: rec.from_tier, to: rec.to_tier, reason, request_reason: rec.reason }, { kind: 'persona', id: rec.instance_id })
    return updated
  }

  /** Human sets a tier directly (audited). */
  set(instanceId: string, tierName: string, actor: string, reason: string): PersonaInstance {
    const before = this.store.personas.require(instanceId).tier ?? null
    const p = this.core.specialists.setTier(instanceId, tierName, 'human')
    this.core.record('persona/model-set', actor, { instance_id: instanceId, from: before, to: tierName, reason }, { kind: 'persona', id: instanceId })
    return p
  }

  pending(): ModelChangeRequest[] { return this.store.modelRequests.list({ status: 'pending' }, { orderBy: 'created_at ASC' }) }
}
