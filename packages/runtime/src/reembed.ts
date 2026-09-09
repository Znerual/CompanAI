/**
 * Re-embedding after an embedding-model change.
 *
 * Every vector in the store was produced by one model, and similarity search only compares vectors of the same
 * dimension (`store.knowledge.search`, `store.catalogue.search` filter on `dim`). So swapping the model does not
 * degrade recall gracefully — it makes the old corpus invisible, quietly. The provider's `signature()` is written
 * next to the corpus; when it no longer matches, every memory and catalogue entry is embedded again with the current
 * model, in the background, before search can lie about what the company knows.
 *
 * @module @companai/runtime/reembed
 */
import type { Companai } from './core.ts'

const SIGNATURE_KEY = 'embeddings.signature'

/** Same text a memory and a catalogue entry are embedded with when they are written. */
const memoryText = (m: { title: string; content: string }) => `${m.title}\n${m.content}`
const entryText = (e: { title: string; summary?: string; tags?: string[] }) => `${e.title}\n${e.summary ?? ''}\n${(e.tags ?? []).join(' ')}`

/**
 * Recompute every stored embedding with the current model. Reports what it touched; a single failure per item is
 * logged and skipped rather than aborting the pass, so one unreadable row cannot block the rest of the corpus.
 */
export async function reembedAll(core: Companai): Promise<{ memories: number; entries: number; failed: number; dim: number }> {
  let failed = 0
  const memories = core.store.knowledge.list({}, 100_000)
  for (const m of memories) {
    try { core.store.knowledge.put(m, await core.embeddings.embed(memoryText(m))) } catch (error) { failed++; core.logger.warn('companai reembed: memory %s failed: %s', m.id, String(error)) }
  }
  // Only annotated entries carry an embedding; an unannotated one is found by name through FTS until the librarian
  // gets to it, and embedding its bare path would only add noise.
  const entries = core.store.catalogue.list({ annotated: true }, 100_000)
  for (const e of entries) {
    try { core.store.catalogue.write(e, await core.embeddings.embed(entryText(e))) } catch (error) { failed++; core.logger.warn('companai reembed: catalogue entry %s failed: %s', e.id, String(error)) }
  }
  return { memories: memories.length, entries: entries.length, failed, dim: core.embeddings.dim }
}

/**
 * Compare the corpus's embedding signature with the current provider's and re-embed when they differ. Runs as a job
 * so a model swap does not block boot, and records `embeddings/reindexed` so the change is visible in the audit.
 * Returns the job when one was started, or the reason nothing had to happen.
 */
export function reembedIfModelChanged(core: Companai): { started: true; job: string } | { started: false; reason: string } {
  const current = core.embeddings.signature()
  const stored = core.store.kvGet<string>(SIGNATURE_KEY)
  if (stored === current) return { started: false, reason: `corpus already embedded with ${current}` }
  const counts = { memories: core.store.knowledge.list({}, 100_000).length, entries: core.store.catalogue.list({ annotated: true }, 100_000).length }
  if (!stored && counts.memories === 0 && counts.entries === 0) {
    // An empty company: nothing to convert, just record what the first vectors will be made with.
    core.store.kvSet(SIGNATURE_KEY, current)
    return { started: false, reason: `empty corpus, marked as ${current}` }
  }
  const { job } = core.startJob('embeddings-reindex', `Re-embed ${counts.memories + counts.entries} items with ${current}`, 'system', { from: stored ?? 'unknown', to: current }, async () => {
    core.logger.info('companai reembed: %s → %s (%s memories, %s catalogue entries)', stored ?? 'unknown', current, counts.memories, counts.entries)
    const result = await reembedAll(core)
    core.store.kvSet(SIGNATURE_KEY, current)
    core.record('embeddings/reindexed', 'system', { from: stored ?? null, to: current, ...result })
    return result
  })
  return { started: true, job: job.id }
}
