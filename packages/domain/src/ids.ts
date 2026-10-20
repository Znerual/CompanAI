/** Ids, canonical JSON, hashing — shared by every CompanAI layer. */
import { createHash, randomUUID } from 'node:crypto'

export type IdPrefix = 'cat' | 'run' | 'stg' | 'stp' | 'prop' | 'dec' | 'art' | 'know' | 'mtg' | 'turn' | 'delta' | 'job' | 'evt' | 'ses' | 'led' | 'top' | 'msg' | 'tcr' | 'cmt' | 'trc' | 'rate' | 'tree' | 'node' | 'pol' | 'occ'

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

export function nowMs(): number {
  return Date.now()
}

/** Deterministic JSON: sorted keys, no whitespace. Used for every hash in the system. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = sortKeys(v)
    }
    return out
  }
  return value
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function shortHash(text: string, length = 16): string {
  return sha256(text).slice(0, length)
}

/** kebab-case identifier used for process/stage/step/project/character ids. */
export const KEBAB_RE = /^[a-z0-9][a-z0-9_-]*$/

/** Drop the keys whose value is `undefined`, so an optional field is absent rather than present-and-empty. */
export function strip<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}
