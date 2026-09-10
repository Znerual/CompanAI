/** Embeddings — OpenAI-compatible `/embeddings` when configured, lexical hashing otherwise (always available). */
import type { Context } from '@deepseek-ai/cordis'
import { lexicalEmbedding, LEXICAL_DIM, normalize } from '@companai/domain'
import { embeddingMode, type Config } from './config.ts'

export interface Embeddings {
  dim: number
  embed(text: string): Promise<Float32Array>
  describe(): string
  /**
   * Identity of the vectors this provider produces. Stored alongside the corpus: when it changes, every embedding in
   * the store was made by a different model and has to be recomputed, or search silently drops the old rows (the
   * similarity query filters on matching dimensions).
   */
  signature(): string
}

export class LexicalEmbeddings implements Embeddings {
  dim = LEXICAL_DIM
  embed(text: string): Promise<Float32Array> { return Promise.resolve(lexicalEmbedding(text)) }
  describe(): string { return `lexical(${LEXICAL_DIM})` }
  signature(): string { return `lexical:${LEXICAL_DIM}` }
}

/**
 * Embeddings computed in this process (`@huggingface/transformers` on onnxruntime), so nothing competes with the chat
 * models for the GPU that serves them. Measured on this machine: 7.2 s to load the model once, then 0.010 s per text
 * on CPU — against 0.01 s warm but 1.0 s after eviction for the LM Studio route, plus the ~7 s chat-model reload that
 * eviction causes. The model is downloaded on first use and cached on disk; a failure falls back to lexical for the
 * process rather than taking the company down.
 */
export class LocalEmbeddings implements Embeddings {
  dim = 0
  private pipe: Promise<(text: string, opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: ArrayLike<number>; dims: number[] }>> | undefined
  private readonly fallback = new LexicalEmbeddings()
  private failed = false
  constructor(private readonly ctx: Context, private readonly cfg: NonNullable<Config['embeddings']>) {}

  private get model(): string { return this.cfg.model || 'Xenova/paraphrase-multilingual-MiniLM-L12-v2' }
  describe(): string { return `${this.model} (in-process${this.dim ? `, ${this.dim} dims` : ''}${this.failed ? ', FAILED → lexical' : ''})` }
  signature(): string { return `local:${this.model}` }

  private load(): Promise<(text: string, opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: ArrayLike<number>; dims: number[] }>> {
    this.pipe ??= (async () => {
      const t = await import('@huggingface/transformers')
      if (this.cfg.cacheDir) t.env.cacheDir = this.cfg.cacheDir
      this.ctx.logger.info('companai embeddings: loading %s in-process (first run downloads it)', this.model)
      const started = Date.now()
      const pipe = await t.pipeline('feature-extraction', this.model, { dtype: 'q8' })
      this.ctx.logger.info('companai embeddings: %s ready in %s s', this.model, ((Date.now() - started) / 1000).toFixed(1))
      return pipe as never
    })()
    return this.pipe
  }

  async embed(text: string): Promise<Float32Array> {
    if (this.failed) return this.fallback.embed(text)
    try {
      const pipe = await this.load()
      const out = await pipe(text.slice(0, 8000), { pooling: 'mean', normalize: true })
      const vec = normalize(Float32Array.from(out.data))
      this.dim = vec.length
      return vec
    } catch (error) {
      // A missing model or a broken native runtime must not stop the company: degrade for this process and say so.
      this.ctx.logger.error('companai embeddings: %s unavailable, falling back to lexical: %s', this.model, String(error))
      this.failed = true
      return this.fallback.embed(text)
    }
  }
}

/** Remote embeddings with lexical fallback; once the remote fails it is retried after a cool-down. */
/**
 * Queries repeat: a persona recalls against the same agenda every time its agent is rebuilt, a round recalls against
 * the human's turn for every speaker, and the catalogue is searched for the same terms over and over. With a remote
 * provider each miss is a round trip that, on a single-GPU LM Studio, evicts the chat model (measured: an embedding is
 * 0.01 s warm, 1.0 s after a chat call pushed it out, and a chat model reload costs ~7 s). Caching the query vector is
 * therefore not a micro-optimisation; it keeps the local server from thrashing.
 */
const EMBED_CACHE_MAX = 512

/** Any embeddings provider with an LRU over the exact texts it was asked for. */
export class CachedEmbeddings implements Embeddings {
  private readonly cache = new Map<string, Float32Array>()
  constructor(private readonly inner: Embeddings) {}
  get dim(): number { return this.inner.dim }
  set dim(v: number) { this.inner.dim = v }
  describe(): string { return `${this.inner.describe()}, ${this.cache.size} cached` }
  signature(): string { return this.inner.signature() }
  async embed(text: string): Promise<Float32Array> {
    const key = text.slice(0, 8000)
    const hit = this.cache.get(key)
    if (hit) {
      // Refresh its position: an LRU keeps the agenda and the live round's question, not the first 512 texts seen.
      this.cache.delete(key)
      this.cache.set(key, hit)
      return hit
    }
    const vec = await this.inner.embed(key)
    if (this.cache.size >= EMBED_CACHE_MAX) this.cache.delete(this.cache.keys().next().value!)
    this.cache.set(key, vec)
    return vec
  }
}

export class OpenAiCompatibleEmbeddings implements Embeddings {
  dim = 0
  private unhealthyUntil = 0
  private readonly fallback = new LexicalEmbeddings()
  constructor(private readonly ctx: Context, private readonly cfg: NonNullable<Config['embeddings']>) {}

  describe(): string { return `${this.cfg.model ?? 'default'}@${this.cfg.baseURL} (fallback lexical)` }
  signature(): string { return `openai-compatible:${this.cfg.model ?? 'default'}` }

  async embed(text: string): Promise<Float32Array> {
    if (Date.now() < this.unhealthyUntil) return this.fallback.embed(text)
    const key = text.slice(0, 8000)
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
      return vec
    } catch (error) {
      this.ctx.logger.warn('companai embeddings unavailable, falling back to lexical for 5 min: %s', String(error))
      this.unhealthyUntil = Date.now() + 5 * 60_000
      return this.fallback.embed(text)
    }
  }
}

export function createEmbeddings(ctx: Context, cfg: Config['embeddings']): Embeddings {
  const mode = embeddingMode(cfg)
  if (mode === 'local') return new CachedEmbeddings(new LocalEmbeddings(ctx, cfg))
  if (mode === 'openai-compatible' && cfg.baseURL) return new CachedEmbeddings(new OpenAiCompatibleEmbeddings(ctx, cfg))
  return new LexicalEmbeddings()
}
