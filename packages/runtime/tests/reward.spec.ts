import { describe, expect, it } from 'vitest'
import { attemptLabel, trajectories } from '../src/reward.ts'
import { makeServices } from './harness.ts'
import type { Companai } from '../src/core.ts'
import type { Trace } from '@companai/domain'

function core(): Companai {
  return makeServices(async () => ({ text: 'ok' })).services.core
}

/** A stage that was worked on: one StageRun, one StepRun under it, and the Traces the turns produced. */
function attempt(c: Companai, over: { run_id: string; stage_id: string; attempt: number; traces?: number; step?: Record<string, unknown> }): { stageRunId: string; stepRunId: string } {
  const stageRun = c.store.stageRuns.put({ id: `stg_${over.run_id}_${over.attempt}`, run_id: over.run_id, stage_id: over.stage_id, attempt: over.attempt, state: 'done', artefact_ids: [], cost_usd: 0, started_at: 1000 * over.attempt } as never)
  const stepRun = c.store.stepRuns.put({
    id: `stp_${over.run_id}_${over.attempt}`, stage_run_id: stageRun.id, run_id: over.run_id, step_id: 'draft', actor: 'scientific:p:default',
    state: 'done', artefact_ids: [], cost_usd: 0, input_tokens: 0, output_tokens: 0,
    tool_calls: 4, tools_used: { search: 4 }, tool_errors: 1, tools_failed: { search: 1 }, tool_refusals: 0,
    started_at: 1000 * over.attempt, ...over.step,
  } as never)
  for (let i = 0; i < (over.traces ?? 2); i++) {
    c.store.traces!.append({
      at: 1000 * over.attempt + i,
      request: { provider: 'ait-internal', model: 'qwen3.8-flash-next', messages_hash: c.store.traces!.intern('messages', `[${over.attempt}:${i}]`) },
      parts: [{ type: 'text', text: `turn ${i}` }], finish: 'stop', agent_loop: true, seq: i,
      run_id: over.run_id, stage_id: over.stage_id, stage_run_id: stageRun.id, step_run_id: stepRun.id,
    } as Omit<Trace, 'id' | 'at'>)
  }
  return { stageRunId: stageRun.id, stepRunId: stepRun.id }
}

/**
 * A gate speaking. `at` is set explicitly where a test depends on the order of two decisions: `append` stamps the
 * wall clock, and two decisions written in the same millisecond make the window that separates one Attempt's gate
 * from the next Attempt's ambiguous — which is a flaky test, not a flaky rule.
 */
function decide(c: Companai, over: { run_id: string; stage_id: string; outcome: string; decided_by: string; reason?: string; at?: number; stage_run_id?: string }) {
  const record = c.store.decisions.append({
    proposal_id: `prop_${over.run_id}`, run_id: over.run_id, process_id: 'proc', stage_id: over.stage_id,
    outcome: over.outcome as never, decided_by: over.decided_by, reason: over.reason ?? 'because',
    ...(over.stage_run_id ? { stage_run_id: over.stage_run_id } : {}),
    delta: [{ op: 'replace', path: '/title', value: 'A better title', old: 'A title' }],
  } as never)
  if (over.at === undefined) return record
  c.store.db.prepare("UPDATE decisions SET data = json_set(data, '$.created_at', ?), created_at = ? WHERE id = ?").run(over.at, over.at, record.id)
  return { ...record, created_at: over.at }
}

describe('which Attempt a decision judged', () => {
  it('joins by the Attempt the decision names, not by when it was written', () => {
    const c = core()
    const first = attempt(c, { run_id: 'run_j', stage_id: 'draft', attempt: 1 })
    const second = attempt(c, { run_id: 'run_j', stage_id: 'draft', attempt: 2 })
    // Both gates in the same millisecond, and written in the opposite order to the Attempts they judged: the exact
    // case the time window gets wrong and cannot notice.
    decide(c, { run_id: 'run_j', stage_id: 'draft', outcome: 'approved', decided_by: 'human', reason: 'the rework reads well', at: 5000, stage_run_id: second.stageRunId })
    decide(c, { run_id: 'run_j', stage_id: 'draft', outcome: 'blocked', decided_by: 'human', reason: 'thin evidence', at: 5000, stage_run_id: first.stageRunId })

    expect(attemptLabel(c, first.stageRunId)!.outcome, 'the first Attempt was blocked, whenever the record was written').toBe('blocked')
    expect(attemptLabel(c, second.stageRunId)!.outcome).toBe('approved')
  })

  it('falls back to the window for records written before a decision could name its Attempt', () => {
    const c = core()
    const first = attempt(c, { run_id: 'run_o', stage_id: 'draft', attempt: 1 })
    const second = attempt(c, { run_id: 'run_o', stage_id: 'draft', attempt: 2 })
    // No `stage_run_id`: the shape every record in the chain had until now.
    decide(c, { run_id: 'run_o', stage_id: 'draft', outcome: 'blocked', decided_by: 'human', at: 1500 })
    decide(c, { run_id: 'run_o', stage_id: 'draft', outcome: 'approved', decided_by: 'human', at: 2500 })

    expect(attemptLabel(c, first.stageRunId)!.outcome).toBe('blocked')
    expect(attemptLabel(c, second.stageRunId)!.outcome).toBe('approved')
  })

  it('does not let the window steal a decision that names another Attempt', () => {
    const c = core()
    const first = attempt(c, { run_id: 'run_m', stage_id: 'draft', attempt: 1 })
    const second = attempt(c, { run_id: 'run_m', stage_id: 'draft', attempt: 2 })
    // Written inside the first Attempt's window, and about the second. The first Attempt has no label at all,
    // which is the honest answer: nothing judged it.
    decide(c, { run_id: 'run_m', stage_id: 'draft', outcome: 'approved', decided_by: 'human', at: 1500, stage_run_id: second.stageRunId })

    expect(attemptLabel(c, first.stageRunId)!.outcome, 'a label about different work is worse than no label').toBeUndefined()
    expect(attemptLabel(c, second.stageRunId)!.outcome).toBe('approved')
  })
})

describe('what an Attempt was worth as a lesson', () => {
  it('carries the gate outcome, who decided it, and why', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    decide(c, { run_id: 'run_1', stage_id: 'draft', outcome: 'approved', decided_by: 'human', reason: 'reads well' })
    const label = attemptLabel(c, stageRunId)!
    expect(label.outcome).toBe('approved')
    expect(label.decided_by).toBe('human')
    expect(label.reason).toBe('reads well')
    expect(label.attempt).toBe(1)
  })

  it('says who decided it, because a company that learns from its own opinions only becomes surer of them', () => {
    const c = core()
    const a = attempt(c, { run_id: 'run_h', stage_id: 'draft', attempt: 1 })
    decide(c, { run_id: 'run_h', stage_id: 'draft', outcome: 'approved', decided_by: 'human:laurenz' })
    expect(attemptLabel(c, a.stageRunId)!.provenance).toBe('human')

    const b = attempt(c, { run_id: 'run_p', stage_id: 'draft', attempt: 1 })
    decide(c, { run_id: 'run_p', stage_id: 'draft', outcome: 'auto_approved', decided_by: 'policy' })
    expect(attemptLabel(c, b.stageRunId)!.provenance).toBe('policy')

    const d = attempt(c, { run_id: 'run_r', stage_id: 'draft', attempt: 1 })
    decide(c, { run_id: 'run_r', stage_id: 'draft', outcome: 'approved', decided_by: 'scientific:p:default' })
    expect(attemptLabel(c, d.stageRunId)!.provenance).toBe('role')
  })

  it('keeps what the human changed about the work, which is a demonstration of what better looks like', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    decide(c, { run_id: 'run_1', stage_id: 'draft', outcome: 'amended', decided_by: 'human' })
    expect(attemptLabel(c, stageRunId)!.delta).toEqual([{ op: 'replace', path: '/title', value: 'A better title', old: 'A title' }])
  })

  it('keeps what went wrong on the way, and whether the persona reported the way it was told to', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1, step: { submit_schema_valid: false } })
    decide(c, { run_id: 'run_1', stage_id: 'draft', outcome: 'blocked', decided_by: 'human' })
    const label = attemptLabel(c, stageRunId)!
    expect(label.execution).toMatchObject({ tool_calls: 4, tool_errors: 1, tool_refusals: 0, tools_failed: { search: 1 } })
    expect(label.execution.submit_schema_valid).toBe(false)
  })

  it('gives the second attempt the decision that judged it, not the one that blocked the first', () => {
    const c = core()
    const first = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    c.store.stageRuns.put({ ...c.store.stageRuns.get(first.stageRunId)!, started_at: 1_000 } as never)
    decide(c, { run_id: 'run_1', stage_id: 'draft', outcome: 'blocked', decided_by: 'human', reason: 'thin', at: 2_000 })
    // The rework starts after the block, and is judged by its own gate.
    const second = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 2 })
    c.store.stageRuns.put({ ...c.store.stageRuns.get(second.stageRunId)!, started_at: 3_000 } as never)
    decide(c, { run_id: 'run_1', stage_id: 'draft', outcome: 'approved', decided_by: 'human', reason: 'better', at: 4_000 })
    expect(attemptLabel(c, first.stageRunId)!.outcome).toBe('blocked')
    expect(attemptLabel(c, second.stageRunId)!.outcome).toBe('approved')
  })

  it('does not hand a failed attempt the next attempt’s verdict', () => {
    const c = core()
    // Attempt 1 fell over without ever reaching a gate; attempt 2 was approved an hour later.
    const first = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    c.store.stageRuns.put({ ...c.store.stageRuns.get(first.stageRunId)!, started_at: 1_000, state: 'failed', ended_at: 1_500 } as never)
    const second = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 2 })
    c.store.stageRuns.put({ ...c.store.stageRuns.get(second.stageRunId)!, started_at: 5_000 } as never)
    decide(c, { run_id: 'run_1', stage_id: 'draft', outcome: 'approved', decided_by: 'human', reason: 'the rework is good', at: 6_000 })
    expect(attemptLabel(c, first.stageRunId)!.outcome).toBeUndefined()
    expect(attemptLabel(c, second.stageRunId)!.outcome).toBe('approved')
  })

  it('calls a jury decision a jury’s, though a jury never signs its own name', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_j', stage_id: 'draft', attempt: 1 })
    // `juryDecide` decides in the name of an authorized juror; what marks it is that the votes are on the record.
    c.store.decisions.append({
      proposal_id: 'prop_j', run_id: 'run_j', process_id: 'proc', stage_id: 'draft',
      outcome: 'approved', decided_by: 'scientific:p:default', reason: 'jury unanimous: …', delta: [],
      jury: { votes: [{ vote: 'approve', role: 'scientific', rationale: 'sound' }] },
    } as never)
    expect(attemptLabel(c, stageRunId)!.provenance).toBe('jury')
  })

  it('gives a failed attempt no ratings rather than every rating on the stage', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    // This attempt published nothing; the rating is about what a later attempt produced.
    c.store.ratings.put({ id: 'rat_1', preferred_id: 'art_from_attempt_2', reason: 'good', rated_by: 'human', provenance: 'human', run_id: 'run_1', stage_id: 'draft', created_at: 5 } as never)
    expect(attemptLabel(c, stageRunId)!.ratings).toEqual([])
  })

  it('says an attempt nobody judged is unjudged rather than inventing an outcome for it', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    const label = attemptLabel(c, stageRunId)!
    expect(label.outcome).toBeUndefined()
    expect(label.provenance).toBeUndefined()
    expect(label.execution.tool_calls).toBe(4)
  })

  it('carries what a person said about the artefacts, as an order rather than a score', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1 })
    c.store.stageRuns.put({ ...c.store.stageRuns.get(stageRunId)!, artefact_ids: ['art_2'] } as never)
    c.store.ratings.put({ id: 'rat_1', preferred_id: 'art_2', rejected_id: 'art_1', reason: 'clearer', rated_by: 'human', provenance: 'human', run_id: 'run_1', stage_id: 'draft', created_at: 5 } as never)
    expect(attemptLabel(c, stageRunId)!.ratings).toHaveLength(1)
    expect(attemptLabel(c, stageRunId)!.ratings[0]!.preferred_id).toBe('art_2')
  })
})

describe('the trajectory an Attempt left behind', () => {
  it('groups the calls of one attempt in the order they were made', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1, traces: 3 })
    const records = c.store.traces!.list({ limit: 1000 })
    const grouped = trajectories(c, records)
    const positions = records.map(r => grouped.get(r.id)!)
    expect(positions.map(p => p.index)).toEqual([0, 1, 2])
    expect(positions.every(p => p.of === 3)).toBe(true)
    expect(positions.every(p => p.stage_run_id === stageRunId)).toBe(true)
  })

  it('keeps two attempts at one stage apart, however close together they ran', () => {
    const c = core()
    attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1, traces: 2 })
    attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 2, traces: 2 })
    const records = c.store.traces!.list({ limit: 1000 })
    const grouped = trajectories(c, records)
    expect(new Set(records.map(r => grouped.get(r.id)!.stage_run_id)).size).toBe(2)
    expect(records.map(r => grouped.get(r.id)!.index)).toEqual([0, 1, 0, 1])
  })

  it('says which step run a repeat supersedes, so a retry does not read as a second answer', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_1', stage_id: 'draft', attempt: 1, traces: 1 })
    const failed = c.store.stepRuns.list({ stage_run_id: stageRunId })[0]!
    // The engine writes this when it runs a step again after a transient provider failure.
    c.record('process/step-retried', 'scientific:p:default', { run_id: 'run_1', stage_id: 'draft', step_id: 'draft', failed_step_run_id: failed.id, retry: 1, of: 2, error: 'socket hang up' }, { kind: 'run', id: 'run_1' })
    // A repeat starts after the retry was recorded; that ordering is what identifies it.
    const retriedAt = c.store.audit.list({ type: 'process/step-retried' })[0]!.ts
    const repeat = c.store.stepRuns.put({ ...failed, id: 'stp_repeat', started_at: retriedAt + 1 } as never)
    c.store.traces!.append({
      at: 9000, request: { provider: 'ait-internal', model: 'm', messages_hash: c.store.traces!.intern('messages', '[]') },
      parts: [{ type: 'text', text: 'the second try' }], finish: 'stop', agent_loop: true, seq: 0,
      run_id: 'run_1', stage_id: 'draft', stage_run_id: stageRunId, step_run_id: repeat.id,
    } as Omit<Trace, 'id' | 'at'>)
    const records = c.store.traces!.list({ limit: 1000 })
    const grouped = trajectories(c, records)
    const last = grouped.get(records[records.length - 1]!.id)!
    expect(last.supersedes).toBe(failed.id)
    // And the superseded one is still there: a failure is a thing worth learning from.
    expect(grouped.get(records[0]!.id)!.supersedes).toBeUndefined()
    expect(records).toHaveLength(2)
  })

  it('hangs a repeat on the step it repeats, not on whatever started next', () => {
    const c = core()
    const { stageRunId } = attempt(c, { run_id: 'run_p', stage_id: 'draft', attempt: 1, traces: 0 })
    const base = c.store.stepRuns.list({ stage_run_id: stageRunId })[0]!
    // A parallel group: step A fails, unrelated step B starts next, and only then does A run again.
    const a = c.store.stepRuns.put({ ...base, id: 'stp_a', step_id: 'a', started_at: 1, state: 'failed' } as never)
    c.record('process/step-retried', 'scientific:p:default', { run_id: 'run_p', stage_id: 'draft', step_id: 'a', failed_step_run_id: a.id, retry: 1, of: 2, error: 'socket hang up' }, { kind: 'run', id: 'run_p' })
    const retriedAt = c.store.audit.list({ type: 'process/step-retried' })[0]!.ts
    const b = c.store.stepRuns.put({ ...base, id: 'stp_b', step_id: 'b', started_at: retriedAt + 1 } as never)
    const aAgain = c.store.stepRuns.put({ ...base, id: 'stp_a2', step_id: 'a', started_at: retriedAt + 2 } as never)
    for (const step of [b, aAgain]) {
      c.store.traces!.append({
        at: step.started_at, request: { provider: 'p', model: 'm', messages_hash: c.store.traces!.intern('messages', step.id) },
        parts: [{ type: 'text', text: step.id }], finish: 'stop', agent_loop: true, seq: 0,
        run_id: 'run_p', stage_id: 'draft', stage_run_id: stageRunId, step_run_id: step.id,
      } as Omit<Trace, 'id' | 'at'>)
    }
    const records = c.store.traces!.list({ stage_run_id: stageRunId })
    const grouped = trajectories(c, records)
    const byStep = new Map(records.map(r => [r.step_run_id, grouped.get(r.id)!]))
    expect(byStep.get('stp_a2')!.supersedes).toBe('stp_a')
    expect(byStep.get('stp_b')!.supersedes).toBeUndefined()
  })

  it('leaves a call that belonged to no attempt out of every trajectory', () => {
    const c = core()
    c.store.traces!.append({
      at: 1, request: { provider: 'ait-internal', model: 'm', messages_hash: c.store.traces!.intern('messages', '[]') },
      parts: [{ type: 'text', text: 'a facilitator decision' }], finish: 'stop', agent_loop: false,
    } as Omit<Trace, 'id' | 'at'>)
    const records = c.store.traces!.list({ limit: 1000 })
    expect(trajectories(c, records).size).toBe(0)
  })
})
