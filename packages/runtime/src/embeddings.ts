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
export class OpenAiCompatibleEmbeddings implements Embeddings {
  dim = 0
  private unhealthyUntil = 0
  private readonly fallback = new LexicalEmbeddings()
  constructor(private readonly ctx: Context, private readonly cfg: NonNullable<Config['embeddings']>) {}

  describe(): string { return `${this.cfg.model ?? 'default'}@${this.cfg.baseURL} (fallback lexical)` }

  async embed(text: string): Promise<Float32Array> {
    if (Date.now() < this.unhealthyUntil) return this.fallback.embed(text)
    try {
      const key = this.cfg.apiKeyEnv ? process.env[this.cfg.apiKeyEnv] : undefined
      const res = await fetch(`${(this.cfg.baseURL ?? '').replace(/\/$/, '')}/embeddings`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: this.cfg.model, input: text.slice(0, 8000) }), signal: AbortSignal.timeout(20_000),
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
  if (cfg.provider === 'openai-compatible' && cfg.baseURL) return new OpenAiCompatibleEmbeddings(ctx, cfg)
  return new LexicalEmbeddings()
}
