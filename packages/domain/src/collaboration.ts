/**
 * Collaboration — how the personas of a project talk to each other.
 *
 * A project has one active message topology: a set of channels, each with members. A persona may message another
 * only when both share a channel; anything else is blocked and audited. The topology is proposed by the management
 * persona when the project starts and changes only through a change request that the management and the budget
 * persona both approve (the human may override either way). Every message, request, vote and worker is a record here
 * and an audit event, so the whole collaboration is reconstructible.
 */
import { z } from 'zod'

export const ChannelKind = z.enum(['pair', 'group', 'report', 'broadcast'])
export type ChannelKind = z.infer<typeof ChannelKind>

export const Channel = z.object({
  id: z.string(),
  name: z.string(),
  kind: ChannelKind,
  /** Persona instance ids (`role:project:character`), or `human`. */
  members: z.array(z.string()).min(1),
  purpose: z.string().default(''),
  /** True when a member belongs to another project — allowed, but the exception. */
  cross_project: z.boolean().default(false),
})
export type Channel = z.infer<typeof Channel>

export const Topology = z.object({
  id: z.string(),
  project_id: z.string(),
  version: z.number().int().min(1),
  channels: z.array(Channel),
  rationale: z.string().default(''),
  /** management persona, change request id, or human. */
  created_by: z.string(),
  source: z.enum(['proposed', 'fallback', 'change_request', 'human']),
  active: z.boolean(),
  created_at: z.number(),
})
export type Topology = z.infer<typeof Topology>

export const MessageKind = z.enum(['info', 'finding', 'request', 'answer', 'handoff'])
export type MessageKind = z.infer<typeof MessageKind>

export const Message = z.object({
  id: z.string(),
  project_id: z.string(),
  channel_id: z.string(),
  from: z.string(),
  /** Optional direct addressee inside the channel. */
  to: z.string().optional(),
  kind: MessageKind,
  text: z.string(),
  artefact_ids: z.array(z.string()).default([]),
  in_reply_to: z.string().optional(),
  run_id: z.string().optional(),
  stage_id: z.string().optional(),
  step_run_id: z.string().optional(),
  /** Actors that have seen this message (delivered into a prompt or read with the tool). */
  read_by: z.array(z.string()).default([]),
  created_at: z.number(),
})
export type Message = z.infer<typeof Message>

export const Vote = z.object({ outcome: z.enum(['approved', 'rejected']), reason: z.string(), by: z.string(), at: z.number() })
export type Vote = z.infer<typeof Vote>

export const TopologyChangeRequest = z.object({
  id: z.string(),
  project_id: z.string(),
  base_version: z.number().int(),
  requested_by: z.string(),
  rationale: z.string(),
  channels: z.array(Channel),
  status: z.enum(['pending', 'approved', 'rejected', 'applied']),
  /** One vote per gate role (management, budget). */
  votes: z.record(z.string(), Vote).default({}),
  decided_by: z.string().optional(),
  decision_reason: z.string().optional(),
  applied_version: z.number().int().optional(),
  run_id: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type TopologyChangeRequest = z.infer<typeof TopologyChangeRequest>

/** Roles whose approval a topology change needs. */
export const TOPOLOGY_GATE_ROLES = ['management', 'budget'] as const

export function channelsFor(t: Topology, actor: string): Channel[] { return t.channels.filter(c => c.members.includes(actor)) }

/**
 * Channel through which `from` may reach `to`: a pair first, then the smallest shared group. Broadcast channels do
 * not carry directed messages (they are for announcements posted by channel id), except towards the human.
 */
export function routeBetween(t: Topology, from: string, to: string): Channel | undefined {
  const shared = t.channels.filter(c => c.members.includes(from) && c.members.includes(to) && (c.kind !== 'broadcast' || to === 'human' || from === 'human'))
  return shared.sort((a, b) => (a.kind === 'pair' ? 0 : 1) - (b.kind === 'pair' ? 0 : 1) || a.members.length - b.members.length)[0]
}

/** Everyone `actor` can address directly (broadcast members only count for the human). */
export function reachable(t: Topology, actor: string): string[] {
  return [...new Set(channelsFor(t, actor).flatMap(c => c.kind === 'broadcast' ? c.members.filter(m => m === 'human' || actor === 'human') : c.members))].filter(m => m !== actor)
}

/** Deterministic default: everyone reports to management, one working group per project, human broadcast. */
export function fallbackTopology(members: string[], management: string | undefined): Channel[] {
  const chans: Channel[] = []
  const workers = members.filter(m => m !== management && m !== 'human')
  if (management) for (const w of workers) chans.push({ id: `report-${slug(w)}`, name: `${shortName(w)} → management`, kind: 'report', members: [w, management], purpose: 'progress, blockers, escalation', cross_project: false })
  if (workers.length > 1) chans.push({ id: 'working-group', name: 'working group', kind: 'group', members: workers, purpose: 'findings and hand-overs between the specialists', cross_project: false })
  chans.push({ id: 'all-hands', name: 'all hands', kind: 'broadcast', members: [...new Set([...members, 'human'])], purpose: 'announcements to everyone including the human', cross_project: false })
  return chans
}

export function renderTopology(t: Topology): string {
  return t.channels.map(c => `- **${c.name}** (${c.kind}): ${c.members.map(shortName).join(', ')}${c.purpose ? ` — ${c.purpose}` : ''}`).join('\n')
}

export function shortName(actor: string): string {
  if (actor === 'human') return 'human'
  const [role, , character] = actor.split(':')
  return character && character !== 'default' ? `${character} (${role})` : role ?? actor
}
function slug(s: string): string { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }
