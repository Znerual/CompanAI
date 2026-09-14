/**
 * Operators — the people who sign in to the console.
 *
 * An Operator is not a `Persona`: personas are staffed on roles and do the work, an Operator watches it and decides
 * what `decided_by: human` reserves for a person. Who an Operator is comes from outside the company (ADR 0017); what
 * the company keeps is an id of its own that nothing outside may rename (ADR 0018), because the decision and audit
 * chains are hashed and cannot be rewritten when a sign-in name changes.
 */
import { z } from 'zod'

/** What an Operator may change. `admin` is Endpoints, credentials, caps and Guidelines; every Operator decides Gates. */
export const OperatorLevel = z.enum(['member', 'admin'])
export type OperatorLevel = z.infer<typeof OperatorLevel>

/**
 * The id may not contain `:` — `parseActorRef` splits on it, so a colon would make a person parse as a persona
 * instance. It is minted once from the sign-in name and never derived again, so a rename leaves history intact.
 */
export const OPERATOR_ID_RE = /^[a-z0-9][a-z0-9_-]*$/

export const Operator = z.object({
  id: z.string().regex(OPERATOR_ID_RE),
  /** The name the proxy presents today. Mutable: it is a lookup key, never what a record is written with. */
  external_name: z.string(),
  display_name: z.string(),
  level: OperatorLevel.default('member'),
  /** Deactivated Operators keep their history and may not sign in. Deleting one would orphan hashed rows (ADR 0018). */
  disabled: z.boolean().default(false),
  /**
   * The `Project`s this Operator follows. It decides what reaches their Inbox and calendar and decides nothing else:
   * Watching hides, it never forbids, and any Operator may open any project (ADR 0019).
   */
  watching: z.array(z.string()).default([]),
  created_at: z.number(),
  last_seen_at: z.number(),
})
export type Operator = z.infer<typeof Operator>

/** The actor written on everything an Operator does. */
export function operatorRef(id: string): string {
  return `human:${id}`
}

/** The Operator behind an actor reference, or undefined for the bare legacy `human` and for any persona. */
export function operatorIdFromRef(ref: string): string | undefined {
  const parts = ref.split(':')
  return parts[0] === 'human' && parts[1] ? parts[1] : undefined
}

/**
 * Mint an id for a sign-in name seen for the first time. Readable, so an audit row says who; stable, because it is
 * stored and never recomputed. `taken` reports ids already in use, which is what keeps two sign-in names apart.
 */
export function mintOperatorId(externalName: string, taken: (id: string) => boolean): string {
  const base = externalName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const root = OPERATOR_ID_RE.test(base) ? base : 'operator'
  if (!taken(root)) return root
  for (let n = 2; ; n++) if (!taken(`${root}-${n}`)) return `${root}-${n}`
}

/** The actor on everything written before the company knew which person was at the console. */
export const LEGACY_ACTOR = 'human'
