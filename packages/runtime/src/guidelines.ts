/**
 * Guideline engine — versioned doctrine records, seeded from `guidelines/*.md`, selected per prompt, changed only
 * through the `guideline-change` (management jury) and `guideline-retire` (chairman jury) company processes.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { GuidelineAppliesTo, compareSemver, guidelineApplies, guidelineBody, guidelineContentHash, guidelineRecordId, parseGuidelineFile, renderGuideline, sha256, type Guideline, type ProcessRun } from '@companai/domain'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { ProcessError } from './engine.ts'
import * as runctx from './runcontext.ts'

export class GuidelineEngine {
  engine!: ProcessEngine
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  // -- records -----------------------------------------------------------------------------------
  /** Seed/upgrade from the guidelines folder: a file creates a version only if its version is newer than the stored one. */
  loadDir(dir: string): { loaded: string[]; skipped: string[] } {
    const loaded: string[] = [], skipped: string[] = []
    if (!existsSync(dir)) return { loaded, skipped }
    for (const f of readdirSync(dir).filter(x => x.endsWith('.md') && x.toLowerCase() !== 'readme.md').sort()) {
      const parsed = parseGuidelineFile(readFileSync(join(dir, f), 'utf8'), basename(f, '.md').replace(/_/g, '-'))
      const current = this.current(parsed.guideline_id)
      if (current && compareSemver(parsed.version, current.version) <= 0) { skipped.push(`${parsed.guideline_id}@${parsed.version}`); continue }
      this.put({ ...parsed, source: 'file', created_by: 'system', change_summary: current ? `file ${f} updated` : `seeded from ${f}`, source_path: join(dir, f) })
      loaded.push(`${parsed.guideline_id}@${parsed.version}`)
    }
    return { loaded, skipped }
  }

  /** Store a version and make it current (previous current is kept as history). */
  put(input: { guideline_id: string; version: string; title: string; body_md: string; applies_to: Guideline['applies_to']; tags?: string[]; on_demand?: boolean; source: Guideline['source']; created_by: string; change_summary: string; run_id?: string; source_path?: string }): Guideline {
    const applies = GuidelineAppliesTo.parse(input.applies_to)
    // Version check and demotion of the previous current run in one transaction: two concurrent puts cannot both win.
    const { g, prev } = this.store.transaction(() => {
      const prev = this.current(input.guideline_id)
      if (prev && compareSemver(input.version, prev.version) <= 0) throw new ProcessError(`guideline ${input.guideline_id} version ${input.version} must be higher than ${prev.version}`, 'BAD_REQUEST')
      const g: Guideline = {
        id: guidelineRecordId(input.guideline_id, input.version), guideline_id: input.guideline_id, version: input.version, title: input.title, body_md: input.body_md, applies_to: applies, tags: input.tags ?? [], on_demand: input.on_demand ?? prev?.on_demand ?? false,
        current: true, status: 'active', source: input.source, change_summary: input.change_summary, created_by: input.created_by, created_at: Date.now(),
        content_hash: guidelineContentHash({ guideline_id: input.guideline_id, version: input.version, title: input.title, body_md: input.body_md, applies_to: applies }),
        ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.source_path ? { source_path: input.source_path } : {}),
      }
      if (prev) this.store.guidelines.put({ ...prev, current: false })
      this.store.guidelines.put(g)
      return { g, prev }
    })
    this.core.record(prev ? 'guideline/updated' : 'guideline/created', input.created_by, { guideline_id: g.guideline_id, version: g.version, previous_version: prev?.version ?? null, title: g.title, applies_to: g.applies_to, source: g.source, change_summary: g.change_summary, content_hash: g.content_hash, run_id: input.run_id ?? null }, { kind: 'guideline', id: g.guideline_id })
    this.core.specialists.reload()
    return g
  }

  retire(guidelineId: string, by: string, reason: string, runId?: string): Guideline[] {
    const versions = this.versions(guidelineId)
    if (!versions.length) throw new ProcessError(`guideline ${guidelineId} not found`, 'NOT_FOUND')
    const out = versions.map(v => this.store.guidelines.put({ ...v, status: 'retired', current: false }))
    this.core.record('guideline/retired', by, { guideline_id: guidelineId, versions: versions.map(v => v.version), reason, run_id: runId ?? null, referenced_by: this.references(guidelineId) }, { kind: 'guideline', id: guidelineId })
    this.core.specialists.reload()
    return out
  }

  current(guidelineId: string): Guideline | undefined { return this.store.guidelines.list({ guideline_id: guidelineId, current: 1, status: 'active' })[0] }
  get(guidelineId: string, version?: string): Guideline | undefined { return version ? this.store.guidelines.get(guidelineId + '@' + version) : this.current(guidelineId) }
  versions(guidelineId: string): Guideline[] { return this.store.guidelines.list({ guideline_id: guidelineId }).sort((a, b) => compareSemver(a.version, b.version)) }
  /** All current active guidelines. */
  active(): Guideline[] { return this.store.guidelines.list({ current: 1, status: 'active' }).sort((a, b) => a.guideline_id.localeCompare(b.guideline_id)) }
  listAll(): Guideline[] { return this.store.guidelines.list({}).sort((a, b) => a.guideline_id.localeCompare(b.guideline_id) || compareSemver(a.version, b.version)) }
  /** Processes and stages that reference a guideline by id. */
  references(guidelineId: string): { process_id: string; stage_id?: string }[] {
    const out: { process_id: string; stage_id?: string }[] = []
    for (const p of this.store.processes.list()) {
      if (p.guidelines.includes(guidelineId)) out.push({ process_id: p.id })
      for (const s of p.stages) if (s.guidelines.includes(guidelineId)) out.push({ process_id: p.id, stage_id: s.id })
    }
    return out
  }

  // -- selection for prompts -----------------------------------------------------------------------
  /** Guidelines a prompt gets: those applying by role/process/stage plus the ids the process/stage reference. */
  select(ctx: { role?: string; process_id?: string; stage_id?: string; explicit?: string[] }): Guideline[] {
    const explicit = new Set(ctx.explicit ?? [])
    return this.active().filter(g => explicit.has(g.guideline_id) || guidelineApplies(g, ctx))
  }
  /** For the persona prompt: the heading is the caller's (`### name`), so the text is the body alone. */
  render(gs: Guideline[]): { name: string; text: string }[] { return gs.map(g => ({ name: `${g.title} (${g.guideline_id} v${g.version})`, text: guidelineBody(g) })) }
  /** Guidelines agents read only when they need them (listed in every prompt, fetched with companai_read_guideline). */
  onDemand(): Guideline[] { return this.active().filter(g => g.on_demand) }
  onDemandNote(): string {
    const gs = this.onDemand()
    return gs.length ? `Read on demand with companai_read_guideline when the situation calls for it: ${gs.map(g => `\`${g.guideline_id}\` (${g.title})`).join(', ')}.` : ''
  }
  /** Generic read tool for every step and reply agent. */
  readTool(): ToolDefinition {
    const self = this
    return defineTool({
      name: 'companai_read_guideline',
      description: 'Read a company guideline in full (e.g. message-types before messaging a colleague when unsure which kind to use).',
      parameters: { guideline_id: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { const g = self.current(args.guideline_id); return g ? renderGuideline(g, 20000) : `guideline ${args.guideline_id} not found; existing: ${self.active().map(x => x.guideline_id).join(', ')}` },
    })
  }
  /** Hash of the active set (persona snapshots reference it). */
  hash(): string { return sha256(this.active().map(g => g.content_hash).join('|')).slice(0, 12) }

  // -- processes ---------------------------------------------------------------------------------
  requestChange(input: { guideline_id?: string; requested_by: string; rationale: string; change: string; project_id?: string; source_run_id?: string }): ProcessRun {
    const current = input.guideline_id ? this.current(input.guideline_id) : undefined
    const brief = [`# Guideline ${current ? `update: \`${current.guideline_id}\` (current v${current.version})` : `creation${input.guideline_id ? `: \`${input.guideline_id}\`` : ''}`}`, '', `**Requested by:** ${input.requested_by}`, `**Rationale:** ${input.rationale}`, '', '## Requested change', input.change, '',
      current ? `Read the current text with companai_read_guideline("${current.guideline_id}") and submit the complete new version (higher than ${current.version}) with companai_propose_guideline.` : 'Submit the complete guideline with companai_propose_guideline (version 1.0.0).',
      '', `Existing guideline ids: ${this.active().map(g => g.guideline_id).join(', ')}.`].join('\n')
    const run = this.engine.createRun({ process_id: this.engine.companyProcessId('guideline_change'), initiator: input.requested_by, ...(input.project_id ? { project_id: input.project_id } : {}), run_context: { topic: brief, guideline_id: input.guideline_id ?? null, base_version: current?.version ?? null, source_run_id: input.source_run_id ?? null } })
    this.core.record('guideline/change-requested', input.requested_by, { run_id: run.id, guideline_id: input.guideline_id ?? null, base_version: current?.version ?? null, rationale: input.rationale, change: input.change }, { kind: 'run', id: run.id })
    return run
  }

  requestRetire(input: { guideline_id: string; requested_by: string; reason: string }): ProcessRun {
    const current = this.current(input.guideline_id)
    if (!current) throw new ProcessError(`guideline ${input.guideline_id} not found`, 'NOT_FOUND')
    const refs = this.references(input.guideline_id)
    const brief = [`# Retire guideline \`${current.guideline_id}\` (v${current.version}: ${current.title})`, '', `**Requested by:** ${input.requested_by}`, `**Reason:** ${input.reason}`, '', `Referenced by: ${refs.length ? refs.map(r => `${r.process_id}${r.stage_id ? `/${r.stage_id}` : ''}`).join(', ') : 'no process'}.`, '', 'Assess dependencies and replacement, then call companai_propose_guideline_retirement.'].join('\n')
    const run = this.engine.createRun({ process_id: this.engine.companyProcessId('guideline_retire'), initiator: input.requested_by, run_context: { topic: brief, guideline_id: input.guideline_id, references: refs } })
    this.core.record('guideline/retirement-requested', input.requested_by, { run_id: run.id, guideline_id: input.guideline_id, reason: input.reason, references: refs }, { kind: 'run', id: run.id })
    return run
  }

  /** Tools for the guideline processes' drafting stages. */
  tools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    return [
      defineTool({
        name: 'companai_propose_guideline',
        description: 'Submit the complete guideline version this run proposes (stored when the gate approves). Keep it short and scoped: empty roles/processes/stages mean "applies to all".',
        parameters: {
          guideline_id: { type: 'string', required: true, description: 'slug, e.g. data-handling' }, version: { type: 'string', required: true, description: 'semver, higher than the current version' },
          title: { type: 'string', required: true }, body_md: { type: 'string', required: true },
          roles: { type: 'array', items: { type: 'string' } }, processes: { type: 'array', items: { type: 'string' } }, stages: { type: 'array', items: { type: 'string' } },
          change_summary: { type: 'string', required: true },
          on_demand: { type: 'boolean', description: 'true = not injected by scope; agents read it with companai_read_guideline when needed' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!/^[a-z0-9][a-z0-9_-]*$/.test(args.guideline_id)) return 'not accepted: guideline_id must be a slug'
          if (!/^\d+\.\d+\.\d+$/.test(args.version)) return 'not accepted: version must be semver'
          const cur = self.current(args.guideline_id)
          if (cur && compareSemver(args.version, cur.version) <= 0) return `not accepted: version must be higher than the current ${cur.version}`
          const target = run.run_context.guideline_id as string | null | undefined
          if (target && target !== args.guideline_id) return `not accepted: this run changes ${target}`
          const proposed = { guideline_id: args.guideline_id, version: args.version, title: args.title, body_md: args.body_md, applies_to: { roles: args.roles ?? [], processes: args.processes ?? [], stages: args.stages ?? [] }, change_summary: args.change_summary, on_demand: Boolean(args.on_demand), by: actor }
          runctx.patch(self.store, run.id, { proposed_guideline: proposed })
          self.core.record('guideline/proposed', actor, { run_id: run.id, guideline_id: args.guideline_id, version: args.version, title: args.title, applies_to: proposed.applies_to, change_summary: args.change_summary, chars: args.body_md.length }, { kind: 'run', id: run.id })
          return `guideline ${args.guideline_id}@${args.version} recorded; it becomes current when the gate approves`
        },
      }),
      defineTool({
        name: 'companai_propose_guideline_retirement',
        description: 'Submit the retirement of a guideline with the replacement (applied when the chairman approves).',
        parameters: { guideline_id: { type: 'string', required: true }, replacement: { type: 'string', required: true, description: 'Which guideline or practice replaces it, or why none is needed.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!self.current(args.guideline_id)) return `guideline ${args.guideline_id} not found`
          runctx.patch(self.store, run.id, { proposed_retirement: { guideline_id: args.guideline_id, replacement: args.replacement, by: actor } })
          return `retirement of ${args.guideline_id} recorded; applied when the gate approves`
        },
      }),
    ]
  }

  applyGuidelineEffect = (run: ProcessRun, decidedBy: string): void => {
    this.core.meetings?.settleDeltas(run.id, 'applied', decidedBy)
    const p = run.run_context.proposed_guideline as { guideline_id: string; version: string; title: string; body_md: string; applies_to: Guideline['applies_to']; change_summary: string; on_demand?: boolean; by: string } | undefined
    if (!p) throw new ProcessError(`run ${run.id} approved without a proposed guideline (call companai_propose_guideline)`, 'BAD_STATE')
    this.put({ ...p, source: 'process', created_by: p.by, change_summary: `${p.change_summary} (approved by ${decidedBy})`, run_id: run.id })
  }
  retireGuidelineEffect = (run: ProcessRun, decidedBy: string): void => {
    const p = run.run_context.proposed_retirement as { guideline_id: string; replacement: string; by: string } | undefined
    if (!p) throw new ProcessError(`run ${run.id} approved without a proposed retirement`, 'BAD_STATE')
    this.retire(p.guideline_id, decidedBy, `${p.replacement} (requested by ${p.by})`, run.id)
  }
}
