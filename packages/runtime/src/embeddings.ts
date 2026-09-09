/** Embeddings — OpenAI-compatible `/embeddings` when configured, lexical hashing otherwise (always available). */
import type { Context } from '@deepseek-ai/cordis'
import { lexicalEmbedding, LEXICAL_DIM, normalize } from '@companai/domain'
import type { Config } from './config.ts'

export interface Embeddings { dim: number; embed(text: string): Promise<Float32Array>; describe(): string }

export class LexicalEmbeddings implements Embeddings {
  dim = LEXICAL_DIM
  embed(text: string): Promise<Float32Array> { return Promise.resolve(lexicalEmbedding(text)) }
  describe(): string { return `lexical(${LEXICAL_DIM})` }
}

/** Remote embeddings with lexical fallback; once the remote fails it is retried after a cool-down. */
/**
 * Queries repeat: a persona recalls against the same agenda every time its agent is rebuilt, a round recalls against
 * the human's turn for every speaker, and the catalogue is searched for the same terms over and over. Each miss is a
 * round trip to the model server — and on a single-GPU LM Studio that request evicts the chat model (measured: an
 * embedding is 0.01 s warm, 1.0 s after a chat call has pushed it out, and a chat model reload costs ~7 s). Caching
 * the query vector is therefore not a micro-optimisation; it keeps the local server from thrashing.
 */
const EMBED_CACHE_MAX = 512

export class OpenAiCompatibleEmbeddings implements Embeddings {
  dim = 0
  private unhealthyUntil = 0
  private readonly fallback = new LexicalEmbeddings()
  private readonly cache = new Map<string, Float32Array>()
  constructor(private readonly ctx: Context, private readonly cfg: NonNullable<Config['embeddings']>) {}

  describe(): string { return `${this.cfg.model ?? 'default'}@${this.cfg.baseURL} (fallback lexical, ${this.cache.size} cached)` }

  async embed(text: string): Promise<Float32Array> {
    if (Date.now() < this.unhealthyUntil) return this.fallback.embed(text)
    const key = text.slice(0, 8000)
    const hit = this.cache.get(key)
    if (hit) {
      // Refresh its position: an LRU keeps the agenda and the live round's question, not the first 512 texts seen.
      this.cache.delete(key)
      this.cache.set(key, hit)
      return hit
    }
    try {
      const apiKey = this.cfg.apiKeyEnv ? process.env[this.cfg.apiKeyEnv] : undefined
      const res = await fetch(`${(this.cfg.baseURL ?? '').replace(/\/$/, '')}/embeddings`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model: this.cfg.model, input: key }), signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error(`embeddings ${res.status}: ${(await res.text()).slice(0, 200)}`)
      const body = await res.json() as { data: { embedding: number[] }[] }
      const vec = normalize(Float32Array.from(body.data[0]!.embedding))
      this.dim = vec.length
      if (this.cache.size >= EMBED_CACHE_MAX) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(key, vec)
      return vec
    } catch (error) {
      this.ctx.logger.warn('companai embeddings unavailable, falling back to lexical for 5 min: %s', String(error))
      this.unhealthyUntil = Date.now() + 5 * 60_000
      return this.fallback.embed(text)
    }
  }
}

export function createEmbeddings(ctx: Context, cfg: Config['embeddings']): Embeddings {
  if (cfg.provider === 'openai-compatible' && cfg.baseURL) return new OpenAiCompatibleEmbeddings(ctx, cfg)
  return new LexicalEmbeddings()
}
