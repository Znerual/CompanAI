/** A web search is a model call, so it is traced and metered like every other one (ADR 0013). */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SonarAdapter, SonarSearchProvider, searchErrorFor } from '../src/websearch.ts'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'

const OPTIONS = { id: 'openrouter-sonar', apiKey: 'k', baseURL: 'https://openrouter.ai/api/v1', model: 'perplexity/sonar', maxTokens: 1024, retries: 0, retryBackoffMs: 1 }

/** The envelope the endpoint returns: the answer, the sources beside it, and what it cost. */
const BODY = {
  choices: [{ message: { content: 'The deadline is 28 October 2026.', annotations: [{ type: 'url_citation', url_citation: { url: 'https://eic.ec.europa.eu/pathfinder', title: 'EIC Pathfinder' } }] } }],
  usage: { prompt_tokens: 31, completion_tokens: 84 },
}

function company(): { core: Companai; search: SonarSearchProvider } {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
  // What `ctx.llm.stream` does in the real harness: dispatch to the registered adapter through the `llm/stream`
  // waterfall, which is where trace capture sits. The bare test Context carries no llm service of its own.
  const adapter = new SonarAdapter(OPTIONS)
  ;(ctx as unknown as { llm: unknown }).llm = {
    stream: (options: unknown) => ctx.waterfall('llm/stream' as never, options as never, () => adapter.stream(options as never) as never),
  }
  return { core: services.core, search: new SonarSearchProvider(ctx, OPTIONS) }
}

function respond(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { 'content-type': 'application/json', ...init.headers } })))
}

afterEach(() => { vi.unstubAllGlobals() })

describe('a search is on the record', () => {
  it('writes a Trace for the call, with the endpoint’s whole answer in it', async () => {
    const { core, search } = company()
    respond(BODY)
    const result = await search.search({ query: 'EIC Pathfinder deadline' })
    expect(result.sources.map(s => s.url)).toEqual(['https://eic.ec.europa.eu/pathfinder'])

    const rows = core.store.traces!.list({ limit: 10 })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.model).toBe('perplexity/sonar')
    const trace = core.store.traces!.get(rows[0]!.id)!
    // The sources live in the envelope, so the envelope is the answer: a Trace that kept only the prose would
    // record something the company never used.
    expect(trace.parts[0]!.text).toContain('url_citation')
    expect(trace.usage).toMatchObject({ input_tokens: 31, output_tokens: 84 })
  })

  it('books the tokens to the work the search was made for, so the usage row and the Trace agree', async () => {
    const { core, search } = company()
    respond(BODY)
    await core.traces.within({ run_id: 'run_1', project_id: 'proj_1', actor: 'scientific:p:default' }, () => search.search({ query: 'anything' }))

    const trace = core.store.traces!.list({ run_id: 'run_1' })[0]!
    expect(trace.project_id).toBe('proj_1')
    const booked = core.store.ledger.list({ run_id: 'run_1' })
    expect(booked).toHaveLength(1)
    expect(booked[0]).toMatchObject({ model: 'perplexity/sonar', input_tokens: 31, output_tokens: 84, project_id: 'proj_1' })
  })

  it('keeps a failed search as a failed Trace rather than as nothing at all', async () => {
    const { core, search } = company()
    respond({ error: { message: 'upstream is down' } }, { status: 503 })
    await expect(search.search({ query: 'anything' })).rejects.toThrow(/upstream is down/)
    const trace = core.store.traces!.get(core.store.traces!.list({ limit: 10 })[0]!.id)!
    expect(trace.finish).toBe('error')
    expect(trace.failure!.message).toBe('upstream is down')
  })
})

describe('what the retry decision survives on', () => {
  it('carries "do not repeat this" across the stream, for a request that is its own fault', () => {
    const error = searchErrorFor({ code: 'WEB_PROVIDER_ERROR|final', message: 'bad request' }) as Error & { data: { final?: boolean } }
    expect(error.data.final).toBe(true)
    expect(error.code).toBe('WEB_PROVIDER_ERROR')
  })

  it('carries how long to wait when the endpoint said so', () => {
    const error = searchErrorFor({ code: 'WEB_RATE_LIMIT|after=12000', message: 'slow down' }) as Error & { data: { retryAfterMs?: number } }
    expect(error.data.retryAfterMs).toBe(12_000)
    expect(error.code).toBe('WEB_RATE_LIMIT')
  })

  it('leaves a plain provider failure repeatable', () => {
    const error = searchErrorFor({ code: 'WEB_PROVIDER_ERROR', message: 'connection reset' }) as Error & { data: { final?: boolean } }
    expect(error.data.final).toBeUndefined()
  })
})
