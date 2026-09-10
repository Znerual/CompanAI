/**
 * Web search for the personas through an OpenAI-compatible chat endpoint with server-side retrieval — OpenRouter's
 * `perplexity/sonar` by default. A separate cordis plugin (`companai-web-search`), registered into `ctx.web` next to
 * the harness's own providers.
 *
 * Why not the harness's `web-search-perplexity`: dsh-base does not ship it, and it reads sources only from Perplexity's
 * own `search_results[]` / `citations[]`. OpenRouter relays Sonar in the OpenAI shape — the answer in `content`, the
 * sources as `message.annotations[].url_citation` — so through that gateway the harness provider returns an answer with
 * citation markers and no URLs. This provider reads all three shapes and hands the tool real sources.
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web'

export const name = 'companai-web-search'
export const inject = ['web']

export interface Config {
  /** Provider id `web.searchProvider` selects. Default `openrouter-sonar`. */
  id?: string
  /** Bearer key for the endpoint. Empty → the provider reports itself unavailable. */
  apiKey?: string
  /** Chat-completions base URL. Default OpenRouter. */
  baseURL?: string
  /** Search model. Default `perplexity/sonar`. */
  model?: string
  /** Upper bound on answer tokens. Default 1024. */
  maxTokens?: number
  /** Recency window (`search_recency_filter`, Perplexity models honour it). */
  searchRecency?: 'day' | 'week' | 'month' | 'year'
  /** Extra attempts after a transient failure (network error, 429, 5xx). Default 2 — three attempts at most. */
  retries?: number
  /** First backoff in ms, doubled per attempt and capped at ten times itself. `Retry-After` wins when the server sends one. */
  retryBackoffMs?: number
}
export const Config: z<Config> = z.object({
  id: z.string().default('openrouter-sonar'),
  apiKey: z.string().default(''),
  baseURL: z.string().default('https://openrouter.ai/api/v1'),
  model: z.string().default('perplexity/sonar'),
  maxTokens: z.number().step(1).min(1).default(1024),
  searchRecency: z.union(['day', 'week', 'month', 'year'] as const),
  retries: z.number().step(1).min(0).max(5).default(2),
  retryBackoffMs: z.number().step(1).min(0).default(1_500),
})
export { Config as schema }

/** The wire shapes this provider understands (OpenAI-compatible envelope with any of the three source carriers). */
export interface SonarResponse {
  choices?: { message?: { content?: string | null; annotations?: { type?: string; url_citation?: { url?: string; title?: string; content?: string; start_index?: number; end_index?: number } }[] } }[]
  search_results?: { url: string; title?: string; snippet?: string; date?: string }[]
  citations?: string[]
}

/** Normalise one response: answer text plus de-duplicated sources from annotations, search_results or citations. */
export function mapSonarResponse(r: SonarResponse): WebSearchResult {
  const message = r.choices?.[0]?.message
  const content = message?.content ?? ''
  const seen = new Set<string>()
  const sources: WebSearchSource[] = []
  const add = (s: WebSearchSource) => { if (!s.url || seen.has(s.url) || !URL.canParse(s.url)) return; seen.add(s.url); sources.push(s) }
  for (const a of message?.annotations ?? []) {
    const c = a.url_citation
    if (a.type === 'url_citation' && c?.url) add({ url: c.url, ...(c.title ? { title: c.title } : {}), ...(c.content ? { snippet: c.content.slice(0, 300) } : {}) })
  }
  for (const s of r.search_results ?? []) add({ url: s.url, ...(s.title ? { title: s.title } : {}), ...(s.snippet ? { snippet: s.snippet } : {}), ...(s.date ? { publishedAt: s.date } : {}) })
  for (const url of r.citations ?? []) add({ url })
  return { ...(content.length ? { content } : {}), sources, truncated: false }
}

/**
 * A `WebError` that carries why it happened: the harness's error has a code and nothing else, but the retry
 * decision needs two more facts — whether repeating the request is pointless, and how long to wait first.
 */
class SearchError extends WebError {
  constructor(message: string, code: string, readonly data: { final?: boolean; retryAfterMs?: number } = {}, options?: ErrorOptions) {
    super(message, code, options)
  }
}

export class SonarSearchProvider implements WebSearchProvider {
  constructor(private readonly o: Required<Omit<Config, 'searchRecency'>> & Pick<Config, 'searchRecency'>) {}
  get id(): string { return this.o.id }
  available(): boolean { return this.o.apiKey.length > 0 && URL.canParse(this.o.baseURL) && Number.isInteger(this.o.maxTokens) && this.o.maxTokens > 0 }

  /**
   * One search, with a bounded retry. A single `TypeError: fetch failed` — one persona of three, while the other two
   * searched fine — cost a pre-read every live deadline it was written to verify. Retried are the failures that pass
   * on their own: a network error, 429, and 5xx. An abort, a 401/403 and a 4xx that is not 429 are final, so a wrong
   * key or a malformed query is never hammered. Attempts are capped (`retries`, default 2 = three in total) and spaced
   * by an exponential backoff that honours `Retry-After`, so a rate-limited endpoint is not spammed either.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const attempts = 1 + Math.max(0, this.o.retries)
    let last: WebError | undefined
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.attempt(request, signal)
      } catch (error) {
        const e = error instanceof WebError ? error : new WebError(String(error), 'WEB_PROVIDER_ERROR', { cause: error })
        const facts = e instanceof SearchError ? e.data : {}
        const retryable = e.code === 'WEB_RATE_LIMIT' || (e.code === 'WEB_PROVIDER_ERROR' && !facts.final)
        if (!retryable || attempt === attempts || signal?.aborted) throw e
        last = e
        const backoff = Math.min(this.o.retryBackoffMs * 2 ** (attempt - 1), this.o.retryBackoffMs * 10)
        const after = facts.retryAfterMs ?? 0
        await new Promise<void>(resolve => { const t = setTimeout(resolve, Math.max(backoff, after)); t.unref?.() })
      }
    }
    throw last ?? new WebError('web search failed', 'WEB_PROVIDER_ERROR')
  }

  private async attempt(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    let res: Response
    try {
      res = await fetch(`${this.o.baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${this.o.apiKey}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'companai/0.1' },
        body: JSON.stringify({ model: this.o.model, max_tokens: this.o.maxTokens, messages: [{ role: 'user', content: request.query }], ...(this.o.searchRecency ? { search_recency_filter: this.o.searchRecency } : {}) }),
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw new WebError('web search aborted', 'WEB_ABORTED', { cause: error })
      throw new WebError(`web search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!res.ok) {
      let message = `web search endpoint error (HTTP ${res.status})`
      try { const j = await res.json() as { error?: string | { message?: string }; message?: string }; const d = typeof j.error === 'string' ? j.error : j.error?.message ?? j.message; if (d) message = d } catch { /* keep the status message */ }
      const retryAfter = Number(res.headers.get('retry-after'))
      const code = res.status === 429 ? 'WEB_RATE_LIMIT' : res.status === 401 || res.status === 403 ? 'WEB_AUTH' : 'WEB_PROVIDER_ERROR'
      // `final`: a 4xx that is not 429 is the request's own fault and repeating it only spends quota.
      throw new SearchError(message, code, { ...(res.status < 500 && res.status !== 429 ? { final: true } : {}), ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: Math.min(retryAfter, 30) * 1000 } : {}) })
    }
    let body: SonarResponse
    try { body = await res.json() as SonarResponse } catch (error) { throw new SearchError('web search returned no JSON', 'WEB_PROVIDER_ERROR', { final: true }, { cause: error }) }
    const out = mapSonarResponse(body)
    return request.maxResults !== undefined && out.sources.length > request.maxResults ? { ...out, sources: out.sources.slice(0, request.maxResults), truncated: true } : out
  }
}

export function apply(ctx: Context, config: Config): void {
  const o = { id: config.id ?? 'openrouter-sonar', apiKey: config.apiKey ?? '', baseURL: config.baseURL ?? 'https://openrouter.ai/api/v1', model: config.model ?? 'perplexity/sonar', maxTokens: config.maxTokens ?? 1024, retries: config.retries ?? 2, retryBackoffMs: config.retryBackoffMs ?? 1_500, ...(config.searchRecency ? { searchRecency: config.searchRecency } : {}) }
  ctx.web.registerSearchProvider(new SonarSearchProvider(o))
}
