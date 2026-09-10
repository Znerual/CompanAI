import { describe, expect, it } from 'vitest'
import { CompanaiStore } from '@companai/store'
import * as runctx from '../src/runcontext.ts'

function run(context: Record<string, unknown> = {}) {
  const store = CompanaiStore.memory()
  const r = store.runs.put({
    id: 'run_1', process_id: 'p', process_version: '1.0', state: 'running', completed_stages: [], participants: [],
    run_context: context, stage_attempt: {}, created_at: 1, updated_at: 1,
  })
  return { store, r }
}

describe('run context', () => {
  it('patches named keys and leaves the rest of the context alone', () => {
    const { store } = run({ topic: 'a slice', abstracts: { discover: 'found three options' } })
    const next = runctx.patch(store, 'run_1', c => ({ abstracts: { ...(c.abstracts ?? {}), decide: 'took the second' } }))
    expect(next.run_context.topic).toBe('a slice')
    expect(next.run_context.abstracts).toEqual({ discover: 'found three options', decide: 'took the second' })
    expect(runctx.read(store.runs.require('run_1')).abstracts?.decide).toBe('took the second')
  })

  it('clears a key when the patch sets it to undefined', () => {
    const { store } = run({ deferred: true, topic: 'later' })
    const next = runctx.patch(store, 'run_1', { deferred: undefined })
    expect('deferred' in next.run_context).toBe(false)
    expect(next.run_context.topic).toBe('later')
  })

  it('reads questions in both shapes, so a run written before they were records still answers', () => {
    const { r } = run({ open_questions: ['[discover/interview] Which segment first?', { id: 'q_1', text: 'Budget?', stage_id: 'decide', step_id: 'plan', actor: 'management:p:default', asked_at: 5 }] })
    const qs = runctx.questions(r)
    expect(qs).toHaveLength(2)
    expect(qs[0]).toMatchObject({ id: 'legacy_0', text: 'Which segment first?', stage_id: 'discover', step_id: 'interview', actor: 'unknown' })
    expect(qs[1]!.actor).toBe('management:p:default')
  })

  it('keeps the engine bookkeeping behind the seam and normalises questions on the way out', () => {
    const { r } = run({
      topic: 'a slice', open_questions: ['[a/b] legacy?'],
      pending_effect: { effect: 'apply_topology', stage_id: 'decide', decided_by: 'chairman' },
      restart_recoveries: 2,
    })
    const v = runctx.view(r)
    expect(v.topic).toBe('a slice')
    expect(v.open_questions[0]!.text).toBe('legacy?')
    expect(v.pending_effect).toBeUndefined()
    expect(v.restart_recoveries).toBeUndefined()
  })
})
