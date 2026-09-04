/**
 * Template engine — company templates seeded from `templates/*.md`, project adaptations, resolution per project,
 * prompt listing, and the tools of the `template-change` / `project-template-change` processes.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { TemplateAppliesTo, compareSemver, parseTemplateFile, renderTemplate, templateApplies, templateContentHash, templateRecordId, type ProcessRun, type Template } from '@companai/domain'
import type { Companai } from './core.ts'
import type { ProcessEngine } from './engine.ts'
import { ProcessError } from './engine.ts'

export class TemplateEngine {
  engine!: ProcessEngine
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }

  loadDir(dir: string): { loaded: string[]; skipped: string[] } {
    const loaded: string[] = [], skipped: string[] = []
    if (!existsSync(dir)) return { loaded, skipped }
    for (const f of readdirSync(dir).filter(x => x.endsWith('.md') && x.toLowerCase() !== 'readme.md').sort()) {
      const parsed = parseTemplateFile(readFileSync(join(dir, f), 'utf8'), basename(f, '.md').replace(/_/g, '-'))
      const current = this.current(parsed.template_id)
      if (current && compareSemver(parsed.version, current.version) <= 0) { skipped.push(`${parsed.template_id}@${parsed.version}`); continue }
      this.put({ ...parsed, scope: 'company', source: 'file', created_by: 'system', change_summary: current ? `file ${f} updated` : `seeded from ${f}`, source_path: join(dir, f) })
      loaded.push(`${parsed.template_id}@${parsed.version}`)
    }
    return { loaded, skipped }
  }

  /** Store a version (company or project scope) and make it the current one for that scope. */
  put(input: { template_id: string; version: string; title: string; kind?: string; purpose?: string; body_md: string; applies_to: Template['applies_to']; scope: 'company' | 'project'; project_id?: string; source: Template['source']; created_by: string; change_summary: string; run_id?: string; source_path?: string }): Template {
    if (input.scope === 'project' && !input.project_id) throw new ProcessError('a project template needs a project_id', 'BAD_REQUEST')
    const scopeKey = input.scope === 'company' ? 'company' : input.project_id!
    const applies = TemplateAppliesTo.parse(input.applies_to)
    const { t, prev } = this.store.transaction(() => {
      const prev = this.current(input.template_id, input.scope === 'project' ? input.project_id : undefined, true)
      if (prev && compareSemver(input.version, prev.version) <= 0) throw new ProcessError(`template ${input.template_id} (${scopeKey}) version ${input.version} must be higher than ${prev.version}`, 'BAD_REQUEST')
      const parent = input.scope === 'project' ? this.current(input.template_id) : undefined
      const t: Template = {
        id: templateRecordId(input.template_id, scopeKey, input.version), template_id: input.template_id, scope: input.scope, version: input.version, title: input.title, kind: input.kind ?? parent?.kind ?? 'markdown', purpose: input.purpose ?? parent?.purpose ?? '', body_md: input.body_md, applies_to: applies,
        current: true, status: 'active', source: input.source, change_summary: input.change_summary, created_by: input.created_by, created_at: Date.now(),
        content_hash: templateContentHash({ template_id: input.template_id, version: input.version, title: input.title, body_md: input.body_md, applies_to: applies, kind: input.kind ?? parent?.kind ?? 'markdown' }),
        ...(input.project_id ? { project_id: input.project_id } : {}), ...(parent ? { parent_id: parent.id } : {}), ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.source_path ? { source_path: input.source_path } : {}),
      }
      if (prev) this.store.templates.put({ ...prev, current: false })
      this.store.templates.put(t)
      return { t, prev }
    })
    this.core.record(prev ? 'template/updated' : 'template/created', input.created_by, { template_id: t.template_id, scope: t.scope, project_id: t.project_id ?? null, version: t.version, previous_version: prev?.version ?? null, title: t.title, applies_to: t.applies_to, parent_id: t.parent_id ?? null, change_summary: t.change_summary, content_hash: t.content_hash, run_id: input.run_id ?? null }, { kind: 'template', id: t.template_id })
    return t
  }

  retire(templateId: string, by: string, reason: string, projectId?: string, runId?: string): Template[] {
    const rows = this.store.templates.list({ template_id: templateId, scope_key: projectId ?? 'company' })
    if (!rows.length) throw new ProcessError(`template ${templateId} (${projectId ?? 'company'}) not found`, 'NOT_FOUND')
    const out = rows.map(v => this.store.templates.put({ ...v, status: 'retired', current: false }))
    this.core.record('template/retired', by, { template_id: templateId, scope: projectId ? 'project' : 'company', project_id: projectId ?? null, versions: rows.map(v => v.version), reason, run_id: runId ?? null }, { kind: 'template', id: templateId })
    return out
  }

  /** Current version in a scope; `strictScope` = do not fall back from project to company. */
  current(templateId: string, projectId?: string, strictScope = false): Template | undefined {
    if (projectId) {
      const p = this.store.templates.list({ template_id: templateId, scope_key: projectId, current: 1, status: 'active' })[0]
      if (p || strictScope) return p
    }
    return this.store.templates.list({ template_id: templateId, scope_key: 'company', current: 1, status: 'active' })[0]
  }
  versions(templateId: string, projectId?: string): Template[] { return this.store.templates.list({ template_id: templateId, scope_key: projectId ?? 'company' }).sort((a, b) => compareSemver(a.version, b.version)) }
  /** Active templates as a project sees them: company set with project adaptations substituted. */
  resolved(projectId?: string): Template[] {
    const company = this.store.templates.list({ scope_key: 'company', current: 1, status: 'active' })
    if (!projectId) return company.sort((a, b) => a.template_id.localeCompare(b.template_id))
    const mine = this.store.templates.list({ scope_key: projectId, current: 1, status: 'active' })
    const ids = new Set(mine.map(t => t.template_id))
    return [...mine, ...company.filter(t => !ids.has(t.template_id))].sort((a, b) => a.template_id.localeCompare(b.template_id))
  }
  listAll(): Template[] { return this.store.templates.list({}).sort((a, b) => a.template_id.localeCompare(b.template_id) || (a.project_id ?? '').localeCompare(b.project_id ?? '') || compareSemver(a.version, b.version)) }

  /** Templates for a step (resolved for the project) and the prompt section listing them. */
  forStep(ctx: { project_id?: string; process_id?: string; stage_id?: string; step_id?: string }): Template[] {
    return this.resolved(ctx.project_id).filter(t => templateApplies(t, ctx))
  }
  promptSection(ctx: { project_id?: string; process_id?: string; stage_id?: string; step_id?: string }): string {
    const ts = this.forStep(ctx)
    if (!ts.length) return ''
    const specific = ts.filter(t => t.applies_to.processes.length || t.applies_to.stages.length || t.applies_to.steps.length)
    const general = ts.filter(t => !specific.includes(t))
    return ['## Templates for this step (read in full with companai_read_template; name the template you followed in companai_publish_artefact)',
      ...specific.map(t => `- \`${t.template_id}\` v${t.version}${t.scope === 'project' ? ' (project adaptation)' : ''} — ${t.title}${t.purpose ? `: ${t.purpose}` : ''}`),
      ...general.map(t => `- \`${t.template_id}\` v${t.version}${t.scope === 'project' ? ' (project adaptation)' : ''} — ${t.title} (general${t.applies_to.artefact_kinds.length ? `, for ${t.applies_to.artefact_kinds.join('/')}` : ''})`),
      'Deviate only with a stated reason (guideline template-deviation).'].join('\n')
  }

  /** Read/list tools for every step and jury agent. */
  readTools(projectId?: string): ToolDefinition[] {
    const self = this
    return [
      defineTool({
        name: 'companai_read_template',
        description: 'Read a template in full (the project adaptation if one exists, else the company version).',
        parameters: { template_id: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) { const t = self.current(args.template_id, projectId); return t ? renderTemplate(t, 20000) : `template ${args.template_id} not found; existing: ${self.resolved(projectId).map(x => x.template_id).join(', ')}` },
      }),
      defineTool({
        name: 'companai_list_templates',
        description: 'List the templates that exist (as this project sees them) with scope and purpose.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() { return self.resolved(projectId).map(t => `- ${t.template_id} v${t.version} [${t.kind}${t.scope === 'project' ? ', project adaptation' : ''}] ${t.title}${t.purpose ? ` — ${t.purpose}` : ''}${t.applies_to.processes.length ? ` (processes: ${t.applies_to.processes.join(', ')})` : ''}`).join('\n') || 'no templates' },
      }),
    ]
  }

  // -- processes ---------------------------------------------------------------------------------
  requestChange(input: { template_id?: string; project_id?: string; requested_by: string; rationale: string; change: string }): ProcessRun {
    const scope = input.project_id ? 'project' : 'company'
    const current = input.template_id ? this.current(input.template_id, input.project_id) : undefined
    const brief = [`# Template ${scope === 'project' ? `adaptation for project \`${input.project_id}\`` : 'change'}${input.template_id ? `: \`${input.template_id}\`${current ? ` (current ${current.scope === 'project' ? 'project' : 'company'} v${current.version})` : ' (new)'}` : ' (new template)'}`, '',
      `**Requested by:** ${input.requested_by}`, `**Rationale:** ${input.rationale}`, '', '## Requested change', input.change, '',
      current ? `Read the current text with companai_read_template("${current.template_id}") and submit the complete new version with companai_propose_template${scope === 'project' ? ' (scope project; version higher than the current project adaptation if one exists, else 1.0.0)' : ` (version higher than ${current.version})`}.` : 'Submit the complete template with companai_propose_template (version 1.0.0).',
      '', `Existing templates: ${this.resolved(input.project_id).map(t => t.template_id).join(', ')}.`].join('\n')
    const run = this.engine.createRun({ process_id: this.engine.companyProcessId(scope === 'project' ? 'project_template_change' : 'template_change'), initiator: input.requested_by, ...(input.project_id ? { project_id: input.project_id } : {}), run_context: { topic: brief, template_id: input.template_id ?? null, scope, target_project_id: input.project_id ?? null } })
    this.core.record('template/change-requested', input.requested_by, { run_id: run.id, template_id: input.template_id ?? null, scope, project_id: input.project_id ?? null, rationale: input.rationale, change: input.change }, { kind: 'run', id: run.id })
    return run
  }

  /** Drafting tools of the template processes. */
  tools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const scope = (run.run_context.scope as 'company' | 'project' | undefined) ?? (this.engine.runHasRole(run, 'project_template_change') ? 'project' : 'company')
    const projectId = scope === 'project' ? (run.run_context.target_project_id as string | null) ?? run.project_id : undefined
    return [
      defineTool({
        name: 'companai_propose_template',
        description: `Submit the complete template version this run proposes (${scope === 'project' ? `project adaptation for ${projectId}` : 'company-wide'}); stored when the gate approves. Set retire=true to retire instead.`,
        parameters: {
          template_id: { type: 'string', required: true }, version: { type: 'string', required: true, description: 'semver' }, title: { type: 'string', required: true },
          kind: { type: 'string', description: 'markdown (default), table, json, yaml, mermaid, file' }, purpose: { type: 'string' }, body_md: { type: 'string', required: true, description: 'The template text with <placeholders>.' },
          artefact_kinds: { type: 'array', items: { type: 'string' } }, processes: { type: 'array', items: { type: 'string' } }, stages: { type: 'array', items: { type: 'string' } }, steps: { type: 'array', items: { type: 'string' } },
          change_summary: { type: 'string', required: true }, retire: { type: 'boolean' },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!/^[a-z0-9][a-z0-9_-]*$/.test(args.template_id)) return 'not accepted: template_id must be a slug'
          if (!/^\d+\.\d+\.\d+$/.test(args.version)) return 'not accepted: version must be semver'
          const target = run.run_context.template_id as string | null | undefined
          if (target && target !== args.template_id) return `not accepted: this run changes ${target}`
          const cur = self.current(args.template_id, projectId, scope === 'project')
          if (cur && !args.retire && compareSemver(args.version, cur.version) <= 0) return `not accepted: version must be higher than the current ${cur.version}`
          const proposed = { template_id: args.template_id, version: args.version, title: args.title, kind: args.kind ?? cur?.kind ?? 'markdown', purpose: args.purpose ?? cur?.purpose ?? '', body_md: args.body_md, applies_to: { artefact_kinds: args.artefact_kinds ?? cur?.applies_to.artefact_kinds ?? [], processes: args.processes ?? cur?.applies_to.processes ?? [], stages: args.stages ?? cur?.applies_to.stages ?? [], steps: args.steps ?? cur?.applies_to.steps ?? [] }, change_summary: args.change_summary, retire: Boolean(args.retire), scope, project_id: projectId ?? null, by: actor }
          self.store.runs.update(run.id, r => ({ ...r, run_context: { ...r.run_context, proposed_template: proposed } }))
          self.core.record('template/proposed', actor, { run_id: run.id, template_id: args.template_id, scope, project_id: projectId ?? null, version: args.version, retire: Boolean(args.retire), change_summary: args.change_summary, chars: args.body_md.length }, { kind: 'run', id: run.id })
          return `${args.retire ? 'retirement of' : 'template'} ${args.template_id}${args.retire ? '' : `@${args.version}`} recorded for ${scope === 'project' ? projectId : 'the company'}; applied when the gate approves`
        },
      }),
    ]
  }

  /** Company templates that matter for a project: those applying to any process the project runs (or general ones). */
  relevantFor(projectId: string): Template[] {
    const procs = new Set(this.store.runs.list({ project_id: projectId }).map(r => r.process_id))
    return this.resolved(projectId).filter(t => !t.applies_to.processes.length || t.applies_to.processes.some(pid => procs.has(pid)))
  }

  /** Project-start review: every relevant template is either inherited (with reason) or adapted. */
  reviewStatus(projectId: string): { ok: boolean; total: number; decided: number; missing: string[]; review: Record<string, { action: string; reason: string; by: string; at: number }> } {
    const project = this.core.specialists.ensureProject(projectId)
    const review = project.template_review
    const relevant = this.relevantFor(projectId)
    const missing = relevant.filter(t => !review[t.template_id] && t.scope !== 'project').map(t => t.template_id)
    return { ok: relevant.length > 0 && missing.length === 0, total: relevant.length, decided: relevant.length - missing.length, missing, review }
  }

  /** Tools for the secretary's step in project-start: the gate that follows is management's, so adaptations are written directly. */
  projectStartTools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const projectId = run.project_id ?? (run.run_context.project_id as string)
    return [
      defineTool({
        name: 'companai_set_project_template',
        description: 'Create or update this project\'s adaptation of a company template (or a project-only template). Applied at once; the management gate of this stage reviews it. Changes only what the project needs.',
        parameters: { template_id: { type: 'string', required: true }, version: { type: 'string', required: true, description: 'semver; 1.0.0 for the first adaptation' }, title: { type: 'string', required: true }, body_md: { type: 'string', required: true }, kind: { type: 'string' }, purpose: { type: 'string' }, artefact_kinds: { type: 'array', items: { type: 'string' } }, processes: { type: 'array', items: { type: 'string' } }, stages: { type: 'array', items: { type: 'string' } }, steps: { type: 'array', items: { type: 'string' } }, change_summary: { type: 'string', required: true, description: 'What differs from the company template and why.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          try {
            const parent = self.current(args.template_id)
            const t = self.put({ template_id: args.template_id, version: args.version, title: args.title, body_md: args.body_md, ...(args.kind ? { kind: args.kind } : {}), ...(args.purpose ? { purpose: args.purpose } : {}), applies_to: { artefact_kinds: args.artefact_kinds ?? parent?.applies_to.artefact_kinds ?? [], processes: args.processes ?? parent?.applies_to.processes ?? [], stages: args.stages ?? parent?.applies_to.stages ?? [], steps: args.steps ?? parent?.applies_to.steps ?? [] }, scope: 'project', project_id: projectId, source: 'process', created_by: actor, change_summary: `${args.change_summary} (project start, gate 1 reviews)`, run_id: run.id })
            self.recordReview(projectId, args.template_id, 'adapted', args.change_summary, actor)
            return `project template ${t.template_id}@${t.version} set for ${projectId}${parent ? ` (adapted from company v${parent.version})` : ' (project-only)'}`
          } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
      defineTool({
        name: 'companai_confirm_project_templates',
        description: 'Record your review of the company templates for this project: for each relevant template say inherit (used as-is, with a one-line reason) — adapted ones are recorded by companai_set_project_template. The first gate checks that every relevant template has a decision.',
        parameters: { decisions: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { template_id: { type: 'string', required: true }, action: { type: 'string', enum: ['inherit', 'adapted', 'not-needed'], required: true }, reason: { type: 'string', required: true } } } } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          for (const d of args.decisions as { template_id: string; action: string; reason: string }[]) self.recordReview(projectId, d.template_id, d.action, d.reason, actor)
          const st = self.reviewStatus(projectId)
          return `${st.decided}/${st.total} relevant templates decided${st.missing.length ? `; still undecided: ${st.missing.join(', ')}` : ' — complete'}`
        },
      }),
    ]
  }
  private recordReview(projectId: string, templateId: string, action: string, reason: string, by: string): void {
    const project = this.core.specialists.ensureProject(projectId)
    this.store.projects.put({ ...project, template_review: { ...project.template_review, [templateId]: { action, reason, by, at: Date.now() } } })
    this.core.record('template/project-reviewed', by, { project_id: projectId, template_id: templateId, action, reason }, { kind: 'project', id: projectId })
  }

  applyTemplateEffect = (run: ProcessRun, decidedBy: string): void => {
    const p = run.run_context.proposed_template as { template_id: string; version: string; title: string; kind: string; purpose: string; body_md: string; applies_to: Template['applies_to']; change_summary: string; retire: boolean; scope: 'company' | 'project'; project_id: string | null; by: string } | undefined
    if (!p) throw new ProcessError(`run ${run.id} approved without a proposed template (call companai_propose_template)`, 'BAD_STATE')
    if (p.retire) { this.retire(p.template_id, decidedBy, `${p.change_summary} (requested by ${p.by})`, p.project_id ?? undefined, run.id); return }
    this.put({ template_id: p.template_id, version: p.version, title: p.title, kind: p.kind, purpose: p.purpose, body_md: p.body_md, applies_to: p.applies_to, scope: p.scope, ...(p.project_id ? { project_id: p.project_id } : {}), source: 'process', created_by: p.by, change_summary: `${p.change_summary} (approved by ${decidedBy})`, run_id: run.id })
  }
}
