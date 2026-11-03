/**
 * Specialists — role doctrine (specialists_configs/<role>.md + guidelines/*.md) and persona instances
 * (role × project × character) with layered memory (instance → project → role shared pool → global).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import YAML from 'yaml'
import {
  buildPersonaPrompt, guidelineHash, newId, normalizeProtectedPath, shortHash, parseActorRef, personaId, personaVersion, type Guideline, type PersonaInstance, type PromptParts, type RoleSpec, type Project,
} from '@companai/domain'
import type { CompanaiStore, KnowledgeItem, KnowledgeHit } from '@companai/store'
import type { Embeddings } from './embeddings.ts'
import type { ModelRoute, ModelTier } from './config.ts'

/** Harness global tool names (dsh-base): web_search, web_fetch, read, write, edit, glob, grep, bash, str_replace_editor, todo_write, skill. */
const DEFAULT_ROLE_TOOLS: Record<string, string[]> = {
  // Every role reads anywhere (read/glob/grep and a read-confined bash), writes, and browses the web; the maker
  // roles (engineering, software engineer) and research (scientific) also use the vendored skills.
  // What a role declares here is the whole truth about its harness allowlist: nothing widens it at run time
  // (ADR 0035). Writing is not the boundary and never was — where a write may land is the workspace guard's
  // question, so every role writes and the guard says where.
  // The harness sandbox (bwrap or Landlock) keeps bash writes inside the session workspace; a write outside a project
  // folder is refused by the workspace guard, and a persona that needs one asks for it (`companai_request_write`).
  scientific: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'web_search', 'skill'],
  engineering: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'web_search', 'skill'],
  // The software engineer owns larger implementations and works through the vendored engineering skills (`skill` tool).
  software_engineer: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'web_search', 'skill'],
  business: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  budget: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  management: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  chairman: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  research: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  general: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  librarian: ['bash', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
}

const DISPLAY_NAMES: Record<string, string> = {
  scientific: 'Scientific & Research Lead', engineering: 'Engineering & Implementation Lead', business: 'Business & Exploitation Lead',
  budget: 'Budget & Resource Controller', management: 'Management Council', chairman: 'Chairman', research: 'Research Assistant', general: 'Generalist', librarian: 'Librarian', software_engineer: 'Software Engineer',
}

/** Registry of what a role may do beyond its steps. Roles claim them in their front matter (`capabilities: [approve_writes]`). */
export const ROLE_CAPABILITIES: Record<string, string> = {
  approve_writes: 'Approve or reject writes outside a project folder (and gets the companai_decide_write tool).',
  topology_core: 'Always part of a project team and its message topology; the hub of the fallback topology.',
  form_review: 'Sits on project juries as the consistency check (templates, guidelines); its reject is a block; not counted in the abort majority.',
  final_authority: 'May decide any gate and any model-change request.',
}
/** Roles whose file names no capabilities keep the ones the code used to hard-code for them. */
const LEGACY_CAPABILITIES: Record<string, string[]> = { management: ['approve_writes', 'topology_core'], chairman: ['approve_writes', 'final_authority'], secretary: ['form_review'] }
const LEGACY_TOP_TIER = new Set(['management', 'budget', 'chairman'])
const LEGACY_MODEL_DECIDER: Record<string, string> = { management: 'chairman', chairman: 'chairman' }

/** `specialists_configs/<role>.md` may start with YAML front matter: display_name, tools, provider, model, scope, capabilities, default_tier, model_change_decider. */
function parseRoleFile(role: string, text: string): RoleSpec {
  let body = text
  let meta: Record<string, unknown> = {}
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (fm) { meta = (YAML.parse(fm[1]!) as Record<string, unknown>) ?? {}; body = text.slice(fm[0].length) }
  const tools = Array.isArray(meta.tools) ? (meta.tools as string[]) : DEFAULT_ROLE_TOOLS[role] ?? []
  return {
    role,
    display_name: typeof meta.display_name === 'string' ? meta.display_name : DISPLAY_NAMES[role] ?? role,
    persona_md: body.trim(),
    tools,
    ...(typeof meta.provider === 'string' ? { provider: meta.provider } : {}),
    ...(typeof meta.model === 'string' ? { model: meta.model } : {}),
    scope: meta.scope === 'company' ? 'company' : 'project',
    capabilities: Array.isArray(meta.capabilities) ? (meta.capabilities as string[]).filter(c => c in ROLE_CAPABILITIES) : LEGACY_CAPABILITIES[role] ?? [],
    ...(typeof meta.default_tier === 'string' ? { default_tier: meta.default_tier } : LEGACY_TOP_TIER.has(role) ? { default_tier: 'top' } : {}),
    ...(typeof meta.model_change_decider === 'string' ? { model_change_decider: meta.model_change_decider } : LEGACY_MODEL_DECIDER[role] ? { model_change_decider: LEGACY_MODEL_DECIDER[role]! } : {}),
  }
}

export interface RecallResult { instance: KnowledgeHit[]; project: KnowledgeHit[]; shared: KnowledgeHit[]; global: KnowledgeHit[] }

/** Where prompts get their guidelines from (the GuidelineEngine); legacy file reading is the fallback. */
export interface GuidelineSource {
  select(ctx: { role?: string; process_id?: string; stage_id?: string; explicit?: string[] }): Guideline[]
  render(gs: Guideline[]): { name: string; text: string }[]
  active(): Guideline[]
  hash(): string
}

export class Specialists {
  private roles = new Map<string, RoleSpec>()
  private guidelines: { name: string; text: string }[] = []
  private gHash = ''
  guidelineSource?: GuidelineSource

  /** Ordered model tiers (small → large); set by the core after config resolution. */
  tiers: ModelTier[] = []

  /** Set by the core: audit hook for project changes (the specialists module predates the audit chain's owner). */
  audit?: (type: string, actor: string, payload: Record<string, unknown>, ref?: { kind: string; id: string }) => unknown
  /** Set by the core: a new Leitprojekt starts its `leit-start` company run at once (a delivery project starts with its first run). */
  onProjectCreated?: (project: Project) => void
  constructor(private readonly store: CompanaiStore, private readonly embeddings: Embeddings, private readonly dirs: { specialistsDir: string; guidelinesDir: string }) {
    this.reload()
  }

  tier(name: string | undefined): ModelTier | undefined { return this.tiers.find(t => t.name === name) }
  /** Default tier for a role when nobody decided: managers and controllers small, makers medium (middle of the list). */
  defaultTierFor(role: string): ModelTier | undefined {
    if (!this.tiers.length) return undefined
    const mid = this.tiers[Math.floor((this.tiers.length - 1) / 2)]!
    const want = this.roles.get(role)?.default_tier
    if (want === 'top') return this.tiers[0]!
    if (want && want !== 'mid') return this.tiers.find(t => t.name === want) ?? mid
    return mid
  }

  /** Roles that claim a capability (front matter), e.g. `rolesWith('approve_writes')`. */
  rolesWith(capability: string): string[] { return [...this.roles.values()].filter(r => r.capabilities.includes(capability)).map(r => r.role) }
  /** Does this actor (`role:project:instance` or bare role) hold the capability? */
  hasCapability(actor: string, capability: string): boolean { return this.roles.get(actor.split(':')[0]!)?.capabilities.includes(capability) ?? false }
  listCapabilities(): { name: string; description: string; roles: string[] }[] { return Object.entries(ROLE_CAPABILITIES).map(([name, description]) => ({ name, description, roles: this.rolesWith(name) })) }

  /** Re-read role files + guidelines (called after meeting deltas are applied). */
  reload(): { roles: string[]; guidelines: string[] } {
    this.roles.clear()
    if (existsSync(this.dirs.specialistsDir)) {
      for (const f of readdirSync(this.dirs.specialistsDir).filter(f => f.endsWith('.md')).sort()) {
        const role = basename(f, '.md')
        this.roles.set(role, parseRoleFile(role, readFileSync(join(this.dirs.specialistsDir, f), 'utf8')))
      }
    }
    for (const role of Object.keys(DEFAULT_ROLE_TOOLS)) {
      if (!this.roles.has(role)) this.roles.set(role, { role, display_name: DISPLAY_NAMES[role] ?? role, persona_md: `You are the ${DISPLAY_NAMES[role] ?? role}. Be rigorous, auditable and concise.`, tools: DEFAULT_ROLE_TOOLS[role] ?? [], scope: 'project' , capabilities: LEGACY_CAPABILITIES[role] ?? [], ...(LEGACY_TOP_TIER.has(role) ? { default_tier: 'top' } : {}), ...(LEGACY_MODEL_DECIDER[role] ? { model_change_decider: LEGACY_MODEL_DECIDER[role]! } : {}) })
    }
    if (this.guidelineSource) {
      this.guidelines = this.guidelineSource.render(this.guidelineSource.active())
      this.gHash = this.guidelineSource.hash()
    } else {
      this.guidelines = existsSync(this.dirs.guidelinesDir)
        ? readdirSync(this.dirs.guidelinesDir).filter(f => f.endsWith('.md') && f.toLowerCase() !== 'readme.md').sort().map(f => ({ name: f, text: readFileSync(join(this.dirs.guidelinesDir, f), 'utf8') }))
        : []
      this.gHash = guidelineHash(this.guidelines)
    }
    // Snapshot every guideline version by hash so a persona's guideline_hash can always be opened later.
    if (!this.store.kvGet(`guidelines:${this.gHash}`)) this.store.kvSet(`guidelines:${this.gHash}`, { hash: this.gHash, captured_at: Date.now(), files: this.guidelines.map(g => ({ name: g.name, hash: shortHash(g.text, 12), text: g.text })) })
    return { roles: [...this.roles.keys()], guidelines: this.guidelines.map(g => g.name) }
  }

  listRoles(): RoleSpec[] { return [...this.roles.values()] }
  /** Harness tools an actor ref (`role` or `role:project:character`) may use; unknown roles get []. */
  toolsFor(actorRef: string): string[] { return [...(this.roles.get(actorRef.split(':')[0]!)?.tools ?? [])] }
  role(role: string): RoleSpec {
    const r = this.roles.get(role)
    if (!r) throw new Error(`Unknown role ${role}. Known: ${[...this.roles.keys()].join(', ')}`)
    return r
  }
  guidelineFiles(): { name: string; text: string }[] { return this.guidelines }
  /** The guideline set behind a hash (current or an earlier snapshot). */
  guidelineSnapshot(hash?: string): { hash: string; captured_at?: number; files: { name: string; hash: string; text: string }[]; current: boolean } | undefined {
    const h = hash ?? this.gHash
    const snap = this.store.kvGet<{ hash: string; captured_at: number; files: { name: string; hash: string; text: string }[] }>(`guidelines:${h}`)
    return snap ? { ...snap, current: h === this.gHash } : undefined
  }
  /** What a role-level actor sees as system prompt (no character, no situational context). */
  /** Guidelines for a prompt: those applying to the role/process/stage plus explicitly referenced ids. */
  guidelinesFor(ctx: { role?: string; process_id?: string; stage_id?: string; explicit?: string[] }): { name: string; text: string }[] {
    return this.guidelineSource ? this.guidelineSource.render(this.guidelineSource.select(ctx)) : this.guidelines
  }
  rolePrompt(role: string): string { return buildPersonaPrompt({ role: this.role(role), guidelines: this.guidelinesFor({ role }) }) }
  /** What a specific persona sees as system prompt (role + character + guidelines), before situational sections. */
  personaPrompt(instanceId: string): string { const inst = this.store.personas.require(instanceId); return buildPersonaPrompt({ role: this.role(inst.role), guidelines: this.guidelinesFor({ role: inst.role }), instance: inst }) }
  guidelineHash(): string { return this.gHash }

  // -- projects / instances --------------------------------------------------------
  createProject(input: { id: string; display_name: string; description?: string; process_ids?: string[]; created_by?: string; kind?: Project['kind']; charter?: Partial<NonNullable<Project['charter']>>; monthly_cap_usd?: number; default_booking?: boolean; protected_dirs?: { path: string; jury?: string[]; reason?: string }[] }): Project {
    if (this.store.projects.has(input.id)) throw new Error(`Project ${input.id} already exists`)
    if (!/^[a-z0-9][a-z0-9-]*$/.test(input.id)) throw new Error(`Project id ${input.id} must be lowercase letters, digits and dashes`)
    const kind = input.kind ?? 'delivery'
    if (kind !== 'leit' && (input.charter || input.monthly_cap_usd !== undefined || input.default_booking)) throw new Error('charter, monthly cap and default booking belong to a Leitprojekt (kind: leit)')
    const project = this.store.transaction(() => {
      if (input.default_booking) for (const other of this.store.projects.list()) if (other.default_booking) this.store.projects.put({ ...other, default_booking: false })
      const created = this.store.projects.put({
        id: input.id, display_name: input.display_name, ...(input.description ? { description: input.description } : {}), kind,
        ...(kind === 'leit' ? { charter: { mission: input.charter?.mission ?? '', standing_questions: input.charter?.standing_questions ?? [], roots: (input.charter?.roots ?? []).map(r => r.trim()).filter(Boolean) }, default_booking: Boolean(input.default_booking), ...(input.monthly_cap_usd !== undefined ? { monthly_cap_usd: input.monthly_cap_usd } : {}) } : { default_booking: false }),
        process_ids: input.process_ids ?? [], protected_dirs: (input.protected_dirs ?? []).map(d => ({ path: normalizeProtectedPath(d.path), jury: d.jury ?? [], reason: d.reason ?? '', by: input.created_by ?? 'human', at: Date.now() })), template_review: {}, created_by: input.created_by ?? 'human', created_at: Date.now(),
      })
      // The audit chain joins the caller's transaction, so the row and the event that describes it land together.
      this.audit?.('project/created', input.created_by ?? 'human', { project_id: created.id, kind: created.kind, charter: created.charter ?? null, monthly_cap_usd: created.monthly_cap_usd ?? null, default_booking: created.default_booking }, { kind: 'project', id: created.id })
      return created
    })
    this.onProjectCreated?.(project)
    return project
  }
  /** Human edits to a project's description, and for a Leitprojekt its charter, monthly cap and default-booking flag. */
  updateProject(id: string, patch: { display_name?: string; description?: string; goal?: string | null; autonomy?: boolean | null; charter?: Partial<NonNullable<Project['charter']>>; monthly_cap_usd?: number | null; default_booking?: boolean }, actor = 'human'): Project {
    const p = this.store.projects.get(id)
    if (!p) throw new Error(`Project ${id} not found`)
    if (p.kind !== 'leit' && (patch.charter || patch.monthly_cap_usd !== undefined || patch.default_booking !== undefined)) throw new Error(`${id} is not a Leitprojekt`)
    const next = this.store.transaction(() => {
      if (patch.default_booking) for (const other of this.store.projects.list()) if (other.default_booking && other.id !== id) this.store.projects.put({ ...other, default_booking: false })
      const { monthly_cap_usd: _cap, goal: _goal, autonomy: _auto, ...rest } = p
      const updated = this.store.projects.put({
        ...rest, ...(patch.display_name ? { display_name: patch.display_name } : {}), ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.charter ? { charter: { mission: patch.charter.mission ?? p.charter?.mission ?? '', standing_questions: patch.charter.standing_questions ?? p.charter?.standing_questions ?? [], roots: (patch.charter.roots ?? p.charter?.roots ?? []).map(r => r.trim()).filter(Boolean) } } : {}),
        ...(patch.monthly_cap_usd === null ? {} : patch.monthly_cap_usd !== undefined ? { monthly_cap_usd: patch.monthly_cap_usd } : p.monthly_cap_usd !== undefined ? { monthly_cap_usd: p.monthly_cap_usd } : {}),
        ...(patch.default_booking !== undefined ? { default_booking: patch.default_booking } : {}),
        // The goal is what the company works towards on its own; clearing it (null) parks the project without deleting it.
        ...(patch.goal === null ? {} : patch.goal !== undefined ? { goal: patch.goal } : p.goal !== undefined ? { goal: p.goal } : {}),
        ...(patch.autonomy === null ? {} : patch.autonomy !== undefined ? { autonomy: patch.autonomy } : p.autonomy !== undefined ? { autonomy: p.autonomy } : {}),
      })
      this.audit?.('project/updated', actor, { project_id: id, patch }, { kind: 'project', id })
      return updated
    })
    return next
  }
  ensureProject(id: string): Project {
    const known = this.store.projects.get(id)
    if (known) return known
    // A project minted from an id nobody typed is how a typo (or a URL-encoded name) becomes a second project with
    // its own folder. It still happens — staffing needs a project row — but never silently.
    const fresh = this.store.projects.put({ id, display_name: id, kind: 'delivery', default_booking: false, process_ids: [], protected_dirs: [], template_review: {}, created_by: 'system', created_at: Date.now() })
    this.audit?.('project/auto-created', 'system', { project_id: id }, { kind: 'project', id })
    return fresh
  }

  createInstance(input: { role: string; project_id: string; character_id: string; display_name?: string; seniority?: number; character_md?: string; provider?: string; model?: string; tier?: string; tier_source?: PersonaInstance['tier_source']; created_by?: string }): PersonaInstance {
    const role = this.role(input.role)
    this.ensureProject(input.project_id)
    const id = personaId(input.role, input.project_id, input.character_id)
    if (this.store.personas.has(id)) throw new Error(`Persona ${id} already exists (character_id must be unique per role × project)`)
    const text = buildPersonaPrompt({ role, guidelines: this.guidelinesFor({ role: role.role }) })
    const tier = input.tier ? this.tier(input.tier) : (!input.model ? this.defaultTierFor(input.role) : undefined)
    if (input.tier && !tier) throw new Error(`Unknown model tier ${input.tier}. Known: ${this.tiers.map(t => t.name).join(', ')}`)
    return this.store.personas.put({
      id, role: input.role, project_id: input.project_id, character_id: input.character_id,
      display_name: input.display_name ?? input.character_id, seniority: input.seniority ?? 1,
      persona_version: personaVersion(input.role, text, this.gHash, input.model), guideline_hash: this.gHash,
      ...(tier ? { provider: tier.provider, model: tier.model, tier: tier.name } : {}), ...(input.provider ? { provider: input.provider } : {}), ...(input.model ? { model: input.model } : {}),
      tier_source: input.tier_source ?? (input.tier || input.model ? 'human' : 'default'),
      ...(input.character_md ? { character_md: input.character_md } : {}),
      memory_count: 0, created_by: input.created_by ?? 'human', created_at: Date.now(),
    })
  }

  /**
   * Personas carry the provider/model of their tier as a snapshot. When the tier table changes (a tier moved to another
   * model), every persona on that tier follows; a persona with its own human-chosen model (no tier) is left alone.
   */
  syncTiers(): PersonaInstance[] {
    const changed: PersonaInstance[] = []
    for (const p of this.store.personas.list()) {
      const t = this.tier(p.tier)
      if (!t || (p.provider === t.provider && p.model === t.model)) continue
      const next = this.store.personas.update(p.id, cur => ({ ...cur, provider: t.provider, model: t.model }))
      this.audit?.('persona/tier-synced', 'system', { instance_id: p.id, tier: t.name, from: { provider: p.provider ?? null, model: p.model ?? null }, to: { provider: t.provider, model: t.model } }, { kind: 'persona', id: p.id })
      changed.push(next)
    }
    return changed
  }

  /** Move a persona to a tier; every later agent run of this persona uses it. */
  setTier(instanceId: string, tierName: string, source: PersonaInstance['tier_source']): PersonaInstance {
    const tier = this.tier(tierName)
    if (!tier) throw new Error(`Unknown model tier ${tierName}. Known: ${this.tiers.map(t => t.name).join(', ')}`)
    return this.store.personas.update(instanceId, p => ({ ...p, tier: tier.name, provider: tier.provider, model: tier.model, tier_source: source }))
  }

  getInstance(id: string): PersonaInstance | undefined { return this.store.personas.get(id) }
  listInstances(filter: { project_id?: string; role?: string } = {}): PersonaInstance[] {
    return this.store.personas.list(filter).sort((a, b) => b.seniority - a.seniority || a.character_id.localeCompare(b.character_id))
  }
  peers(instanceId: string): PersonaInstance[] {
    const inst = this.store.personas.require(instanceId)
    return this.listInstances({ project_id: inst.project_id }).filter(p => p.id !== instanceId)
  }

  /**
   * Resolve an actor reference to a concrete acting persona:
   * instance id → that instance; bare role + project → most senior instance of that role in the project
   * (auto-created as `<role>:<project>:default` when none exists); bare role without project → role-level actor.
   */
  resolveActor(ref: string, projectId?: string): { actor: string; role: RoleSpec; instance?: PersonaInstance } {
    const parsed = parseActorRef(ref)
    if (parsed.kind === 'instance') {
      const inst = this.store.personas.get(ref) ?? this.createInstance({ role: parsed.role, project_id: parsed.project_id!, character_id: parsed.character_id!, created_by: 'system' })
      return { actor: inst.id, role: this.role(inst.role), instance: inst }
    }
    const role = this.role(parsed.role)
    // Company-wide roles live once, in the pseudo project `company`, whatever project asks for them.
    const home = role.scope === 'company' ? 'company' : projectId
    if (home === 'company') this.ensureProject('company')
    if (home) {
      const inst = this.listInstances({ project_id: home, role: role.role })[0]
        ?? this.createInstance({ role: role.role, project_id: home, character_id: 'default', display_name: role.display_name, created_by: 'system' })
      return { actor: inst.id, role, instance: inst }
    }
    if (projectId) {
      const inst = this.listInstances({ project_id: projectId, role: role.role })[0]
        ?? this.createInstance({ role: role.role, project_id: projectId, character_id: 'default', display_name: role.display_name, created_by: 'system' })
      return { actor: inst.id, role, instance: inst }
    }
    return { actor: role.role, role }
  }

  /**
   * The Tier this actor is staffed on, when it has one. One route can appear in several Tiers (a hosted model is a
   * large Tier's head and a small Tier's degrade path), so a turn carries the name rather than letting a failover
   * guess it from the route.
   */
  tierNameFor(actor: { role: RoleSpec; instance?: PersonaInstance }): string | undefined {
    return actor.instance?.tier ?? this.defaultTierFor(actor.role.role)?.name
  }

  routeFor(actor: { role: RoleSpec; instance?: PersonaInstance }, fallback: ModelRoute): ModelRoute {
    const provider = actor.instance?.provider ?? actor.role.provider
    const model = actor.instance?.model ?? actor.role.model
    if (!(provider && model) && actor.instance) {
      // A staffed persona whose snapshot lost its route runs on the primary model instead of its tier's, silently.
      // Seen once in a live meeting: every brief of a small-tier persona went out on the primary model.
      this.store.audit.append({ type: 'persona/route-missing', actor: actor.instance.id, payload: { instance_id: actor.instance.id, tier: actor.instance.tier ?? null, tier_source: actor.instance.tier_source ?? null, fell_back_to: fallback }, ref_kind: 'persona', ref_id: actor.instance.id })
    }
    return provider && model ? { provider, model } : fallback
  }

  /** Full system persona for an actor plus situational sections. */
  prompt(actor: { role: RoleSpec; instance?: PersonaInstance }, extra: PromptParts['extra'] = [], brevity?: string, ctx: { process_id?: string; stage_id?: string; explicit?: string[] } = {}): string {
    return buildPersonaPrompt({ role: actor.role, guidelines: this.guidelinesFor({ role: actor.role.role, ...ctx }), ...(actor.instance ? { instance: actor.instance } : {}), extra, ...(brevity ? { brevity } : {}) })
  }

  // -- memory ---------------------------------------------------------------------
  async remember(instanceId: string, input: { title: string; content: string; kind?: string; tags?: string[]; scope?: 'instance' | 'project' | 'shared'; source_artefact_id?: string; run_id?: string; process_id?: string; stage_id?: string; significance?: number; specificity?: 'stage' | 'process' | 'general'; source?: KnowledgeItem['source']; origin?: Record<string, unknown>; created_by?: string }): Promise<KnowledgeItem> {
    const inst = this.store.personas.require(instanceId)
    const scope = input.scope ?? 'instance'
    const specificity = input.specificity ?? (input.stage_id ? 'stage' : input.process_id ? 'process' : 'general')
    const item: KnowledgeItem = {
      id: newId('know'), title: input.title, content: input.content, kind: input.kind ?? 'finding', scope,
      ...(scope === 'instance' ? { owner: instanceId } : scope === 'shared' ? { owner: inst.role } : {}), project_id: inst.project_id,
      ...(input.process_id ? { process_id: input.process_id } : {}), ...(specificity === 'stage' && input.stage_id ? { stage_id: input.stage_id } : {}), ...(input.run_id ? { run_id: input.run_id } : {}),
      ...(input.source_artefact_id ? { source_artefact_id: input.source_artefact_id } : {}),
      created_by: input.created_by ?? instanceId, tags: input.tags ?? [], created_at: Date.now(),
      significance: Math.max(0, Math.min(1, input.significance ?? 0.5)), specificity, status: 'active', source: input.source ?? 'tool', origin: input.origin ?? {}, review_count: 0,
    }
    this.store.knowledge.put(item, await this.embeddings.embed(`${item.title}\n${item.content}`))
    this.store.personas.update(instanceId, p => ({ ...p, memory_count: p.memory_count + 1 }))
    return item
  }

  /**
   * Memories for a task. Stage-specific memories are injected only in their stage, process-specific ones only in their
   * process; ranking is relevance × significance. Global memories are few and important: all active ones are returned
   * regardless of the query (capped), so the prompt can flag them as important.
   */
  async recall(instanceId: string, query: string, topK = 5, ctx: { process_id?: string; stage_id?: string } = {}): Promise<RecallResult> {
    const inst = this.store.personas.require(instanceId)
    const q = await this.embeddings.embed(query)
    const fits = (h: KnowledgeHit) => {
      const it = h.item
      if (it.specificity === 'stage') return Boolean(ctx.stage_id) && it.stage_id === ctx.stage_id && (!it.process_id || it.process_id === ctx.process_id)
      if (it.specificity === 'process') return Boolean(ctx.process_id) && it.process_id === ctx.process_id
      return true
    }
    const rank = (hits: KnowledgeHit[]) => hits.filter(fits).map(h => ({ ...h, score: h.score * (0.5 + h.item.significance) })).sort((a, b) => b.score - a.score).slice(0, topK)
    const wide = topK * 4
    const instance = rank(this.store.knowledge.search(q, { scopes: [{ scope: 'instance', owner: instanceId }] }, wide))
    const project = rank(this.store.knowledge.search(q, { scopes: [{ scope: 'project' }], project_id: inst.project_id }, wide))
    const shared = rank(this.store.knowledge.search(q, { scopes: [{ scope: 'shared', owner: inst.role }] }, wide))
    // Most significant first across every active global, not the 50 newest: with hundreds of globals the newest 50
    // hid the rest, and the 8 shown were whatever was recent rather than what matters most.
    const global = this.store.knowledge.list({ scopes: [{ scope: 'global' }] }, 200, 'significance').filter(it => fits({ item: it, score: 1 })).sort((a, b) => b.significance - a.significance).slice(0, 8).map(item => ({ item, score: 1 }))
    return { instance, project, shared, global }
  }

  /** Promote an instance memory into the role's shared pool (management-gated by the caller). */
  async promote(knowledgeId: string, promotedBy: string): Promise<KnowledgeItem> {
    const src = this.store.knowledge.get(knowledgeId)
    if (!src) throw new Error(`knowledge ${knowledgeId} not found`)
    const owner = src.owner ? parseActorRef(src.owner).role : src.created_by.split(':')[0]!
    const item: KnowledgeItem = { ...src, id: newId('know'), scope: 'shared', owner, tags: [...src.tags, `promoted_by:${promotedBy}`, `source:${src.id}`], created_at: Date.now() }
    this.store.knowledge.put(item, await this.embeddings.embed(`${item.title}\n${item.content}`))
    return item
  }

  /** Compact prompt text: global memories first and marked as important; dates stay out of the prompt. */
  renderRecall(r: RecallResult, maxChars = 3000): string {
    const lines: string[] = []
    if (r.global.length) lines.push('IMPORTANT — company-wide lessons (apply always):', ...r.global.map(h => `- !! **${h.item.title}**: ${h.item.content.slice(0, 400).replace(/\s+/g, ' ')}`), '')
    const push = (label: string, hits: KnowledgeHit[]) => { for (const h of hits) if (h.score > 0.05) lines.push(`- [${label}${h.item.significance >= 0.8 ? ', important' : ''}] **${h.item.title}**: ${h.item.content.slice(0, 300).replace(/\s+/g, ' ')}`) }
    push('mine', r.instance); push('project', r.project); push('role', r.shared)
    if (!lines.length) return ''
    // Whole lines only: a lesson cut mid-sentence reads as a complete (and wrong) instruction.
    let out = ''
    for (const line of lines) { if (out.length + line.length + 1 > maxChars) break; out += (out ? '\n' : '') + line }
    return out
  }
}
