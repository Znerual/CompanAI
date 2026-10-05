/**
 * Who is at the console.
 *
 * Authentication happens in front of the harness (ADR 0017): a reverse proxy authenticates the person and passes the
 * name it authenticated in a request header. CompanAI never sees a password. It maps that name to an `Operator` of its
 * own, mints one the first time it sees the name, and writes `human:<id>` on everything that Operator does.
 *
 * The whole design rests on one thing: only the proxy can reach the port. Anything able to talk to the harness
 * directly can set the header and be anyone, so the harness binds loopback and the proxy runs beside it.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { IncomingHttpHeaders } from 'node:http'
import { LEGACY_ACTOR, mintOperatorId, nowMs, operatorIdFromRef, type Operator, type OperatorLevel, operatorRef } from '@companai/domain'
import type { CompanaiStore } from '@companai/store'
import { ProcessError } from './engine.ts'

export interface IdentityConfig {
  /** Off means one unnamed seat: the company writes the legacy actor and every op is allowed (a dev checkout). */
  enabled: boolean
  userHeader: string
  displayHeader: string
  groupsHeader: string
  adminGroup: string
  logoutUrl: string
}

/**
 * What only an `Admin` may do: change what the company's work costs, where it runs, what it is told, and who may
 * sign in. Everything else — starting runs, deciding Gates, speaking in meetings — is every Operator's.
 */
export const ADMIN_OPS = /^(endpoints\.(save|delete|test)|credentials\.[a-z_]+|settings\.mutate|models\.set_tier|guidelines\.(set|retire)|templates\.set|processes\.(register|reload)|workspace\.set_protected_dirs|runs\.(set_budget|set_usage_cap|set_stage_usage_cap)|traces\.(prune|export|adopt)|system\.(drain|undrain)|operators\.(rebind|set_disabled)|questions\.reescalate)$/

export function requiresAdmin(op: string): boolean {
  return ADMIN_OPS.test(op)
}

/** How stale `last_seen_at` may get before a request writes it. */
const SEEN_INTERVAL_MS = 60_000

const CURRENT = new AsyncLocalStorage<Operator>()

export class Operators {
  constructor(private readonly store: CompanaiStore, private readonly identity: () => IdentityConfig) {}

  /**
   * The Operator behind one request, created on first sight. Undefined only when identity is off; when it is on, a
   * request without the header is refused rather than served unattributed.
   */
  identify(headers: IncomingHttpHeaders): Operator | undefined {
    const config = this.identity()
    if (!config.enabled) return undefined
    const external = header(headers, config.userHeader)
    if (!external) throw new ProcessError('no identity on this request: reach the console through the authenticating proxy', 'UNAUTHENTICATED')
    const level: OperatorLevel = groups(header(headers, config.groupsHeader)).includes(config.adminGroup) ? 'admin' : 'member'
    const display = header(headers, config.displayHeader) ?? external
    const existing = this.store.operators.list({ external_name: external }, { limit: 1 })[0]
    if (existing) {
      if (existing.disabled) throw new ProcessError(`${existing.display_name} is deactivated`, 'FORBIDDEN')
      // The proxy is the authority on level and display name, so both are re-read on every request rather than stored
      // once. The row is only written when something actually changed: the console polls several ops a second per
      // tab, and a timestamp refreshed on every read is a write per read.
      const now = nowMs()
      if (existing.display_name === display && existing.level === level && now - existing.last_seen_at <= SEEN_INTERVAL_MS) return existing
      const next = { ...existing, display_name: display, level, last_seen_at: now }
      this.store.operators.put(next)
      return next
    }
    const taken = new Set(this.store.operators.list({}, { limit: 10_000 }).map(o => o.id))
    const created: Operator = { id: mintOperatorId(external, id => taken.has(id)), external_name: external, display_name: display, level, disabled: false, watching: [], created_at: nowMs(), last_seen_at: nowMs() }
    this.store.operators.put(created)
    return created
  }

  /** Serve one request as this Operator. Nested work — jobs, engine calls — reads the same seat. */
  run<T>(operator: Operator | undefined, fn: () => T): T {
    return operator ? CURRENT.run(operator, fn) : fn()
  }

  /** The actor to write on what is being done now: an Operator if one is at the console, else the legacy `human`. */
  actor(): string {
    const op = CURRENT.getStore()
    return op ? operatorRef(op.id) : LEGACY_ACTOR
  }

  current(): Operator | undefined {
    return CURRENT.getStore()
  }

  /** Refuse an admin-only op to a member. With identity off there is one seat and nothing to refuse. */
  assertAllowed(op: string): void {
    if (!requiresAdmin(op)) return
    const current = CURRENT.getStore()
    if (!current) { if (this.identity().enabled) throw new ProcessError(`${op} needs an admin`, 'FORBIDDEN'); return }
    if (current.level !== 'admin') throw new ProcessError(`${op} needs an admin; ${current.display_name} is a member`, 'FORBIDDEN')
  }

  list(): Operator[] {
    return this.store.operators.list({}, { limit: 10_000 }).sort((a, b) => a.created_at - b.created_at)
  }

  require(id: string): Operator {
    const op = this.store.operators.get(id)
    if (!op) throw new ProcessError(`unknown operator ${id}`, 'BAD_REQUEST')
    return op
  }

  /** Point an existing Operator at a new sign-in name. What they decided keeps resolving to them (ADR 0018). */
  rebind(id: string, externalName: string): Operator {
    const clash = this.store.operators.list({ external_name: externalName }, { limit: 1 })[0]
    if (clash && clash.id !== id) throw new ProcessError(`${externalName} is already ${clash.display_name}`, 'BAD_REQUEST')
    const next = { ...this.require(id), external_name: externalName }
    this.store.operators.put(next)
    return next
  }

  /** Deactivate, never delete: hashed decision and audit rows name this Operator and cannot be rewritten (ADR 0018). */
  setDisabled(id: string, disabled: boolean): Operator {
    const target = this.require(id)
    if (disabled) {
      const current = CURRENT.getStore()
      if (current?.id === id) throw new ProcessError('an admin cannot deactivate themselves', 'BAD_REQUEST')
      const admins = this.list().filter(o => o.level === 'admin' && !o.disabled)
      if (admins.length <= 1 && admins[0]?.id === id) throw new ProcessError(`${target.display_name} is the only admin left; make someone else an admin first`, 'BAD_REQUEST')
    }
    const next = { ...target, disabled }
    this.store.operators.put(next)
    return next
  }

  /** How a person is named in prose: the Operator behind an actor reference, or the shared seat. Undefined for a persona. */
  displayName(ref: string): string | undefined {
    const id = operatorIdFromRef(ref)
    if (id) return this.store.operators.get(id)?.display_name ?? id
    return ref === LEGACY_ACTOR ? 'the human' : undefined
  }

  /** The projects one Operator follows. */
  watching(id: string): string[] {
    return this.require(id).watching
  }

  /** Follow a project. Unknown ids are ignored rather than stored, so a typo never becomes a phantom subscription. */
  watch(id: string, projectId: string): Operator {
    const op = this.require(id)
    if (op.watching.includes(projectId) || !this.store.projects.get(projectId)) return op
    const next = { ...op, watching: [...op.watching, projectId] }
    this.store.operators.put(next)
    return next
  }

  unwatch(id: string, projectId: string): Operator {
    const op = this.require(id)
    if (!op.watching.includes(projectId)) return op
    const next = { ...op, watching: op.watching.filter(p => p !== projectId) }
    this.store.operators.put(next)
    return next
  }

  /**
   * Whether work belonging to this project reaches the Operator now at the console. Work with no project is the
   * company's own and reaches everyone; with nobody identified, everything does.
   */
  reaches(projectId: string | undefined): boolean {
    const current = CURRENT.getStore()
    if (!current || !projectId) return true
    return current.watching.includes(projectId)
  }

  logoutUrl(): string {
    return this.identity().logoutUrl
  }
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function groups(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map(g => g.trim()).filter(Boolean)
}
