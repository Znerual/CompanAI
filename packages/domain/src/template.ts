/**
 * Templates — the third leg of consistency next to processes (what/when/who) and guidelines (how to decide).
 * A template says what a deliverable looks like. Company templates are seeded from `templates/*.md` and changed by
 * the secretary through `template-change` (management + chairman jury); a project adapts one through
 * `project-template-change` (its management jury). Resolution: the project's adaptation wins over the company version.
 */
import { z } from 'zod'
import { sha256 } from './ids.ts'

export const TemplateAppliesTo = z.object({
  artefact_kinds: z.array(z.string()).default([]),
  processes: z.array(z.string()).default([]),
  stages: z.array(z.string()).default([]),
  steps: z.array(z.string()).default([]),
})
export type TemplateAppliesTo = z.infer<typeof TemplateAppliesTo>

export const Template = z.object({
  /** `<template_id>@<scope>@<version>` where scope is `company` or the project id. */
  id: z.string(),
  template_id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'template ids are slugs'),
  scope: z.enum(['company', 'project']),
  project_id: z.string().optional(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'semver'),
  title: z.string().min(1),
  /** Artefact kind the template is written for (markdown, table, json, yaml, mermaid, file). */
  kind: z.string().default('markdown'),
  purpose: z.string().default(''),
  body_md: z.string(),
  applies_to: TemplateAppliesTo.default(() => ({ artefact_kinds: [], processes: [], stages: [], steps: [] })),
  /** For project adaptations: the company version it was derived from. */
  parent_id: z.string().optional(),
  current: z.boolean(),
  status: z.enum(['active', 'retired']).default('active'),
  source: z.enum(['file', 'process', 'human']).default('file'),
  change_summary: z.string().default(''),
  created_by: z.string().default('system'),
  run_id: z.string().optional(),
  source_path: z.string().optional(),
  content_hash: z.string(),
  created_at: z.number(),
})
export type Template = z.infer<typeof Template>

export function templateRecordId(templateId: string, scope: string, version: string): string { return `${templateId}@${scope}@${version}` }
export function templateContentHash(t: Pick<Template, 'template_id' | 'version' | 'title' | 'body_md' | 'applies_to' | 'kind'>): string {
  return sha256(JSON.stringify({ id: t.template_id, v: t.version, t: t.title, k: t.kind, b: t.body_md, a: t.applies_to })).slice(0, 16)
}

/** Does a template apply to this step? Empty lists mean "all". Artefact kind is matched when given. */
export function templateApplies(t: Template, ctx: { process_id?: string; stage_id?: string; step_id?: string; artefact_kind?: string }): boolean {
  const a = t.applies_to
  if (a.processes.length && (!ctx.process_id || !a.processes.includes(ctx.process_id))) return false
  if (a.stages.length && (!ctx.stage_id || !a.stages.includes(ctx.stage_id))) return false
  if (a.steps.length && (!ctx.step_id || !a.steps.includes(ctx.step_id))) return false
  if (ctx.artefact_kind && a.artefact_kinds.length && !a.artefact_kinds.includes(ctx.artefact_kind)) return false
  return true
}

export function parseTemplateFile(text: string, fallbackId: string): { template_id: string; version: string; title: string; kind: string; purpose: string; body_md: string; applies_to: TemplateAppliesTo } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  const meta: Record<string, unknown> = {}
  let body = text
  if (m) {
    body = m[2]!
    for (const line of m[1]!.split('\n')) {
      const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim())
      if (!kv) continue
      const v = kv[2]!.trim()
      meta[kv[1]!] = v.startsWith('[') ? v.slice(1, -1).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean) : v.replace(/^['"]|['"]$/g, '')
    }
  }
  const arr = (k: string) => Array.isArray(meta[k]) ? (meta[k] as string[]) : typeof meta[k] === 'string' && meta[k] ? [meta[k] as string] : []
  return {
    template_id: typeof meta.id === 'string' && meta.id ? meta.id : fallbackId,
    version: typeof meta.version === 'string' && /^\d+\.\d+\.\d+$/.test(meta.version) ? meta.version : '1.0.0',
    title: typeof meta.title === 'string' && meta.title ? meta.title : (/^#\s+(.+)$/m.exec(body)?.[1] ?? fallbackId),
    kind: typeof meta.kind === 'string' && meta.kind ? meta.kind : 'markdown',
    purpose: typeof meta.purpose === 'string' ? meta.purpose : '',
    body_md: body.trim(),
    applies_to: { artefact_kinds: arr('artefact_kinds'), processes: arr('processes'), stages: arr('stages'), steps: arr('steps') },
  }
}

export function renderTemplate(t: Template, maxChars = 6000): string {
  return `### ${t.title} (\`${t.template_id}\` v${t.version}, ${t.scope === 'project' ? `adapted for ${t.project_id}` : 'company'})\n${t.purpose ? `_${t.purpose}_\n` : ''}\n\`\`\`${t.kind === 'markdown' ? 'markdown' : t.kind}\n${t.body_md.trim().slice(0, maxChars)}\n\`\`\``
}
