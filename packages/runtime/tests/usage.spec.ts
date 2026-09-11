/** `usage.series`: the labels the Usage pane draws, and what it does with a project that is gone. */
import { describe, expect, it } from 'vitest'
import { CompanaiApi } from '../src/api.ts'
import { makeServices } from './harness.ts'

interface SeriesReply {
  bucket: string
  buckets: number[]
  series: { key: string | null; label: string; removed: boolean; free: boolean; totals: { input_tokens: number; entries: number } }[]
  total: { input_tokens: number; entries: number }
}

function api(overrides: Record<string, unknown> = {}) {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }), {}, overrides)
  const { core, engine, decisions, meetings, autonomy } = services
  const a = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
  // Ops may answer synchronously and reject by throwing; the wrapper makes both shapes awaitable.
  const call = async (op: string, params: Record<string, unknown> = {}) => {
    const fn = a.ops.get(op)
    if (!fn) throw new Error(`no op ${op}`)
    return fn(params)
  }
  const meter = (provider: string, model: string, project: string | undefined, input: number) =>
    core.store.ledger.add({ kind: 'actual', ...(project ? { project_id: project } : {}), provider, model, input_tokens: input, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.01 })
  return { call, core, meter }
}

describe('usage.series', () => {
  it('names the projects, keeps the unattributed rows, and adds up to the total', async () => {
    const { call, core, meter } = api()
    core.specialists.createProject({ id: 'alpha', display_name: 'Alpha Delivery', process_ids: [] })
    meter('lmstudio', 'qwen3-30b', 'alpha', 1000)
    meter('lmstudio', 'qwen3-30b', undefined, 400)
    const r = await call('usage.series', { group_by: 'project', bucket: 'day' }) as SeriesReply
    expect(r.series.map(s => s.label)).toEqual(['Alpha Delivery', 'Unattributed'])
    expect(r.series.find(s => s.key === null)!.totals.input_tokens).toBe(400)
    expect(r.total.input_tokens).toBe(1400)
  })

  it('marks a project the ledger outlived as removed instead of hiding its history', async () => {
    const { call, meter } = api()
    meter('lmstudio', 'qwen3-30b', 'prj_gone', 500)
    const r = await call('usage.series', { group_by: 'project', bucket: 'day' }) as SeriesReply
    expect(r.series[0]).toMatchObject({ key: 'prj_gone', label: 'prj_gone', removed: true })
  })

  it('labels an Endpoint by its policy name and says whether it is free', async () => {
    const { call, meter } = api({ endpoints: { lmstudio: { enabled: true, free: true, displayName: 'Studio upstairs' } } })
    meter('lmstudio', 'qwen3-30b', undefined, 100)
    meter('mistral', 'mistral-large', undefined, 100)
    const r = await call('usage.series', { group_by: 'endpoint', bucket: 'day' }) as SeriesReply
    expect(r.series.find(s => s.key === 'lmstudio')).toMatchObject({ label: 'Studio upstairs', free: true })
    expect(r.series.find(s => s.key === 'mistral')).toMatchObject({ label: 'mistral', free: false })
  })

  it('narrows to one Endpoint and one model when both are pinned', async () => {
    const { call, meter } = api()
    meter('lmstudio', 'qwen3-30b', 'alpha', 100)
    meter('lmstudio', 'other-model', 'alpha', 100)
    meter('mistral', 'qwen3-30b', 'alpha', 100)
    const r = await call('usage.series', { group_by: 'project', provider: 'lmstudio', model: 'qwen3-30b', bucket: 'day' }) as SeriesReply
    expect(r.total).toMatchObject({ input_tokens: 100, entries: 1 })
  })

  it('refuses a grouping and a bucket it cannot serve', async () => {
    const { call } = api()
    await expect(call('usage.series', { group_by: 'persona' })).rejects.toThrow(/group_by must be project, endpoint or model/)
    await expect(call('usage.series', { bucket: 'fortnight' })).rejects.toThrow(/bucket must be auto, hour, day or week/)
  })
})
