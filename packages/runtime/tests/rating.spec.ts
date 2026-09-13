import { describe, expect, it } from 'vitest'
import { artefactContentHash, newId } from '@companai/domain'
import type { Artefact } from '@companai/domain'
import { makeServices } from './harness.ts'

function artefact(core: { store: { artefacts: { put: (a: Artefact) => Artefact } } }, title: string, over: Partial<Artefact> = {}): Artefact {
  const content = `# ${title}`
  return core.store.artefacts.put({
    id: newId('art'), process_id: 'p', stage_id: 'ideation', kind: 'markdown', title, content,
    content_hash: artefactContentHash(content), created_by: 'scientific:demo:default',
    participants: [], lineage: [], tags: [], revision: 0, created_at: Date.now(), ...over,
  } as Artefact)
}

describe('Rating', () => {
  it('records which of two artefacts a person preferred, and why', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const first = artefact(core, 'first attempt', { run_id: 'run_1', project_id: 'proj_1' })
    const second = artefact(core, 'the redo', { run_id: 'run_1', project_id: 'proj_1' })
    const rating = core.rate({ preferred_id: second.id, rejected_id: first.id, reason: 'cites the search it actually ran' })
    expect(rating.preferred_id).toBe(second.id)
    expect(rating.rejected_id).toBe(first.id)
    expect(rating.reason).toBe('cites the search it actually ran')
    expect(rating.run_id).toBe('run_1')
    expect(rating.project_id).toBe('proj_1')
  })

  it('says a person said it, and says when the company said it instead', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const a = artefact(core, 'work')
    expect(core.rate({ preferred_id: a.id }).provenance).toBe('human')
    expect(core.rate({ preferred_id: a.id, rated_by: 'human:you' }).provenance).toBe('human')
    expect(core.rate({ preferred_id: a.id, rated_by: 'management:proj:default' }).provenance).toBe('role')
    expect(core.rate({ preferred_id: a.id, rated_by: 'policy:autonomy' }).provenance).toBe('policy')
  })

  it('allows a bare endorsement, with nothing to compare it to', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const a = artefact(core, 'good work')
    const rating = core.rate({ preferred_id: a.id })
    expect(rating.rejected_id).toBeUndefined()
  })

  it('refuses an artefact preferred over itself, and an artefact that does not exist', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const a = artefact(core, 'work')
    expect(() => core.rate({ preferred_id: a.id, rejected_id: a.id })).toThrow(/itself/)
    expect(() => core.rate({ preferred_id: 'art_nope' })).toThrow()
  })

  it('leaves the artefact itself untouched: a rating is a fact about the work, not part of it', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const a = artefact(core, 'work')
    core.rate({ preferred_id: a.id, reason: 'clear' })
    const after = core.store.artefacts.require(a.id)
    expect(after.content_hash).toBe(a.content_hash)
    expect(after.updated_at).toBe(a.updated_at)
  })

  it('is readable from either side of the comparison', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const first = artefact(core, 'first')
    const second = artefact(core, 'second')
    core.rate({ preferred_id: second.id, rejected_id: first.id })
    expect(core.store.ratings.list({ preferred_id: second.id })).toHaveLength(1)
    expect(core.store.ratings.list({ rejected_id: first.id })).toHaveLength(1)
  })

  it('is written to the audit log with who said it', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const core = services.core
    const a = artefact(core, 'work')
    core.rate({ preferred_id: a.id, rated_by: 'human:you', reason: 'good' })
    const events = core.store.audit.list({ type: 'artefact/rated' })
    expect(events).toHaveLength(1)
    expect(events[0]!.actor).toBe('human:you')
    expect(events[0]!.payload).toMatchObject({ provenance: 'human', reason: 'good' })
  })
})
