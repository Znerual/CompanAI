/** Hash-chained audit events. One global append-only chain; every mutation in the company OS lands here. */
import { canonicalJson, sha256 } from './ids.ts'

export interface AuditEventInput {
  type: string
  actor: string
  ref_kind?: string
  ref_id?: string
  /** Harness session id this event derives from (prompt replay pointer). */
  session_id?: string
  payload: Record<string, unknown>
}

export interface AuditEvent extends AuditEventInput {
  seq: number
  ts: number
  prev_hash: string
  hash: string
}

export function computeAuditHash(event: Omit<AuditEvent, 'hash'>): string {
  const { prev_hash, ...rest } = event
  return sha256(canonicalJson({ ...rest, prev_hash }) + prev_hash)
}

export function verifyAuditChain(events: Iterable<AuditEvent>): { ok: boolean; count: number; error?: string; head: string } {
  let prev = ''
  let count = 0
  for (const e of events) {
    if (e.prev_hash !== prev) return { ok: false, count, error: `prev_hash link broken at seq ${e.seq}`, head: prev }
    const { hash, ...rest } = e
    if (computeAuditHash(rest) !== hash) return { ok: false, count, error: `hash mismatch at seq ${e.seq} (${e.type})`, head: prev }
    prev = hash
    count++
  }
  return { ok: true, count, head: prev }
}
