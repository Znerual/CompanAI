/** Routing config: the read-side migration from the old single-route shape to Tiers of Candidates. */
import { describe, expect, it } from 'vitest'
import { plainConfig, embeddingMode, endpointPolicy, endpointRoutes, resolveModels } from '../src/config.ts'

const config = (models: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  plainConfig({ dataDir: '/tmp/companai-routing', models, ...rest })

describe('resolveModels', () => {
  it('reads a tier dict in rank order, with the head route from the first candidate', () => {
    const m = resolveModels(config({
      tiers: {
        large: { rank: 3, candidates: [{ endpoint: 'mistral', model: 'mistral-medium-latest' }] },
        small: { rank: 1, description: 'local', candidates: [{ endpoint: 'lmstudio', model: 'gemma' }, { endpoint: 'mistral', model: 'mistral-small' }] },
        medium: { rank: 2, candidates: [{ endpoint: 'lmstudio', model: 'qwen' }] },
      },
    }).models)
    expect(m.tiers.map(t => t.name)).toEqual(['small', 'medium', 'large'])
    expect(m.tiers[0]!.description).toBe('local')
    expect(m.tiers[0]!.provider).toBe('lmstudio')
    expect(m.tiers[0]!.model).toBe('gemma')
    expect(m.tiers[0]!.candidates).toEqual([{ provider: 'lmstudio', model: 'gemma' }, { provider: 'mistral', model: 'mistral-small' }])
    // No defaultTier named and no legacy primary: the smallest tier answers the plain calls.
    expect(m.defaultTier.name).toBe('small')
    expect(m.primary).toEqual({ provider: 'lmstudio', model: 'gemma' })
    expect(m.fallback).toEqual({ provider: 'mistral', model: 'mistral-small' })
    expect(m.utilityTier.name).toBe('small')
  })

  it('migrates the legacy tier array: array order becomes rank, one route becomes one candidate', () => {
    const m = resolveModels(config({
      primary: { provider: 'lmstudio', model: 'qwen' },
      tiers: [
        { name: 'small', provider: 'lmstudio', model: 'gemma', description: 'coordination' },
        { name: 'medium', provider: 'lmstudio', model: 'qwen' },
        { name: 'large', provider: 'mistral', model: 'mistral-medium-latest' },
      ],
    }).models)
    expect(m.tiers.map(t => [t.name, t.rank])).toEqual([['small', 1], ['medium', 2], ['large', 3]])
    expect(m.tiers[0]!.candidates).toEqual([{ provider: 'lmstudio', model: 'gemma' }])
    // The tier holding the legacy primary route is the default tier.
    expect(m.defaultTier.name).toBe('medium')
    expect(m.primary).toEqual({ provider: 'lmstudio', model: 'qwen' })
  })

  it('builds one tier from the legacy primary and fallback routes when no tier is configured', () => {
    const m = resolveModels(config({ primary: { provider: 'test', model: 'fake-model' }, fallback: { provider: 'test-fallback', model: 'fake-model' } }).models)
    expect(m.tiers).toHaveLength(1)
    expect(m.tiers[0]!.name).toBe('default')
    expect(m.tiers[0]!.candidates).toEqual([{ provider: 'test', model: 'fake-model' }, { provider: 'test-fallback', model: 'fake-model' }])
    expect(m.fallback).toEqual({ provider: 'test-fallback', model: 'fake-model' })
  })

  it('appends the legacy fallback route to the default tier when the tiers do not name it', () => {
    const m = resolveModels(config({
      primary: { provider: 'lmstudio', model: 'gemma' },
      fallback: { provider: 'mistral', model: 'mistral-small' },
      tiers: { small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }] } },
    }).models)
    expect(m.defaultTier.candidates).toEqual([{ provider: 'lmstudio', model: 'gemma' }, { provider: 'mistral', model: 'mistral-small' }])
    expect(m.fallback).toEqual({ provider: 'mistral', model: 'mistral-small' })
  })

  it('does not duplicate a fallback route a tier already lists', () => {
    const m = resolveModels(config({
      primary: { provider: 'lmstudio', model: 'gemma' },
      fallback: { provider: 'lmstudio', model: 'gemma' },
      tiers: { small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }] } },
    }).models)
    expect(m.defaultTier.candidates).toEqual([{ provider: 'lmstudio', model: 'gemma' }])
    expect(m.fallback).toBeUndefined()
  })

  it('honours defaultTier and utilityTier by name', () => {
    const m = resolveModels(config({
      defaultTier: 'medium', utilityTier: 'small',
      tiers: {
        small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }] },
        medium: { rank: 2, candidates: [{ endpoint: 'lmstudio', model: 'qwen' }] },
      },
    }).models)
    expect(m.defaultTier.name).toBe('medium')
    expect(m.primary).toEqual({ provider: 'lmstudio', model: 'qwen' })
    expect(m.utilityTier.name).toBe('small')
    expect(m.utility).toEqual({ provider: 'lmstudio', model: 'gemma' })
  })

  it('drops a tier with no usable candidate and rejects a config with nothing left', () => {
    const m = resolveModels(config({
      tiers: { small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }] }, ghost: { rank: 2 } },
    }).models)
    expect(m.tiers.map(t => t.name)).toEqual(['small'])
    expect(() => resolveModels(config({ tiers: { ghost: { rank: 1 } } }).models)).toThrow(/no model tiers/)
  })
})

describe('endpoint policy', () => {
  it('defaults an unwritten endpoint to enabled and metered', () => {
    const c = config({ primary: { provider: 'lmstudio', model: 'gemma' } })
    expect(endpointPolicy(c, 'whatever')).toEqual({ enabled: true, free: false, schedule: [] })
  })

  it('reads the legacy freeProviders list as free: true', () => {
    const c = config({ primary: { provider: 'lmstudio', model: 'gemma' } }, { freeProviders: ['lmstudio'] })
    expect(endpointPolicy(c, 'lmstudio').free).toBe(true)
    expect(endpointPolicy(c, 'mistral').free).toBe(false)
  })

  it('marks an endpoint free from its row, and keeps the legacy list free even when a row exists', () => {
    const c = config({ primary: { provider: 'lmstudio', model: 'gemma' } }, {
      freeProviders: ['lmstudio'],
      endpoints: { lmstudio: { enabled: false }, 'lmstudio-laptop': { free: true, displayName: 'Laptop', enabled: false } },
    })
    // The schema materializes `free: false` on every row, so the row must not be able to silence the legacy list:
    // metering hardware that costs nothing would block runs on a budget cap. Removal from `freeProviders` is the
    // way to start metering a route.
    expect(endpointPolicy(c, 'lmstudio')).toEqual({ enabled: false, free: true, schedule: [] })
    expect(endpointPolicy(c, 'lmstudio-laptop')).toEqual({ enabled: false, free: true, displayName: 'Laptop', schedule: [] })
    expect(endpointPolicy(config({ primary: { provider: 'p', model: 'm' } }, { freeProviders: [], endpoints: { mistral: { free: false } } }), 'mistral').free).toBe(false)
  })

  it('lists every endpoint a tier or a policy row names', () => {
    const c = config({ tiers: { small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }, { endpoint: 'mistral', model: 'mistral-small' }] } } }, { endpoints: { 'lmstudio-laptop': { enabled: false } }, freeProviders: [] })
    expect(endpointRoutes(c, resolveModels(c.models))).toEqual(['lmstudio', 'lmstudio-laptop', 'mistral'])
  })
})

describe('embeddingMode', () => {
  it('prefers mode, falls back to the old provider field, then to lexical', () => {
    expect(embeddingMode(config({ primary: { provider: 'p', model: 'm' } }, { embeddings: { mode: 'local' } }).embeddings)).toBe('local')
    expect(embeddingMode(config({ primary: { provider: 'p', model: 'm' } }, { embeddings: { provider: 'openai-compatible' } }).embeddings)).toBe('openai-compatible')
    expect(embeddingMode(config({ primary: { provider: 'p', model: 'm' } }, { embeddings: {} }).embeddings)).toBe('lexical')
  })
})
