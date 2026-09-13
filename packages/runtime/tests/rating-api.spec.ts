/** The ops the console's rating control calls, and the audit they leave behind. */
import { describe, expect, it } from 'vitest'
import { artefactContentHash, newId } from '@companai/domain'
import type { Artefact } from '@companai/domain'
import { CompanaiApi, READ_OPS } from '../src/api.ts'
import { makeServices } from './harness.ts'

type Any = Record<string, any>

function api() {
  const { services, ctx } = makeServices(async () => ({ text: 'ok' }))
  const { core, engine, decisions, meetings, autonomy } = services
  const a = new CompanaiApi(ctx as never, core, engine, decisions, meetings, autonomy)
  const call = async (op: string, params: Record<string, unknown> = {}) => {
    const fn = a.ops.get(op)
    if (!fn) throw new Error(`no op ${op}`)
    return fn(params)
  }
  const artefact = (title: string): Artefact => {
    const content = `# ${title}`
    return core.store.artefacts.put({
      id: newId('art'), process_id: 'p', stage_id: 'ideation', run_id: 'run_1', kind: 'markdown', title, content,
      content_hash: artefactContentHash(content), created_by: 'scientific:demo:default',
      participants: [], lineage: [], tags: [], revision: 0, created_at: Date.now(),
    } as Artefact)
  }
  return { call, core, artefact }
}

describe('artefacts.rate', () => {
  it('records the comparison the console offers at a reworked deliverable', async () => {
    const { call, artefact } = api()
    const first = artefact('first attempt')
    const redo = artefact('the redo')
    const rating = await call('artefacts.rate', { preferred_id: redo.id, rejected_id: first.id, reason: 'cites the search it ran' }) as Any
    expect(rating.preferred_id).toBe(redo.id)
    expect(rating.rejected_id).toBe(first.id)
    expect(rating.provenance).toBe('human')
    expect(rating.run_id).toBe('run_1')
  })

  it('reads back from either side, which is what each artefact row shows', async () => {
    const { call, artefact } = api()
    const first = artefact('first attempt')
    const redo = artefact('the redo')
    await call('artefacts.rate', { preferred_id: redo.id, rejected_id: first.id })
    expect((await call('artefacts.ratings', { artefact_id: redo.id }) as Any[])).toHaveLength(1)
    expect((await call('artefacts.ratings', { artefact_id: first.id }) as Any[])).toHaveLength(1)
    expect((await call('artefacts.ratings', {}) as Any[])).toHaveLength(1)
  })

  it('takes a bare endorsement, which is all the artefact page can offer', async () => {
    const { call, artefact } = api()
    const only = artefact('good work')
    const rating = await call('artefacts.rate', { preferred_id: only.id, reason: 'clear and short' }) as Any
    expect(rating.rejected_id).toBeUndefined()
  })

  it('refuses what the console must not send', async () => {
    const { call, artefact } = api()
    const a = artefact('work')
    await expect(call('artefacts.rate', { preferred_id: a.id, rejected_id: a.id })).rejects.toThrow(/itself/)
    await expect(call('artefacts.rate', {})).rejects.toThrow(/preferred_id required/)
  })

  it('is a write, so it is audited as a user action; reading ratings is not', async () => {
    const { call, core, artefact } = api()
    const a = artefact('work')
    expect(READ_OPS.test('artefacts.rate')).toBe(false)
    expect(READ_OPS.test('artefacts.ratings')).toBe(true)
    await call('artefacts.rate', { preferred_id: a.id, reason: 'good' })
    expect(core.store.audit.list({ type: 'artefact/rated' })).toHaveLength(1)
  })

  it('records who the console was acting as when the human rated as a role', async () => {
    const { call, core, artefact } = api()
    const a = artefact('work')
    const rating = await call('artefacts.rate', { preferred_id: a.id, rated_by: 'management:proj:default' }) as Any
    expect(rating.provenance).toBe('role')
  })
})
