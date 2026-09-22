/** The `companai` configuration: what a write may say, and what a committed change changes. */
import { describe, expect, it } from 'vitest'
import { plainConfig } from '../src/config.ts'
import { checkCompanaiWrite, validateConfig } from '../src/settings.ts'
import { CompanaiApi } from '../src/api.ts'
import { makeServices } from './harness.ts'

const cfg = (over: Record<string, unknown>) => plainConfig({ dataDir: '/tmp/companai-settings', ...over })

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

describe('a console write that would stop the company', () => {
  it('is refused before it is persisted, by the rules the schema cannot express', () => {
    const current = cfg({ models: { tiers: TIERS } })
    // Disabling the only endpoint a tier can run on leaves a stage nothing to staff.
    expect(() => checkCompanaiWrite(current, [{ op: 'set', path: ['endpoints', 'mistral'], value: { enabled: false } }]))
      .toThrow(/has no enabled endpoint/)
  })

  it('lets an ordinary edit through, and reads the path it is written at', () => {
    const current = cfg({ models: { tiers: TIERS } })
    expect(() => checkCompanaiWrite(current, [{ op: 'set', path: ['agents', 'maxParallel'], value: 8 }])).not.toThrow()
    // An unset returns the field to what the composition supplies, which is still a valid company.
    expect(() => checkCompanaiWrite(current, [{ op: 'unset', path: ['endpoints', 'mistral'] }])).not.toThrow()
  })

  it('checks what the write would produce, not what it was handed', () => {
    const current = cfg({ models: { tiers: TIERS } })
    expect(() => checkCompanaiWrite(current, [{ op: 'set', path: ['models', 'defaultTier'], value: 'huge' }]))
      .toThrow(/defaultTier "huge" is not a tier/)
  })
})

describe('settings ops', () => {
  const api = () => {
    const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
    const { core, engine, decisions, meetings, autonomy } = services
    return { api: new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy), core }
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

  it('tests a base URL that has no saved profile yet, with a key that is only used for the call', async () => {
    const { api: a } = api()
    const seen: { url: string; auth?: string }[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      seen.push({ url: String(url), auth: (init?.headers as Record<string, string> | undefined)?.authorization })
      return new Response(JSON.stringify({ data: [{ id: 'qwen3-32b' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    try {
      const r = await call(a, 'endpoints.test', { base_url: 'http://10.0.0.2:3001/api/', api_key: 'secret' }) as { ok: boolean; models: { id: string }[] }
      expect(r.ok).toBe(true)
      expect(r.models.map(m => m.id)).toEqual(['qwen3-32b'])
      expect(seen[0]!.url).toBe('http://10.0.0.2:3001/api/models')
      expect(seen[0]!.auth).toBe('Bearer secret')
    } finally { globalThis.fetch = original }
    // The saved-profile path still says so when there is no row.
    await expect(call(a, 'endpoints.test', { route: 'nope' })).resolves.toMatchObject({ ok: false, error: 'endpoint nope has no provider profile' })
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

  it('measures the disk: every area under the data directory, and the tables inside the store', async () => {
    const { api: a, core } = api()
    const v = await call(a, 'settings.disk', {}) as {
      data_dir: string; total: number
      areas: { id: string; path: string; bytes: number; files: number; missing: boolean }[]
      db: { bytes: number; free_bytes: number; breakdown: boolean; tables: { name: string; bytes: number; rows: number }[] }
      volume: { size: number; free: number } | null
    }
    expect(v.data_dir).toBe(core.paths.dataDir)
    expect(v.areas.map(x => x.id)).toEqual(['db', 'traces', 'artefacts', 'projects', 'workspace'])
    expect(v.areas.find(x => x.id === 'projects')!.path).toBe(core.paths.projectsDir)
    // The store is open, so it has tables and the one the runs live in is among them.
    expect(v.db.tables.map(t => t.name)).toContain('runs')
    // The breakdown is ranked, and the total is the sum of the areas — never more than the volume holds.
    const sizes = v.db.breakdown ? v.db.tables.map(t => t.bytes) : []
    expect([...sizes].sort((x, y) => y - x)).toEqual(sizes)
    expect(v.total).toBe(v.areas.reduce((n, x) => n + x.bytes, 0))
    if (v.volume) expect(v.volume.free).toBeLessThanOrEqual(v.volume.size)
  })

  it('reports a missing settings service as an error rather than pretending a write happened', async () => {
    const { api: a } = api()
    await expect(call(a, 'settings.mutate', { ns: 'companai', ops: [{ op: 'set', path: ['autonomy'], value: true }] }))
      .rejects.toThrow(/settings service is not available/)
  })
})
