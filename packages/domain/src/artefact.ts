/** Artefacts — human-readable outputs with full provenance. The only way findings enter the system. */
import { z } from 'zod'
import { shortHash } from './ids.ts'

export const ArtefactKind = z.enum(['text', 'markdown', 'html', 'image', 'table', 'mermaid', 'json', 'video', 'diff'])
export type ArtefactKind = z.infer<typeof ArtefactKind>

export const ParticipantSnapshot = z.object({
  instance_id: z.string(),
  role: z.string(),
  project_id: z.string().optional(),
  character_id: z.string().optional(),
  display_name: z.string().optional(),
  persona_version: z.string().optional(),
  guideline_hash: z.string().optional(),
  seniority: z.number().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  /** Harness session id if this participant acted through an agent session. */
  session_id: z.string().optional(),
  contribution: z.string().optional(),
})
export type ParticipantSnapshot = z.infer<typeof ParticipantSnapshot>

export const Artefact = z.object({
  id: z.string(),
  process_id: z.string(),
  process_version: z.string().optional(),
  stage_id: z.string(),
  step_id: z.string().optional(),
  run_id: z.string().optional(),
  meeting_id: z.string().optional(),
  project_id: z.string().optional(),
  kind: ArtefactKind,
  /** What this artefact *is* (`legal-clearance`, `feasibility-memo`), as opposed to `kind`, which is the format it is written in. */
  artefact_type: z.string().optional(),
  title: z.string(),
  content: z.string(),
  content_hash: z.string(),
  created_by: z.string(),
  /** Harness session id of the producing agent — replay the exact prompt from the session log. */
  agent_session_id: z.string().optional(),
  participants: z.array(ParticipantSnapshot).default([]),
  lineage: z.array(z.string()).default([]),
  cost_usd: z.number().optional(),
  tags: z.array(z.string()).default([]),
  file_path: z.string().optional(),
  /** How often this artefact was revised in place (a Pre-read gains one per prep round). 0 = published once. */
  revision: z.number().int().default(0),
  updated_at: z.number().optional(),
  created_at: z.number(),
})
export type Artefact = z.infer<typeof Artefact>

export function artefactContentHash(content: string): string {
  return shortHash(content, 16)
}

/**
 * What a stage is offering, as content. Title and content hash of every deliverable, ordered so that publishing the
 * same set in another order reads as the same offer. Salvage notes are left out: they name the attempt that wrote
 * them, so including them would make every rework look like a change.
 *
 * Used to tell a rework that changed something from one that handed the gate back exactly what it refused.
 */
export function stageFingerprint(artefacts: Pick<Artefact, 'title' | 'artefact_type' | 'content_hash' | 'step_id' | 'tags'>[]): string {
  const parts = artefacts
    .filter(a => a.step_id !== 'salvage' && !a.tags.includes('salvage'))
    .map(a => `${deliverableKey(a)}:${a.content_hash}`)
    .sort()
  return parts.length ? shortHash(parts.join('|'), 16) : ''
}

export const ARTEFACT_EXT: Record<ArtefactKind, string> = {
  text: 'txt', markdown: 'md', html: 'html', image: 'png.b64', table: 'md', mermaid: 'mmd', json: 'json', video: 'json', diff: 'diff',
}

export function artefactSlice(a: Artefact, max = 240): string {
  const preview = a.content.slice(0, max).replace(/\s+/g, ' ')
  const cost = a.cost_usd !== undefined ? ` $${a.cost_usd.toFixed(4)}` : ''
  return `[${a.kind}] ${a.title} by ${a.created_by}${cost} — ${preview}${a.content.length > max ? '…' : ''} (hash ${a.content_hash})`
}

/** Render the artefact bundle management reads at a gate. */
export function renderArtefactPack(stageId: string, artefacts: Artefact[], maxArtefacts = 12, maxChars = 6000): string {
  if (artefacts.length === 0) return '*No artefacts attached — the gate requires evidence before it can be proposed.*'
  const lines = [`# Artefact pack — \`${stageId}\` (${artefacts.length} item${artefacts.length === 1 ? '' : 's'})`, '']
  for (const a of artefacts.slice(0, maxArtefacts)) {
    const who = a.participants.length ? a.participants.map(p => p.instance_id).join(', ') : a.created_by
    lines.push(`## ${a.title} \`[${a.kind}]\` by \`${who}\`${a.process_version ? ` v${a.process_version}` : ''}${a.cost_usd !== undefined ? ` • $${a.cost_usd.toFixed(4)}` : ''}`)
    lines.push(`*hash \`${a.content_hash}\` • lineage ${a.lineage.length ? a.lineage.join(', ') : 'root'}${a.agent_session_id ? ` • session \`${a.agent_session_id}\`` : ''}*`, '')
    if (a.kind === 'image') lines.push(`*(image, ${a.content.length} bytes base64)*`)
    else lines.push(a.content.length > maxChars ? `${a.content.slice(0, maxChars)}\n\n*… truncated (${a.content.length} chars total)*` : a.content)
    lines.push('', '---', '')
  }
  if (artefacts.length > maxArtefacts) lines.push(`*… ${artefacts.length - maxArtefacts} more artefact(s) omitted from the pack*`)
  return lines.join('\n')
}

export function tableMarkdown(headers: string[], rows: (string | number)[][]): string {
  return [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.map(String).join(' | ')} |`)].join('\n')
}

/**
 * Deliverables republished by a rework keep their title but agents like to append "(rework 3)", "(v2)", "— updated":
 * one key per deliverable, case-insensitive, without such suffixes.
 */
/**
 * What a deliverable *is*, across every revision of it: its `Artefact type` where it has one, its title
 * otherwise.
 *
 * The title is a poor identity and a real run proved it. A stage was blocked 23 times, and each rework published
 * under a fresh name — "Re-issued closing table (rework 1)", "(rework 2)", "Design (rework 1, closing): claim
 * surface corrected" — so 52 artefacts carried 52 identities. Nothing could be frozen because nothing could be
 * recognised as the same thing twice, and `artefactTitleKey` could not help: it strips a trailing "— rework 2",
 * not a parenthetical in the middle of a sentence.
 *
 * A type is declared by the step that owes it, so it does not drift with prose.
 */
export function deliverableKey(a: { artefact_type?: string | undefined; title: string }): string {
  return a.artefact_type?.trim() || artefactTitleKey(a.title)
}

/**
 * A suffix that says "a variant of" rather than "a different thing": `-rework`, `-rework-2`, `-v2`, `-final`,
 * `-revised`, `-updated`, `-new`, alone or stacked. Anchored at the end of a slug, never in the middle: `v2-analysis`
 * is its own type, and `metrics` is not a variant of `metrics-table`. A bare number is not a variant: `experiment-1`
 * and `experiment-2` are two deliverables a process may well declare, and folding them would freeze the second
 * when the first is accepted.
 */
export const DELIVERABLE_VARIANT_SUFFIX = /(?:-(?:rework(?:-\d+)?|v\d+|final|revised|updated|new))+$/

/** A key as a slug: lower case, runs of anything but letters and digits as one hyphen. */
export function deliverableSlug(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

/**
 * What type a deliverable key names once spelling and variant suffixes are set aside.
 *
 * `deliverableKey` says which artefacts are one deliverable; this says which *keys* are. A jury's `accept` names
 * a type as "Implementation note", the step declared `implementation-note`, and on the box a persona whose
 * `implementation-note` was frozen published an `implementation-note-rework` and the freeze did not apply (issue
 * #25): the key was one edit away from the frozen one and nothing read them as the same. A key's family is the
 * key slugged and stripped of what only says "again".
 */
export function deliverableFamily(key: string): string {
  const slug = deliverableSlug(key)
  const stripped = slug.replace(DELIVERABLE_VARIANT_SUFFIX, '')
  return stripped || slug
}

/** Whether two deliverable keys name the same type: see `deliverableFamily`. */
export function sameDeliverable(a: string, b: string): boolean {
  return deliverableFamily(a) === deliverableFamily(b)
}

export function artefactTitleKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s*[(\[][^)\]]*[)\]]\s*$/, '').replace(/\s*[—–-]\s*(updated|revised|final|v\d+|rework\s*\d*)\s*$/i, '').replace(/\s+/g, ' ').trim()
}
