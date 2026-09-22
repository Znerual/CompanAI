/**
 * The `Usage cap`: the tokens a run may spend, the `Stage split` that reserves part of it for one stage, and what
 * happens to a run that spends either (ADR 0016).
 */
import { describe, expect, it } from 'vitest'
import { makeServices, type Script } from './harness.ts'
import { inbox } from '../src/api.ts'

/** Publishes one artefact per step, so a stage that is allowed to run produces something. */
const writes: Script = async (call, tools) => {
  if (call.spec.label.startsWith('jury/')) return { structured: { vote: 'approve', rationale: 'fine', confidence: 0.8, missing: [] } }
  if (tools.has('companai_publish_artefact')) {
    const tool = tools.get('companai_publish_artefact')!
    await (tool as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute({ kind: 'markdown', title: `Work of ${call.spec.label}`, content: '# Work\n\nDone.' }, {})
  }
  return { structured: { summary: 'did the work', artefacts: [] }, text: 'done' }
}

/** The scripted runner books 1,200 tokens of `Usage` per turn (1,000 in, 200 out). */
const PER_TURN = 1_200

describe('the Usage cap', () => {
  it('is unlimited unless somebody sets one: no run is bounded by tokens it never asked for', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    expect(core.config.budget.defaultRunUsageTokens, 'the company default is no cap at all').toBe(0)
    expect(core.runUsageCap(run.id)).toBe(0)
    expect(core.usageRemaining(run.id), 'an unlimited run is never out of tokens').toBe(Infinity)
    expect(core.runOutOfTokens(run.id)).toBeUndefined()
  })

  it('still bounds the run that was given one: unlimited by default is not unlimited by decree', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, 5_000, 'human')
    expect(core.usageRemaining(run.id)).toBe(5_000)
    core.store.ledger.add({ kind: 'actual', run_id: run.id, provider: 'test', model: 'fake-model', input_tokens: 5_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    expect(core.runOutOfTokens(run.id)).toMatch(/Usage cap/)
  })

  it('counts cache reads and writes, not only the tokens that were sent', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    core.store.ledger.add({ kind: 'actual', run_id: run.id, provider: 'test', model: 'fake-model', input_tokens: 100, output_tokens: 10, cache_read_tokens: 4_000, cache_write_tokens: 50, cost_usd: 0 })
    // A cache read still occupies the hardware that has to prefill it, which is what the cap rations.
    expect(core.runUsage(run.id)).toBe(4_160)
  })

  it('counts what was spent, not what was held: a reserve row is not Usage', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    core.store.ledger.add({ kind: 'reserve', run_id: run.id, provider: 'test', model: 'fake-model', input_tokens: 500_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    expect(core.runUsage(run.id), 'a budget hold is not tokens the hardware ever saw').toBe(0)
  })

  it('leaves a stage it stopped cancelled, never done: the later steps never ran', async () => {
    const { services } = makeServices(writes)
    const { engine } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, 1, 'human')
    const stopped = await engine.executeStageNow(run.id)
    // `done` is what tells a restart the stage may propose its gate; a stage cut off has not finished its work.
    expect(stopped.state).toBe('cancelled')
  })

  it('clears the bound that stopped it when a person continues the run', async () => {
    const { services } = makeServices(writes)
    const { engine } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, 1, 'human')
    await engine.executeStageNow(run.id)
    expect(engine.run(run.id).run_context.usage_block).toBeDefined()
    engine.setUsageCap(run.id, 1_000_000, 'human')
    engine.resume(run.id, 'human')
    expect(engine.run(run.id).run_context.usage_block, 'a resumed run carries no bound it is no longer stopped by').toBeUndefined()
  })

  it('stops the run when the cap is spent, and says so where a person can see it', async () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, PER_TURN, 'human')
    // The first stage runs (there is room), spends the cap, and the run stops before the next stage.
    const first = await engine.executeStageNow(run.id)
    // Cut off, not finished — but what its turns published before the wrap-up is kept.
    expect(first.state).toBe('cancelled')
    expect(first.artefact_ids.length).toBeGreaterThan(0)
    expect(engine.run(run.id).state).toBe('blocked_usage')
    const block = engine.run(run.id).run_context.usage_block
    expect(block).toMatchObject({ scope: 'run', cap_tokens: PER_TURN })
    expect(core.store.audit.list({ type: 'process/blocked-usage' }).length).toBe(1)
    expect(engine.runDetail(run.id).usage).toMatchObject({ cap_tokens: PER_TURN })
  })

  it('burns no attempt when a run still over its cap is put back to work', async () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, PER_TURN, 'human')
    await engine.executeStageNow(run.id)
    expect(engine.run(run.id).state).toBe('blocked_usage')
    const stage = engine.run(run.id).current_stage_id!
    const attempts = engine.run(run.id).stage_attempt[stage]
    const stageRuns = core.store.stageRuns.list({ run_id: run.id, stage_id: stage }).length
    const blocks = core.store.audit.list({ type: 'process/blocked-usage' }).length

    // Put back to work without raising the cap: the operator resumed, the bound is still there.
    engine.resume(run.id, 'human')
    await expect(engine.executeStageNow(run.id)).rejects.toThrow(/Usage cap/)

    expect(engine.run(run.id).stage_attempt[stage], 'an attempt that ran nothing is not an attempt').toBe(attempts)
    expect(core.store.stageRuns.list({ run_id: run.id, stage_id: stage }), 'no cancelled StageRun with no work behind it').toHaveLength(stageRuns)
    expect(engine.run(run.id).state, 'the run is blocked again, and says which bound').toBe('blocked_usage')
    expect(engine.run(run.id).run_context.usage_block).toMatchObject({ scope: 'run', cap_tokens: PER_TURN })
    expect(core.store.audit.list({ type: 'process/blocked-usage' }).length, 'the block is recorded once for the refused execution').toBe(blocks + 1)
  })

  it('is not the Spend cap: a run out of tokens is blocked_usage, never blocked_budget', async () => {
    const { services } = makeServices(writes)
    const { engine } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, 1, 'human')
    await engine.executeStageNow(run.id)
    expect(engine.run(run.id).state).toBe('blocked_usage')
    expect(engine.run(run.id).last_error).toMatch(/Usage cap/)
  })

  it('tells a turn in flight to wrap up once the work has run out of tokens', async () => {
    const { services, calls } = makeServices(writes)
    const { engine } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, PER_TURN, 'human')
    await engine.executeStageNow(run.id)
    const step = calls.find(c => c.attribution.run_id === run.id && c.spec.outOfTokens)!
    expect(step, 'every step turn carries the watch').toBeDefined()
    // Only turns the engine can stop carry it: a juror whose tools closed would vote on artefacts it cannot open,
    // and nothing about a gate turn reaches `blocked_usage`.
    expect(calls.filter(c => c.spec.label.startsWith('jury/') && c.spec.outOfTokens)).toHaveLength(0)
    // The turn's own usage is booked by then, so the watch answers with the sentence that closes its tools.
    expect(step.spec.outOfTokens!()).toMatch(/Usage cap/)
  })

  it('offers the raise in the inbox entry that says the tokens ran out, not only inside the run page', async () => {
    const { services } = makeServices(writes)
    const { engine, core, decisions, meetings } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, PER_TURN, 'human')
    await engine.executeStageNow(run.id)
    expect(engine.run(run.id).state).toBe('blocked_usage')
    const item = inbox(core, engine, decisions, meetings).find(i => i.ref_id === run.id && i.kind === 'budget')!
    const raise = item.options?.find(o => o.id === 'double_tokens')
    expect(raise, 'a person told the run is out of tokens is told there how to give it more').toBeDefined()
    expect(raise!.op).toBe('runs.set_usage_cap')
    expect(raise!.args).toMatchObject({ id: run.id, cap_tokens: PER_TURN * 2 })
  })

  it('offers to raise the split, not the run cap, when a Stage split is what stopped the run', async () => {
    const { services } = makeServices(writes)
    const { engine, core, decisions, meetings } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, 1_000_000, 'human')
    const first = engine.run(run.id).current_stage_id!
    engine.setStageUsageCap(run.id, first, PER_TURN, 'human')
    await engine.executeStageNow(run.id)
    expect(engine.run(run.id).state).toBe('blocked_usage')
    const item = inbox(core, engine, decisions, meetings).find(i => i.ref_id === run.id && i.kind === 'budget')!
    const raise = item.options?.find(o => o.id === 'double_tokens')!
    expect(raise.op, 'the run has tokens left; the split is the bound that stopped it').toBe('runs.set_stage_usage_cap')
    expect(raise.args).toMatchObject({ id: run.id, stage_id: first, cap_tokens: PER_TURN * 2 })
  })

  it('offers no raise to a run whose cap was cleared while it waited: there is nothing to double', async () => {
    const { services } = makeServices(writes)
    const { engine, core, decisions, meetings } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, PER_TURN, 'human')
    await engine.executeStageNow(run.id)
    engine.setUsageCap(run.id, 0, 'human')
    const item = inbox(core, engine, decisions, meetings).find(i => i.ref_id === run.id && i.kind === 'budget')!
    expect(item.options?.some(o => o.id === 'double_tokens'), 'an unlimited run is continued, not raised').toBe(false)
  })
})

describe('a Stage split', () => {
  it('binds before the run cap, and names itself rather than the cap that did not bite', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setUsageCap(run.id, 1_000_000, 'human')
    engine.setStageUsageCap(run.id, 'ideation', 500, 'human')
    const stageRun = core.store.stageRuns.put({ id: 'stg_split', run_id: run.id, stage_id: 'ideation', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 0, started_at: 1 } as never)
    core.store.ledger.add({ kind: 'actual', run_id: run.id, stage_run_id: stageRun.id, provider: 'test', model: 'fake-model', input_tokens: 600, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    const blocked = engine.usageBlock(engine.run(run.id), 'ideation')!
    expect(blocked.details).toMatchObject({ scope: 'stage', stage_id: 'ideation', cap_tokens: 500, used_tokens: 600 })
    // Another stage of the same run is untouched: the split belongs to the stage that has one.
    expect(engine.usageBlock(engine.run(run.id), 'experiment')).toBeUndefined()
  })

  it('is shown for a stage that has not run yet', () => {
    const { services } = makeServices(writes)
    const { engine } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    engine.setStageUsageCap(run.id, 'validation', 40_000, 'human')
    expect(engine.runDetail(run.id).by_stage.validation!.tokens).toMatchObject({ max_tokens: null, usage_cap_tokens: 40_000 })
  })

  it('adds up the attempts at a stage, not one try at it', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    for (const [i, tokens] of [300, 400].entries()) {
      const sr = core.store.stageRuns.put({ id: `stg_try${i}`, run_id: run.id, stage_id: 'ideation', attempt: i + 1, state: 'done', artefact_ids: [], cost_usd: 0, started_at: 1 } as never)
      core.store.ledger.add({ kind: 'actual', run_id: run.id, stage_run_id: sr.id, provider: 'test', model: 'fake-model', input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    }
    expect(engine.stageUsage(run.id, 'ideation')).toBe(700)
  })
})

describe('the Answer ceiling', () => {
  it('is the model’s own output maximum, and the configured fallback when the Endpoint reports none', () => {
    const { services } = makeServices(writes)
    const { core } = services
    // A route whose Endpoint reports nothing: the fallback, never the context window — asking to write a whole
    // 262k window is a refused request on some providers and a window-sized Allowance reservation on the rest.
    expect(core.maxTokensFor({ provider: 'test', model: 'fake-model' })).toBe(core.config.agents.maxTokens)
  })
})

describe('what each stage spent, as the run page reads it', () => {
  it('sums the attempts of a stage from one ledger read, and matches the per-stage-run sums', () => {
    const { services } = makeServices(writes)
    const { engine, core } = services
    const run = engine.createRun({ process_id: 'research-to-product', initiator: 'human' })
    const proc = engine.process(run.process_id, run.process_version)
    const stage = run.current_stage_id!
    // Two attempts at the first stage, bookings on each, one booking with no stage run at all.
    const a = core.store.stageRuns.put({ id: 'stg_att1', run_id: run.id, stage_id: stage, state: 'done', started_at: 1, ended_at: 2, cost_usd: 0, attempt: 1 } as never)
    const b = core.store.stageRuns.put({ id: 'stg_att2', run_id: run.id, stage_id: stage, state: 'running', started_at: 3, cost_usd: 0, attempt: 2 } as never)
    const book = (stage_run_id: string | undefined, input: number, cache: number) => core.store.ledger.add({ kind: 'actual', run_id: run.id, ...(stage_run_id ? { stage_run_id } : {}), provider: 'test', model: 'fake-model', input_tokens: input, output_tokens: 10, cache_read_tokens: cache, cache_write_tokens: 0, cost_usd: 0 })
    book(a.id, 1_000, 500); book(a.id, 200, 0); book(b.id, 3_000, 0); book(undefined, 99_999, 0)
    core.store.ledger.add({ kind: 'reserve', run_id: run.id, stage_run_id: b.id, provider: 'test', model: 'fake-model', input_tokens: 50_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 })
    expect(core.store.ledger.usageByStageRun(run.id)).toEqual({ [a.id]: 1_000 + 10 + 500 + 200 + 10, [b.id]: 3_000 + 10 })
    const views = engine.stageUsageViews(engine.run(run.id), proc)
    expect(views[stage]!.used_tokens).toBe(4_730)
    expect(views[stage]!.used_tokens).toBe(engine.stageUsage(run.id, stage))
    // The detail carries the same numbers in both places it shows them.
    const d = engine.runDetail(run.id)
    expect(d.usage.per_stage[stage]!.used_tokens).toBe(4_730)
    expect(d.by_stage[stage]!.tokens.usage_tokens).toBe(4_730)
  })
})
