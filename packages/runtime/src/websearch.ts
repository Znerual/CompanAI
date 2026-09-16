/**
 * Web search for the personas through an OpenAI-compatible chat endpoint with server-side retrieval — OpenRouter's
 * `perplexity/sonar` by default. A separate cordis plugin (`companai-web-search`), registered into `ctx.web` next to
 * the harness's own providers.
 *
 * Why not the harness's `web-search-perplexity`: dsh-base does not ship it, and it reads sources only from Perplexity's
 * own `search_results[]` / `citations[]`. OpenRouter relays Sonar in the OpenAI shape — the answer in `content`, the
 * sources as `message.annotations[].url_citation` — so through that gateway the harness provider returns an answer with
 * citation markers and no URLs. This provider reads all three shapes and hands the tool real sources.
 *
 * A search is a model call, so it is made through `ctx.llm.stream` like every other one: the `Trace` and the usage
 * row that ADR 0013 requires are written at that waterfall and nowhere else, and a call that reached the network
 * by its own `fetch` would have neither. The endpoint is not an `Endpoint` in this company's sense — nothing is
 * staffed on it and it stands in no `Tier`, so it keeps its own configuration the way embeddings do — but it does
 * own an adapter, which is what puts it on the one path every model call takes.
 *
 * The adapter hands back the provider's whole JSON envelope as the answer text. For a retrieval call that *is*
 * the answer: the sources are in it, and a Trace of a search that kept only the prose would record something the
 * company never used.
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web'
import { BlockAssembler, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'

export const name = 'companai-web-search'
// `companai` is injected, not read hopefully. Reading a service cordis was not told about does not return undefined,
// it throws — and this plugin read `ctx.companai` to book its tokens, so every web search threw after its answer had
// already arrived, was caught as a retryable provider error, and ran three times. 74 Traces, 25 searches, and not one
// ledger row. Declaring the dependency is what makes the booking possible; the retry was only the symptom.
export const inject = ['web', 'llm', 'companai']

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

type SonarOptions = Required<Omit<Config, 'searchRecency'>> & Pick<Config, 'searchRecency'>

/**
 * The wire half: the HTTP request this company makes to the search endpoint, as an `LlmAdapter` so it travels the
 * same path as every other model call and is written down by the same capture (ADR 0013).
 *
 * The whole JSON envelope is yielded as the answer, not the prose inside it, because the sources are in the
 * envelope and the sources are what a search is for. The failure codes are this module's own — the provider above
 * reads them back to decide whether repeating the request is worth anything.
 */
export class SonarAdapter extends LlmAdapter {
  constructor(private readonly o: SonarOptions) { super() }

  override providerInfo(provider: string): { id: string; name: string } { return { id: provider, name: 'CompanAI web search' } }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const query = options.messages.flatMap(m => (Array.isArray(m.content) ? m.content : [])).map(b => (b as { text?: string }).text ?? '').join('\n')
    let res: Response
    try {
      res = await fetch(`${this.o.baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${this.o.apiKey}`, 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'companai/0.1' },
        body: JSON.stringify({ model: options.model, max_tokens: options.maxTokens ?? this.o.maxTokens, messages: [{ role: 'user', content: query }], ...(this.o.searchRecency ? { search_recency_filter: this.o.searchRecency } : {}) }),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') { yield { type: 'finish', reason: { kind: 'aborted' } } as unknown as StreamChunk; return }
      yield failed('WEB_PROVIDER_ERROR', `web search request failed: ${String(error)}`)
      return
    }
    if (!res.ok) {
      let message = `web search endpoint error (HTTP ${res.status})`
      try { const j = await res.json() as { error?: string | { message?: string }; message?: string }; const d = typeof j.error === 'string' ? j.error : j.error?.message ?? j.message; if (d) message = d } catch { /* keep the status message */ }
      const retryAfter = Number(res.headers.get('retry-after'))
      const code = res.status === 429 ? 'WEB_RATE_LIMIT' : res.status === 401 || res.status === 403 ? 'WEB_AUTH' : 'WEB_PROVIDER_ERROR'
      // `final`: a 4xx that is not 429 is the request's own fault and repeating it only spends quota.
      const final = res.status < 500 && res.status !== 429
      yield failed(code, message, final, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : undefined)
      return
    }
    const text = await res.text()
    const usage = usageOf(text)
    yield { type: 'block-start', index: 0, blockType: 'text' } as unknown as StreamChunk
    yield { type: 'text-delta', index: 0, text } as unknown as StreamChunk
    yield { type: 'block-end', index: 0, block: { type: 'text', text } } as unknown as StreamChunk
    if (usage) yield { type: 'usage', usage } as unknown as StreamChunk
    yield { type: 'finish', reason: { kind: 'stop' } } as unknown as StreamChunk
  }
}

/**
 * The retry facts travel inside the failure code, because a `StreamChunk` failure carries a code and a message and
 * nothing else. `searchErrorFor` reads them back out on the other side.
 */
function failed(code: string, message: string, final = false, retryAfterMs?: number): StreamChunk {
  const flags = [final ? 'final' : '', retryAfterMs ? `after=${retryAfterMs}` : ''].filter(Boolean).join(',')
  return { type: 'finish', reason: { kind: 'error', failure: { code: flags ? `${code}|${flags}` : code, message, provider: 'companai-web-search', retryable: !final } } } as unknown as StreamChunk
}

/** What the endpoint says the search cost. Absent is normal for some gateways, and is not a failure. */
function usageOf(text: string): { inputTokens: number; outputTokens: number } | undefined {
  try {
    const u = (JSON.parse(text) as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage
    if (!u) return undefined
    return { inputTokens: u.prompt_tokens ?? 0, outputTokens: u.completion_tokens ?? 0 }
  } catch { return undefined }
}

export class SonarSearchProvider implements WebSearchProvider {
  constructor(private readonly ctx: Context, private readonly o: SonarOptions) {}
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

  /**
   * One search, made the way every other model call is made. The answer comes back as the provider's own JSON
   * envelope (see the adapter below), so the mapping that turns it into sources is unchanged — what changed is
   * that the call is now on the record.
   */
  private async attempt(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const assembler = new BlockAssembler()
    for await (const chunk of this.ctx.llm.stream({
      provider: this.o.id, model: this.o.model, maxTokens: this.o.maxTokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: request.query }] }] as never,
      ...(signal ? { signal } : {}),
    })) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'aborted') throw new WebError('web search aborted', 'WEB_ABORTED')
    if (finish.kind === 'error') throw searchErrorFor(finish.failure)
    // The tokens are the company's, booked to whoever the turn belongs to, so the usage row and the Trace of this
    // same call carry one key set between them.
    const usage = assembler.usage
    const core = this.ctx.companai
    if (usage) core.meter({ provider: this.o.id, model: this.o.model, usage, sessionId: '' }, core.traces.current() ?? {})
    // An envelope with no usage is spend the company cannot see. It is not worth failing the search over, and it is
    // certainly not worth passing over in silence: the last time this went quiet it stayed quiet for 25 searches.
    else this.ctx.logger.warn('companai: %s/%s answered without a usage block, so this search is unbooked', this.o.id, this.o.model)
    const text = assembler.blocks().filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('')
    let body: SonarResponse
    try { body = JSON.parse(text) as SonarResponse } catch (error) { throw new SearchError('web search returned no JSON', 'WEB_PROVIDER_ERROR', { final: true }, { cause: error }) }
    const out = mapSonarResponse(body)
    return request.maxResults !== undefined && out.sources.length > request.maxResults ? { ...out, sources: out.sources.slice(0, request.maxResults), truncated: true } : out
  }
}

/** Rebuild the retry decision from the failure the adapter reported: the codes it sets are this module's own. */
export function searchErrorFor(failure: { code: string; message: string }): WebError {
  const [code = 'WEB_PROVIDER_ERROR', flags = ''] = failure.code.split('|')
  const after = /after=(\d+)/.exec(flags)
  return new SearchError(failure.message, code, {
    ...(flags.includes('final') ? { final: true } : {}),
    ...(after ? { retryAfterMs: Number(after[1]) } : {}),
  })
}

export function apply(ctx: Context, config: Config): void {
  const o = { id: config.id ?? 'openrouter-sonar', apiKey: config.apiKey ?? '', baseURL: config.baseURL ?? 'https://openrouter.ai/api/v1', model: config.model ?? 'perplexity/sonar', maxTokens: config.maxTokens ?? 1024, retries: config.retries ?? 2, retryBackoffMs: config.retryBackoffMs ?? 1_500, ...(config.searchRecency ? { searchRecency: config.searchRecency } : {}) }
  // The route exists so the call has a waterfall to travel; it is deliberately in no `Tier`, so nothing is ever
  // staffed on it and no persona's turn can be routed here.
  ctx.effect(() => ctx.llm.registerAdapter([o.id], new SonarAdapter(o)), 'companai: web search route')
  ctx.web.registerSearchProvider(new SonarSearchProvider(ctx, o))
}
