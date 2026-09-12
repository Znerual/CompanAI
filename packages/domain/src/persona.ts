/** Specialists — roles (shared doctrine) and persona instances (role × project × character). */
import { z } from 'zod'
import { shortHash } from './ids.ts'

/**
 * A Leitprojekt is the umbrella for work without a deliverable: strategic knowledge creation, basic research, keeping the
 * company's library in order. Its runs are ordinary finite runs (a piece of Leitprojekt work is done when its run is done;
 * repeating it later is a new run), it never waits for a project-start topology, and cost that belongs to no run and no
 * meeting is booked to the Leitprojekt flagged `default_booking` — the way unassignable hours go to a Leitprojekt on a timesheet.
 */
export const ProjectKind = z.enum(['delivery', 'leit'])
export type ProjectKind = z.infer<typeof ProjectKind>
export const ProjectCharter = z.object({
  mission: z.string().default(''),
  /** Standing questions the Leitprojekt keeps answering ("what do we already have on X?"). */
  standing_questions: z.array(z.string()).default([]),
  /** Directories the Leitprojekt may survey (absolute paths); the catalogue scanner refuses anything outside. */
  roots: z.array(z.string()).default([]),
})
export type ProjectCharter = z.infer<typeof ProjectCharter>

export const Project = z.object({
  id: z.string(),
  display_name: z.string(),
  description: z.string().optional(),
  kind: ProjectKind.default('delivery'),
  /**
   * What this project is for, in one paragraph. A project with a goal is one the company drives on its own: when
   * nothing is running, management picks the next process from what the goal still needs.
   */
  goal: z.string().optional(),
  /** false: the company does not drive this project on its own, whatever its goal says. */
  autonomy: z.boolean().optional(),
  charter: ProjectCharter.optional(),
  /** Leitprojekt: spend cap per calendar month (no deliverable bounds the spend, so the calendar does). */
  monthly_cap_usd: z.number().optional(),
  /** Exactly one Leitprojekt may carry this: ledger entries without run or meeting are booked to it. */
  default_booking: z.boolean().default(false),
  process_ids: z.array(z.string()).default([]),
  /** Absolute path of the project folder (`<projectsDir>/<id>--<slug>`), set when the project is created. */
  root_dir: z.string().optional(),
  /** Secretary's decision per company template at project start: inherit / adapted / not-needed. */
  template_review: z.record(z.string(), z.object({ action: z.string(), reason: z.string(), by: z.string(), at: z.number() })).default({}),
  created_by: z.string().default('human'),
  created_at: z.number(),
})
export type Project = z.infer<typeof Project>

export const RoleSpec = z.object({
  role: z.string(),
  display_name: z.string(),
  /** Persona markdown (from specialists_configs/<role>.md). */
  persona_md: z.string(),
  /** Global tool names this role may use (subset of the harness tool registry). */
  tools: z.array(z.string()).default([]),
  /** Preferred model route for this role, else the runtime default. */
  provider: z.string().optional(),
  model: z.string().optional(),
  /** `company`: one persistent persona across all projects (chairman, secretary, psychiatrist); `project` (default): one per project. */
  scope: z.enum(['project', 'company']).default('project'),
  /** What this role may do beyond its steps: `approve_writes`, `topology_core`, `form_review`, `final_authority` (see runtime ROLE_CAPABILITIES). */
  capabilities: z.array(z.string()).default([]),
  /** Model tier a fresh persona of this role starts on: `top`, `mid` (default) or a tier name. */
  default_tier: z.string().optional(),
  /** Role that decides this role's model promotions (default management). */
  model_change_decider: z.string().optional(),
})
export type RoleSpec = z.infer<typeof RoleSpec>

export const PersonaInstance = z.object({
  id: z.string(),
  role: z.string(),
  project_id: z.string(),
  character_id: z.string(),
  display_name: z.string(),
  seniority: z.number().int().min(1).max(5).default(1),
  persona_version: z.string(),
  guideline_hash: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
  /** Model tier name (see runtime config models.tiers) and how it was chosen. */
  tier: z.string().optional(),
  tier_source: z.enum(['default', 'staffing', 'human', 'promotion', 'demotion']).default('default'),
  /** Character-specific flavour appended to the role persona. */
  character_md: z.string().optional(),
  memory_count: z.number().int().default(0),
  created_by: z.string().default('human'),
  created_at: z.number(),
})
export type PersonaInstance = z.infer<typeof PersonaInstance>

export function personaId(role: string, projectId: string, characterId: string): string {
  return `${role}:${projectId}:${characterId}`
}

/** Whether an actor reference is a person rather than a persona: `human`, or `human:alice`. */
export function isHumanActor(ref: string): boolean {
  return parseActorRef(ref).kind === 'human'
}

export function parseActorRef(ref: string): { role: string; project_id?: string; character_id?: string; kind: 'human' | 'role' | 'instance' } {
  const parts = ref.split(':')
  if (parts[0] === 'human') return { role: 'human', kind: 'human', ...(parts[1] ? { character_id: parts[1] } : {}) }
  if (parts.length >= 3) return { role: parts[0]!, project_id: parts[1]!, character_id: parts.slice(2).join(':'), kind: 'instance' }
  return { role: parts[0]!, kind: 'role' }
}

export function personaVersion(role: string, personaText: string, guidelineHash: string, model?: string): string {
  return shortHash(`${role}|${personaText}|${guidelineHash}|${model ?? ''}`, 12)
}

export function guidelineHash(files: { name: string; text: string }[]): string {
  return shortHash(files.map(f => `${f.name}\n${f.text}`).sort().join('\n---\n'), 12)
}

export interface PromptParts {
  role: RoleSpec
  guidelines: { name: string; text: string }[]
  instance?: Pick<PersonaInstance, 'display_name' | 'character_md' | 'seniority' | 'project_id' | 'character_id'>
  /** Extra situational sections (stage card, meeting agenda, memory recall). */
  extra?: { title: string; text: string }[]
  brevity?: string
}

const SENIORITY_LABEL: Record<number, string> = { 1: 'junior', 2: 'mid-level', 3: 'senior', 4: 'principal', 5: 'staff/head' }

/** Assemble the persona system prompt: role doctrine → company guidelines → character → situational context. */
export function buildPersonaPrompt(parts: PromptParts): string {
  const out: string[] = [`# Role: ${parts.role.display_name} (\`${parts.role.role}\`)`, parts.role.persona_md.trim()]
  if (parts.instance) {
    const i = parts.instance
    out.push(`## You are ${i.display_name} (\`${i.character_id}\`), ${SENIORITY_LABEL[i.seniority] ?? 'level ' + i.seniority} ${parts.role.display_name} on project \`${i.project_id}\`.`)
    if (i.character_md) out.push(i.character_md.trim())
  }
  if (parts.guidelines.length) {
    out.push('## Company guidelines (binding)')
    for (const g of parts.guidelines) out.push(`### ${g.name}\n${g.text.trim().slice(0, 4000)}`)
  }
  out.push('## Operating rules',
    '- Every claim cites an artefact (title or hash), a paper, or a measurement. Never invent citations.',
    '- Findings enter the company only as artefacts published through the process tools. Text you do not publish is lost.',
    '- Stay in role. If a question is outside your domain, say which role should answer.',
    parts.brevity ?? '- Be precise and compact. Prefer tables and bullet lists over prose.')
  for (const e of parts.extra ?? []) out.push(`## ${e.title}\n${e.text.trim()}`)
  return out.join('\n\n')
}
