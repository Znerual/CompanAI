/**
 * Guidelines — versioned company doctrine. A guideline is a record (id, semver version, title, body, where it applies);
 * the `guidelines/*.md` files with YAML front matter seed the first versions, later versions come out of the
 * `guideline-change` process (management gate) and retirements out of `guideline-retire` (chairman gate).
 * Prompts receive only the guidelines that apply to the role, process and stage at hand, plus those a process or
 * stage references explicitly — every guideline costs tokens on every call.
 */
import { z } from 'zod'
import { sha256 } from './ids.ts'

export const GuidelineAppliesTo = z.object({
  /** Empty = every role. */
  roles: z.array(z.string()).default([]),
  /** Empty = every process. */
  processes: z.array(z.string()).default([]),
  /** Empty = every stage (of the matching processes). */
  stages: z.array(z.string()).default([]),
})
export type GuidelineAppliesTo = z.infer<typeof GuidelineAppliesTo>

export const Guideline = z.object({
  /** `<id>@<version>` — one record per version. */
  id: z.string(),
  guideline_id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'guideline ids are slugs'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, 'semver'),
  title: z.string().min(1),
  body_md: z.string(),
  applies_to: GuidelineAppliesTo.default(() => ({ roles: [], processes: [], stages: [] })),
  tags: z.array(z.string()).default([]),
  /** Not injected into prompts by scope; listed as readable on demand (companai_read_guideline). */
  on_demand: z.boolean().default(false),
  /** The version currently in force for this guideline id. */
  current: z.boolean(),
  status: z.enum(['active', 'retired']).default('active'),
  source: z.enum(['file', 'process', 'meeting', 'human']).default('file'),
  change_summary: z.string().default(''),
  created_by: z.string().default('system'),
  run_id: z.string().optional(),
  source_path: z.string().optional(),
  content_hash: z.string(),
  created_at: z.number(),
})
export type Guideline = z.infer<typeof Guideline>

export function guidelineRecordId(guidelineId: string, version: string): string { return `${guidelineId}@${version}` }
export function guidelineContentHash(g: Pick<Guideline, 'guideline_id' | 'version' | 'title' | 'body_md' | 'applies_to'>): string {
  return sha256(JSON.stringify({ id: g.guideline_id, v: g.version, t: g.title, b: g.body_md, a: g.applies_to })).slice(0, 16)
}

/** Does a guideline apply to this role / process / stage? Empty lists mean "all". */
export function guidelineApplies(g: Guideline, ctx: { role?: string; process_id?: string; stage_id?: string }): boolean {
  if (g.on_demand) return false
  const a = g.applies_to
  if (a.roles.length && (!ctx.role || !a.roles.includes(ctx.role))) return false
  if (a.processes.length && (!ctx.process_id || !a.processes.includes(ctx.process_id))) return false
  if (a.stages.length && (!ctx.stage_id || !a.stages.includes(ctx.stage_id))) return false
  return true
}

/** Parse a `guidelines/*.md` file: YAML-ish front matter (id, version, title, applies_to, tags) + markdown body. */
export function parseGuidelineFile(text: string, fallbackId: string): { guideline_id: string; version: string; title: string; body_md: string; applies_to: GuidelineAppliesTo; tags: string[]; on_demand: boolean } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  const meta: Record<string, unknown> = {}
  let body = text
  if (m) {
    body = m[2]!
    for (const line of m[1]!.split('\n')) {
      const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim())
      if (!kv) continue
      const [, k, raw] = kv
      const v = raw!.trim()
      if (v.startsWith('[')) meta[k!] = v.slice(1, -1).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      else meta[k!] = v.replace(/^['"]|['"]$/g, '')
    }
  }
  const title = typeof meta.title === 'string' && meta.title ? meta.title : (/^#\s+(.+)$/m.exec(body)?.[1] ?? fallbackId)
  const arr = (k: string) => Array.isArray(meta[k]) ? (meta[k] as string[]) : typeof meta[k] === 'string' && meta[k] ? [meta[k] as string] : []
  return {
    guideline_id: typeof meta.id === 'string' && meta.id ? meta.id : fallbackId,
    version: typeof meta.version === 'string' && /^\d+\.\d+\.\d+$/.test(meta.version) ? meta.version : '1.0.0',
    title, body_md: body.trim(),
    applies_to: { roles: arr('roles'), processes: arr('processes'), stages: arr('stages') },
    tags: arr('tags'),
    on_demand: meta.on_demand === 'true' || meta.on_demand === 'yes',
  }
}

/** Prompt rendering: title, id and version so agents can cite the exact rule they follow. */
export function renderGuideline(g: Guideline, maxChars = 4000): string {
  return `### ${g.title} (\`${g.guideline_id}\` v${g.version})\n${guidelineBody(g, maxChars)}`
}

/**
 * A guideline's text without its own title line. The file starts with `# Artefact standards`, the prompt already
 * names it above, and the model was reading the same heading three times — once from the prompt, once from the
 * renderer, once from the file.
 */
export function guidelineBody(g: Guideline, maxChars = 4000): string {
  return g.body_md.trim().replace(/^#{1,6}\s+[^\n]*\n+/, '').trim().slice(0, maxChars)
}
