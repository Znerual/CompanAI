/**
 * Offline lexical embedding: hashed bag of word uni+bi-grams into a fixed-dimension unit vector.
 * Not semantic, but similar wording → similar vectors, so search works without a model.
 * A real embedding provider replaces it at runtime when configured.
 */
export const LEXICAL_DIM = 512

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are', 'was', 'be', 'by', 'with', 'as', 'at', 'it', 'this', 'that', 'we', 'i', 'you'])

function tokenize(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9äöüß\s-]/g, ' ').split(/\s+/).filter(t => t.length > 1 && !STOP.has(t))
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h
}

export function lexicalEmbedding(text: string, dim = LEXICAL_DIM): Float32Array {
  const v = new Float32Array(dim)
  const toks = tokenize(text)
  const add = (t: string, w: number) => { const h = fnv1a(t); v[h % dim]! += (h & 1 ? 1 : -1) * w }
  for (let i = 0; i < toks.length; i++) {
    add(toks[i]!, 1)
    if (i + 1 < toks.length) add(`${toks[i]}_${toks[i + 1]}`, 0.5)
  }
  return normalize(v)
}

export function normalize(v: Float32Array): Float32Array {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  for (let i = 0; i < v.length; i++) v[i]! /= n
  return v
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let s = 0
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!
  return s
}
