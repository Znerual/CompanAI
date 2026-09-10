/** The `companai` settings section: what a write may say, and what a committed change changes. */
import { describe, expect, it } from 'vitest'
import { Config } from '../src/config.ts'
import { validateConfig } from '../src/settings.ts'
import { CompanaiApi } from '../src/api.ts'
import { makeServices } from './harness.ts'

const cfg = (over: Record<string, unknown>) => Config({ dataDir: '/tmp/companai-settings', ...over } as never)

const TIERS = {
  small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }] },
  large: { rank: 2, candidates: [{ endpoint: 'mistral', model: 'mistral-medium-latest' }] },
}

describe('validateConfig', () => {
  it('accepts a config whose every tier has an enabled endpoint', () => {
    expect(() => validateConfig(cfg({ models: { tiers: TIERS } }))).not.toThrow()
  })

  it('refuses a tier whose every candidate is disabled', () => {
    expect(() => validateConfig(cfg({ models: { tiers: TIERS }, endpoints: { mistral: { enabled: false } } })))
      .toThrow(/tier large has no enabled endpoint/)
  })

  it('refuses a config with no usable tier at all', () => {
    expect(() => validateConfig(cfg({ models: {} }))).toThrow(/no model tiers/)
  })

  it('refuses a defaultTier or utilityTier that names no tier', () => {
    expect(() => validateConfig(cfg({ models: { tiers: TIERS, defaultTier: 'huge' } }))).toThrow(/defaultTier "huge" is not a tier/)
    expect(() => validateConfig(cfg({ models: { tiers: TIERS, utilityTier: 'tiny' } }))).toThrow(/utilityTier "tiny" is not a tier/)
  })

  it('refuses health thresholds below one', () => {
    expect(() => validateConfig(cfg({ models: { tiers: TIERS }, health: { failureThreshold: 0 } }))).toThrow(/failureThreshold/)
    expect(() => validateConfig(cfg({ models: { tiers: TIERS }, health: { successThreshold: 0 } }))).toThrow(/successThreshold/)
  })
})

describe('applyConfig', () => {
  it('re-resolves the tiers and re-points the staffing table', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core } = services
    expect(core.models.tiers.map(t => t.name)).toEqual(['default'])
    core.applyConfig(cfg({
      dataDir: core.config.dataDir, processesDir: core.config.processesDir, guidelinesDir: core.config.guidelinesDir,
      specialistsDir: core.config.specialistsDir, pricingPath: core.config.pricingPath,
      models: { tiers: TIERS },
    }))
    expect(core.models.tiers.map(t => t.name)).toEqual(['small', 'large'])
    expect(core.specialists.tiers.map(t => t.name)).toEqual(['small', 'large'])
    expect(core.route()).toEqual({ provider: 'lmstudio', model: 'gemma' })
  })

  it('keeps the paths it booted with', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core } = services
    const before = core.paths.dbPath
    core.applyConfig(cfg({ dataDir: '/tmp/somewhere-else', models: { tiers: TIERS } }))
    expect(core.paths.dbPath).toBe(before)
  })
})

describe('settings ops', () => {
  const api = () => {
    const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
    const { core, engine, decisions, meetings } = services
    return { api: new CompanaiApi(ctx as never, core, engine, decisions, meetings), core }
  }
  const call = (a: CompanaiApi, op: string, params: Record<string, unknown>) => {
    const fn = a.ops.get(op)
    if (!fn) throw new Error(`no op ${op}`)
    return fn(params)
  }

  it('refuses a write to a boot-only field', async () => {
    const { api: a } = api()
    await expect(call(a, 'settings.mutate', { ns: 'companai', ops: [{ op: 'set', path: ['dataDir'], value: '/tmp/elsewhere' }] }))
      .rejects.toThrow(/dataDir is resolved at boot/)
  })

  it('refuses an op with no path and an unknown op name', async () => {
    const { api: a } = api()
    await expect(call(a, 'settings.mutate', { ns: 'companai', ops: [{ op: 'set', path: [], value: 1 }] })).rejects.toThrow(/non-empty path/)
    await expect(call(a, 'settings.mutate', { ns: 'companai', ops: [{ op: 'delete', path: ['autonomy'] }] })).rejects.toThrow(/unknown op delete/)
  })

  it('refuses an endpoint route that is not a slug, and one a tier still names', async () => {
    const { api: a } = api()
    await expect(call(a, 'endpoints.save', { route: 'LM Studio', profile: { baseURL: 'http://x/v1' } })).rejects.toThrow(/lowercase slug/)
    await expect(call(a, 'endpoints.delete', { route: 'test' })).rejects.toThrow(/still a candidate of tier default/)
  })

  it('describes the endpoints, the tiers and the read-only fields even with no settings service mounted', async () => {
    const { api: a } = api()
    const view = await call(a, 'settings.describe', {}) as { namespaces: unknown[]; endpoints: { route: string }[]; tiers: { name: string }[]; boot_only: readonly string[]; available: boolean; embedding_mode: string }
    expect(view.available).toBe(false)
    expect(view.namespaces).toEqual([])
    expect(view.endpoints.map(e => e.route)).toEqual(['lmstudio', 'test', 'test-fallback'])
    expect(view.tiers.map(t => t.name)).toEqual(['default'])
    expect(view.boot_only).toContain('dataDir')
    expect(view.embedding_mode).toBe('lexical')
  })

  it('reports a missing settings service as an error rather than pretending a write happened', async () => {
    const { api: a } = api()
    await expect(call(a, 'settings.mutate', { ns: 'companai', ops: [{ op: 'set', path: ['autonomy'], value: true }] }))
      .rejects.toThrow(/settings service is not available/)
  })
})
