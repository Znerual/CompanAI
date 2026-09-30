/** Endpoint policy, health thresholds, probes, and the Candidate chain a failing turn walks. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { plainConfig, resolveModels, type Config as ConfigType } from '../src/config.ts'
import { classifyFailure, Endpoints, type EndpointHost } from '../src/endpoints.ts'
import type { BackendDirectory, ProbeResult } from '../src/backends.ts'

const TIERS = {
  small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }, { endpoint: 'lmstudio-laptop', model: 'gemma' }, { endpoint: 'mistral', model: 'mistral-small' }] },
  large: { rank: 2, candidates: [{ endpoint: 'mistral', model: 'mistral-medium-latest' }] },
}

function setup(overrides: Record<string, unknown> = {}, probe: (route: string) => ProbeResult = () => ({ ok: true, ms: 1 }), start = 1_000_000) {
  const config = plainConfig({ dataDir: '/tmp/companai-endpoints', models: { tiers: TIERS }, freeProviders: ['lmstudio', 'lmstudio-laptop'], ...overrides })
  const events: { type: string; payload: Record<string, unknown> }[] = []
  let now = start
  let booked = 0
  const host: EndpointHost = {
    config,
    models: resolveModels(config.models),
    tokensSince: () => booked,
    record: (type, _actor, payload) => { events.push({ type, payload }); return undefined },
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as unknown as EndpointHost['logger'],
  }
  const probes: string[] = []
  const profiles: Record<string, { models: never[] }> = {}
  const backends: BackendDirectory = {
    profiles: () => profiles,
    profile: () => undefined,
    probe: async route => { probes.push(route); return probe(route) },
  }
  const endpoints = new Endpoints(host, backends, () => now)
  return { endpoints, events, probes, config, profiles, advance: (ms: number) => { now += ms }, at: () => now, book: (tokens: number) => { booked = tokens } }
}

describe('classifyFailure', () => {
  it('counts what says something about the endpoint', () => {
    expect(classifyFailure('connect ECONNREFUSED 192.0.2.10:11242')).toBe('counts')
    expect(classifyFailure('provider returned 503 service unavailable')).toBe('counts')
    expect(classifyFailure('Model is unloaded')).toBe('counts')
    // LM Studio could not bring the model up: the Endpoint cannot serve this turn, whatever the HTTP status says.
    expect(classifyFailure('INVALID_REQUEST: 400: {"message":"Failed to load model \\"qwen3.8-27b@q4_k_s\\". Error: Engine protocol startup was aborted."}')).toBe('counts')
    // A vLLM engine that died, and the bare 400 its gateway answers every request with afterwards.
    expect(classifyFailure('PI_AI_ERROR: EngineCore encountered an issue. See stack trace (above) for the root cause.')).toBe('counts')
    expect(classifyFailure('SERVER: 400 status code (no body)')).toBe('counts')
  })

  it('marks a credential problem immediately', () => {
    expect(classifyFailure('MISSING_CREDENTIAL LM_STUDIO_API_KEY')).toBe('immediate')
    expect(classifyFailure('401 unauthorized')).toBe('immediate')
  })

  it('ignores what says something about one request', () => {
    expect(classifyFailure('stream idle timeout after 180000ms')).toBe('ignored')
    expect(classifyFailure('400 bad request: tool call schema invalid')).toBe('ignored')
    // A 5xx about this one request, not about the Endpoint: parking the only local Endpoint over it would be wrong.
    expect(classifyFailure('SERVER: Engine protocol predict stream returned an error: {"code":500,"message":"The model produced output that does not match the expected peg-native format"}')).toBe('ignored')
    expect(classifyFailure('CONTEXT_WINDOW_EXCEEDED: 400 status code (no body)')).toBe('ignored')
    expect(classifyFailure(undefined)).toBe('ignored')
  })
})

describe('health', () => {
  it('needs two qualifying failures before an endpoint is down', () => {
    const { endpoints, events } = setup()
    expect(endpoints.markFailure('lmstudio', 'ECONNREFUSED')).toBe('counts')
    expect(endpoints.isDown('lmstudio')).toBe(false)
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    expect(endpoints.isDown('lmstudio')).toBe(true)
    expect(events.map(e => e.type)).toEqual(['endpoint/health-changed'])
    expect(events[0]!.payload).toMatchObject({ route: 'lmstudio', down: true, failures: 2 })
  })

  it('marks a missing credential down on the first failure', () => {
    const { endpoints, events } = setup()
    endpoints.markFailure('mistral', 'MISSING_CREDENTIAL MISTRAL_API_KEY')
    expect(endpoints.isDown('mistral')).toBe(true)
    expect(events[0]!.payload).toMatchObject({ immediate: true })
  })

  it('does not count an ignored failure', () => {
    const { endpoints } = setup()
    endpoints.markFailure('lmstudio', 'stream idle timeout')
    endpoints.markFailure('lmstudio', 'stream idle timeout')
    expect(endpoints.isDown('lmstudio')).toBe(false)
  })

  it('forgets earlier failures after a success', () => {
    const { endpoints } = setup()
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    endpoints.markSuccess('lmstudio')
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    expect(endpoints.isDown('lmstudio')).toBe(false)
  })

  it('brings an endpoint back on a success and records the transition', () => {
    const { endpoints, events } = setup()
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    endpoints.markSuccess('lmstudio')
    expect(endpoints.isDown('lmstudio')).toBe(false)
    expect(events.map(e => e.payload.down)).toEqual([true, false])
  })

  it('lets one request through after the cooldown, as the safety net when probes cannot run', () => {
    const { endpoints, advance, config } = setup()
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    expect(endpoints.usable('lmstudio')).toBe(false)
    advance(config.health.downCooldownMs)
    expect(endpoints.usable('lmstudio')).toBe(true)
    expect(endpoints.isDown('lmstudio')).toBe(true) // still believed down until something succeeds
  })

  it('keeps a disabled endpoint out regardless of health', () => {
    const { endpoints } = setup({ endpoints: { lmstudio: { enabled: false } } })
    expect(endpoints.usable('lmstudio')).toBe(false)
    expect(endpoints.isDown('lmstudio')).toBe(false)
  })
})

describe('probes', () => {
  it('probes only the endpoints believed down', async () => {
    const { endpoints, probes } = setup()
    endpoints.markFailure('mistral', '503 service unavailable')
    endpoints.markFailure('mistral', '503 service unavailable')
    await endpoints.probeDown()
    expect(probes).toEqual(['mistral'])
    expect(endpoints.isDown('mistral')).toBe(false)
  })

  it('leaves an endpoint down while the probe fails', async () => {
    const { endpoints, probes } = setup({}, () => ({ ok: false, error: 'fetch failed', ms: 3 }))
    endpoints.markFailure('mistral', '503')
    endpoints.markFailure('mistral', '503')
    await endpoints.probeDown()
    await endpoints.probeDown()
    expect(probes).toEqual(['mistral', 'mistral'])
    expect(endpoints.isDown('mistral')).toBe(true)
  })

  it('does not probe a disabled endpoint', async () => {
    const { endpoints, probes } = setup({ endpoints: { mistral: { enabled: false } } })
    endpoints.markFailure('mistral', '503')
    endpoints.markFailure('mistral', '503')
    await endpoints.probeDown()
    expect(probes).toEqual([])
  })

  it('starts a probe loop only when an interval is configured', () => {
    const timer = { setInterval: vi.fn(() => () => undefined) }
    setup().endpoints.startProbes(timer)
    expect(timer.setInterval).toHaveBeenCalledWith(expect.any(Function), 30_000)
    const off = { setInterval: vi.fn(() => () => undefined) }
    setup({ health: { probeIntervalMs: 0 } }).endpoints.startProbes(off)
    expect(off.setInterval).not.toHaveBeenCalled()
  })
})

describe('candidate chain', () => {
  let ctl: ReturnType<typeof setup>
  beforeEach(() => { ctl = setup() })

  it('starts at the requested route and walks the tier in order, capped at two attempts', () => {
    expect(ctl.endpoints.chain({ provider: 'lmstudio', model: 'gemma' })).toEqual([
      { provider: 'lmstudio', model: 'gemma' },
      { provider: 'lmstudio-laptop', model: 'gemma' },
    ])
  })

  it('skips a down endpoint', () => {
    ctl.endpoints.markFailure('lmstudio-laptop', 'ECONNREFUSED')
    ctl.endpoints.markFailure('lmstudio-laptop', 'ECONNREFUSED')
    expect(ctl.endpoints.chain({ provider: 'lmstudio', model: 'gemma' })).toEqual([
      { provider: 'lmstudio', model: 'gemma' },
      { provider: 'mistral', model: 'mistral-small' },
    ])
  })

  it('skips a disabled endpoint', () => {
    const { endpoints } = setup({ endpoints: { 'lmstudio-laptop': { enabled: false } } })
    expect(endpoints.chain({ provider: 'lmstudio', model: 'gemma' }).map(r => r.provider)).toEqual(['lmstudio', 'mistral'])
  })

  it('drops the requested route when its own endpoint is down, and starts at the next candidate', () => {
    ctl.endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    ctl.endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    expect(ctl.endpoints.chain({ provider: 'lmstudio', model: 'gemma' }).map(r => r.provider)).toEqual(['lmstudio-laptop', 'mistral'])
  })

  it('keeps the requested route when nothing in the tier is usable, so the caller sees a real error', () => {
    for (const route of ['lmstudio', 'lmstudio-laptop', 'mistral']) {
      ctl.endpoints.markFailure(route, 'ECONNREFUSED')
      ctl.endpoints.markFailure(route, 'ECONNREFUSED')
    }
    expect(ctl.endpoints.chain({ provider: 'lmstudio', model: 'gemma' })).toEqual([{ provider: 'lmstudio', model: 'gemma' }])
  })

  it('honours a larger attempt cap', () => {
    expect(ctl.endpoints.chain({ provider: 'lmstudio', model: 'gemma' }, { maxAttempts: 3 }).map(r => r.provider)).toEqual(['lmstudio', 'lmstudio-laptop', 'mistral'])
  })

  it('walks the named tier when one route belongs to several', () => {
    // `mistral/mistral-small` is small's third candidate; asking for the large tier must not walk small's list.
    const { endpoints } = setup({ models: { tiers: {
      small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }, { endpoint: 'mistral', model: 'mistral-small' }] },
      large: { rank: 2, candidates: [{ endpoint: 'mistral', model: 'mistral-small' }, { endpoint: 'mistral', model: 'mistral-large' }] },
    } } })
    expect(endpoints.chain({ provider: 'mistral', model: 'mistral-small' }, { tier: 'large' })).toEqual([
      { provider: 'mistral', model: 'mistral-small' },
      { provider: 'mistral', model: 'mistral-large' },
    ])
    // Without a name: the tier whose head is this route.
    expect(endpoints.chain({ provider: 'mistral', model: 'mistral-small' })[1]).toEqual({ provider: 'mistral', model: 'mistral-large' })
  })

  it('lets one request through the cooldown, not a whole meeting round', () => {
    const { endpoints, advance, config } = setup()
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    advance(config.health.downCooldownMs)
    expect(endpoints.usable('lmstudio')).toBe(true) // a read-only look does not consume the trial
    expect(endpoints.chain({ provider: 'lmstudio', model: 'gemma' })[0]).toEqual({ provider: 'lmstudio', model: 'gemma' })
    // The trial is taken: the next turn in the same round skips the endpoint instead of piling on.
    expect(endpoints.chain({ provider: 'lmstudio', model: 'gemma' })[0]).toEqual({ provider: 'lmstudio-laptop', model: 'gemma' })
  })

  it('falls back to the named tier for a route no tier lists', () => {
    expect(ctl.endpoints.chain({ provider: 'mistral', model: 'unlisted' }, { tier: 'large' })).toEqual([
      { provider: 'mistral', model: 'unlisted' },
      { provider: 'mistral', model: 'mistral-medium-latest' },
    ])
  })
})

describe('policy', () => {
  it('reads free from the legacy list and from an endpoint row', () => {
    const { endpoints } = setup({ endpoints: { mistral: { free: false }, 'lmstudio-laptop': { free: true } } })
    expect(endpoints.isFree('lmstudio')).toBe(true)
    expect(endpoints.isFree('lmstudio-laptop')).toBe(true)
    expect(endpoints.isFree('mistral')).toBe(false)
  })

  it('lists every endpoint with its policy and health', () => {
    const { endpoints } = setup()
    endpoints.markFailure('mistral', 'ECONNREFUSED')
    const rows = endpoints.list()
    expect(rows.map(r => r.route)).toEqual(['lmstudio', 'lmstudio-laptop', 'mistral'])
    expect(rows.find(r => r.route === 'mistral')).toMatchObject({ down: false, failures: 1, lastError: 'ECONNREFUSED', policy: { enabled: true, free: false } })
  })
})

describe('the endpoint list', () => {
  it('lists an endpoint that has only a provider profile, so a freshly saved one is visible', () => {
    const { endpoints, profiles } = setup()
    expect(endpoints.routes()).not.toContain('ait-internal')
    profiles['ait-internal'] = { models: [] }
    expect(endpoints.routes()).toContain('ait-internal')
    expect(endpoints.list().find(e => e.route === 'ait-internal')?.policy.enabled).toBe(true)
  })
})

/** 2026-09-07 is a Monday; the office window below covers 06:00–19:00 on weekdays. */
const MONDAY_9AM = new Date(2026, 8, 7, 9, 0, 0, 0).getTime()
const MONDAY_9PM = new Date(2026, 8, 7, 21, 0, 0, 0).getTime()
const OFFICE = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '06:00', to: '19:00', total: 100_000, rate: 50_000 }

describe('allowances', () => {
  it('says why an endpoint is not usable', () => {
    const { endpoints, book } = setup({ endpoints: { lmstudio: { schedule: [OFFICE] } } }, undefined, MONDAY_9AM)
    expect(endpoints.reason('lmstudio')).toBe('ok')
    book(120_000)
    expect(endpoints.reason('lmstudio')).toBe('exhausted')
    expect(endpoints.usable('lmstudio')).toBe(false)
    // Exhausted is not Down: nothing about the endpoint is broken, so nothing was marked.
    expect(endpoints.isDown('lmstudio')).toBe(false)
  })

  it('sends the turn to the next candidate when the window total is spent', () => {
    const { endpoints, book } = setup({ endpoints: { lmstudio: { schedule: [OFFICE] } } }, undefined, MONDAY_9AM)
    book(120_000)
    const chain = endpoints.chain({ provider: 'lmstudio', model: 'gemma' }, { tier: 'small' })
    expect(chain[0]).toEqual({ provider: 'lmstudio-laptop', model: 'gemma' })
  })

  it('keeps a closed endpoint out for as long as the window holds', () => {
    const { endpoints } = setup({ endpoints: { lmstudio: { schedule: [{ ...OFFICE, closed: true }] } } }, undefined, MONDAY_9AM)
    expect(endpoints.reason('lmstudio')).toBe('closed')
    // The same endpoint outside the window: no rule, no limit.
    const evening = setup({ endpoints: { lmstudio: { schedule: [{ ...OFFICE, closed: true }] } } }, undefined, MONDAY_9PM)
    expect(evening.endpoints.reason('lmstudio')).toBe('ok')
  })

  it('probes an endpoint that is both down and exhausted, so it can come back', async () => {
    const { endpoints, probes, book } = setup({ endpoints: { mistral: { schedule: [OFFICE] } } }, undefined, MONDAY_9AM)
    book(120_000)
    endpoints.markFailure('mistral', '503')
    endpoints.markFailure('mistral', '503')
    await endpoints.probeDown()
    expect(probes).toEqual(['mistral'])
  })

  it('shows the window and what it has used, for the console', () => {
    const { endpoints, book } = setup({ endpoints: { lmstudio: { schedule: [{ ...OFFICE, label: 'office hours' }] } } }, undefined, MONDAY_9AM)
    book(40_000)
    const row = endpoints.list().find(e => e.route === 'lmstudio')!
    expect(row.allowance).toMatchObject({ reason: 'ok', window: 'office hours', rate: 50_000, total: 100_000, used: 40_000 })
  })
})
