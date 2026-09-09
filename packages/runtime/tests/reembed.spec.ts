import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'
import { reembedAll, reembedIfModelChanged } from '../src/reembed.ts'
import { CachedEmbeddings, LexicalEmbeddings, createEmbeddings } from '../src/embeddings.ts'
import type { Embeddings } from '../src/embeddings.ts'

async function waitJob(core: ReturnType<typeof makeServices>['services']['core'], id: string) {
  for (let i = 0; i < 300; i++) {
    const j = core.store.jobs.require(id)
    if (j.status === 'done' || j.status === 'failed') return j
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error('re-embed job did not finish')
}

/** An embeddings provider whose identity and dimension we control, counting how often it is asked. */
function fake(signature: string, dim: number): Embeddings & { calls: number } {
  return {
    dim, calls: 0,
    signature: () => signature,
    describe: () => `fake ${signature}`,
    async embed(text: string) { this.calls++; const v = new Float32Array(dim); v[0] = text.length / 100; return v },
  }
}

describe('an embedding-model change re-embeds the corpus', () => {
  it('does nothing while the signature matches, and marks an empty company without work', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core } = services
    const first = reembedIfModelChanged(core)
    expect(first).toMatchObject({ started: false })
    expect((first as { reason: string }).reason).toContain('empty corpus')
    // second boot on the same model: still nothing
    expect(reembedIfModelChanged(core)).toMatchObject({ started: false, reason: expect.stringContaining('already embedded') })
  })

  it('re-embeds every memory and annotated catalogue entry when the model changes, and records it', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core } = services
    core.specialists.createProject({ id: 'p', display_name: 'P' })
    const inst = core.specialists.resolveActor('scientific', 'p').instance!
    await core.specialists.remember(inst.id, { title: 'A lesson', content: 'Baselines first.' })
    await core.specialists.remember(inst.id, { title: 'Another', content: 'Cite the artefact.' })
    const { entry } = core.store.catalogue.upsert({ path: '/tmp/x.md', kind: 'document', hash: 'h1', title: 'x', root: '/tmp' } as never)
    core.store.catalogue.annotate(entry.id, { summary: 'A document about funding', tags: ['funding'] } as never, await core.embeddings.embed('x'))
    core.store.catalogue.upsert({ path: '/tmp/unannotated.md', kind: 'document', hash: 'h2', title: 'u', root: '/tmp' } as never)
    // Mark the current model as the corpus's, and let that first pass finish before swapping under it.
    const initial = reembedIfModelChanged(core)
    if (initial.started) await waitJob(core, initial.job)

    // swap the model: same store, different provider identity
    const next = fake('local:new-model', 384)
    core.embeddings = next as never
    const decision = reembedIfModelChanged(core)
    expect(decision).toMatchObject({ started: true })
    const done = await waitJob(core, (decision as { job: string }).job)
    expect(done.status).toBe('done')
    // two memories and the ONE annotated entry — an unannotated entry has no vector to convert
    expect(next.calls).toBe(3)
    const event = core.store.audit.list({ type: 'embeddings/reindexed', desc: true, limit: 1 })[0]!
    expect(event.payload).toMatchObject({ to: 'local:new-model', memories: 2, entries: 1, failed: 0 })
    // and the new signature is remembered, so the next boot is quiet
    expect(reembedIfModelChanged(core)).toMatchObject({ started: false })
  })

  it('keeps going when one item cannot be embedded', async () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const { core } = services
    core.specialists.createProject({ id: 'p2', display_name: 'P2' })
    const inst = core.specialists.resolveActor('scientific', 'p2').instance!
    await core.specialists.remember(inst.id, { title: 'Good', content: 'fine' })
    await core.specialists.remember(inst.id, { title: 'Bad', content: 'boom' })
    let n = 0
    core.embeddings = { dim: 8, signature: () => 'x', describe: () => 'x', async embed(t: string) { if (++n === 1) throw new Error('model gone'); const v = new Float32Array(8); v[0] = t.length; return v } } as never
    const result = await reembedAll(core)
    expect(result).toMatchObject({ memories: 2, failed: 1 })
  })

  it('every provider states an identity, and the cache passes it through', () => {
    expect(new LexicalEmbeddings().signature()).toBe('lexical:512')
    expect(new CachedEmbeddings(new LexicalEmbeddings()).signature()).toBe('lexical:512')
    const ctx = { logger: { info() {}, warn() {}, error() {} } } as never
    expect(createEmbeddings(ctx, { provider: 'local', model: 'Xenova/x' } as never).signature()).toBe('local:Xenova/x')
    expect(createEmbeddings(ctx, { provider: 'openai-compatible', baseURL: 'http://x/v1', model: 'nomic' } as never).signature()).toBe('openai-compatible:nomic')
  })
})
