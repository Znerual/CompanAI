import { describe, expect, it } from 'vitest'
import { newId, sha256, type ProcessRun } from '@companai/domain'
import { makeServices } from './harness.ts'
import { BASELINE_POLICY } from '../src/dream.ts'
import { sandboxStatus } from '../src/sandbox.ts'
import type { Companai } from '../src/core.ts'

function core(): Companai {
  return makeServices(async () => ({ text: 'ok' })).services.core
}

function run(c: Companai): ProcessRun {
  const now = Date.now()
  return c.store.runs.put({ id: newId('run'), process_id: 'dream-cycle', process_version: '1.0.0', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, created_at: now, updated_at: now })
}

/**
 * A search where two of four candidates were behind at epoch 5 and lost anyway, with what they had spent by then
 * on the record. This is the shape a replay has something to say about.
 */
function searched(c: Companai, r: ProcessRun): string {
  const tree = c.search.open({ question: 'detector config', metric: 'map50_95', direction: 'max', run_id: r.id })
  const [root] = c.search.propose(tree.id, undefined, [{ move: 'baseline' }], { run: r, actor: 'engineering' })
  c.search.settle(root!.id, 'scored', { score: 0.50, cost: { gpu_ms: 1_000_000, evaluations: 1 }, actor: 'engineering' })
  const kids = c.search.propose(tree.id, root!.id, [{ move: 'a' }, { move: 'b' }, { move: 'c' }, { move: 'd' }], { run: r, actor: 'engineering' })
  const at5 = [0.41, 0.38, 0.11, 0.09]
  const final = [0.61, 0.58, 0.22, 0.19]
  kids.forEach((n, i) => {
    c.search.signal(n.id, { kind: 'progress', at_step: 'epoch 5', value: at5[i]!, text: '', cost_so_far: { gpu_ms: 200_000 } })
    c.search.settle(n.id, 'scored', { score: final[i]!, cost: { gpu_ms: 4_000_000, evaluations: 1 }, actor: 'engineering' })
  })
  return tree.id
}

describe('DreamEngine', () => {
  it('starts from a baseline that drops nothing', () => {
    const c = core()
    const p = c.dream.current()
    expect(p.version).toBe(BASELINE_POLICY.version)
    expect(p.abandon.rule).toBe('never')
    expect(p.current).toBe(true)
    // Asking twice does not seed twice.
    expect(c.dream.current().id).toBe(p.id)
    expect(c.dream.versions(p.policy_id)).toHaveLength(1)
  })

  it('makes a new version current and leaves the old one exactly as it was', () => {
    const c = core()
    const first = c.dream.current()
    const second = c.dream.put({ ...BASELINE_POLICY, version: '1.1.0', title: 'stop the stragglers', abandon: { rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0 }, created_by: 'dreamer' })
    expect(c.dream.current().id).toBe(second.id)
    expect(c.store.explorationPolicies.get(first.id)?.current).toBe(false)
    expect(c.store.explorationPolicies.get(first.id)?.abandon.rule).toBe('never')
    expect(c.dream.versions('search').map(p => p.version)).toEqual(['1.0.0', '1.1.0'])
  })

  it('harvests only the searches with something settled in them', () => {
    const c = core()
    const r = run(c)
    const done = searched(c, r)
    const open = c.search.open({ question: 'nothing finished here', metric: 'm', direction: 'max', run_id: r.id })
    c.search.propose(open.id, undefined, [{ move: 'x' }, { move: 'y' }], { run: r, actor: 'engineering' })
    expect(c.dream.harvest().map(t => t.id)).toEqual([done])
  })

  describe('step tools', () => {
    const call = (c: Companai, r: ProcessRun) => async (name: string, args: Record<string, unknown> = {}) => {
      const tools = c.dream.tools(r, 'dreamer')
      return await ((tools.find(t => t.name === name)!.execute) as (a: never) => Promise<string>)(args as never)
    }

    it('replays a candidate against the incumbent and reports the saving', async () => {
      const c = core()
      const r = run(c)
      const treeId = searched(c, r)
      const t = call(c, r)
      const out = await t('companai_replay_policy', { search_id: treeId, abandon_rule: 'below_sibling_median', abandon_at_step: 'epoch 5' })
      expect(out).toContain('incumbent 1.0.0')
      // Same best score, two candidates stopped at 200_000 GPU-ms instead of 4_000_000.
      expect(out).toContain('best 0.61')
      expect(out).toContain('better')
      expect(out).not.toContain('conservative')
    })

    it('says which part of a saving the record does not support', async () => {
      const c = core()
      const r = run(c)
      const treeId = searched(c, r)
      // Strip the price off one candidate's epoch-5 signal: the stop is still right, the saving is now unknown.
      const loser = c.store.searchNodes.list({ tree_id: treeId }).find(n => n.move === 'c')!
      c.store.searchNodes.put({ ...loser, signals: loser.signals.map(s => ({ ...s, cost_so_far: undefined })) })
      const out = await call(c, r)('companai_replay_policy', { search_id: treeId, abandon_rule: 'below_sibling_median', abandon_at_step: 'epoch 5' })
      expect(out).toContain('conservative')
      expect(out).toContain('charged in full')
    })

    it('refuses a comparing rule with nothing to compare at', async () => {
      const c = core()
      const r = run(c)
      const treeId = searched(c, r)
      const t = call(c, r)
      expect(await t('companai_replay_policy', { search_id: treeId, abandon_rule: 'below_best' })).toContain('needs abandon_at_step')
      expect(await t('companai_replay_policy', { search_id: treeId, abandon_rule: 'sideways' })).toContain('must be never, below_sibling_median or below_best')
    })

    it('keeps the incumbent\'s budget on a knob a caller did not name', async () => {
      const c = core()
      const r = run(c)
      c.dream.current()
      c.dream.put({ ...BASELINE_POLICY, version: '1.1.0', title: 'budgeted', budget: { evaluations: 200 }, created_by: 'dreamer' })
      const t = call(c, r)
      // A replay of a fan_out change used to run unbudgeted against a budgeted incumbent, which credited fan_out
      // with a difference that was really the missing budget.
      expect(await t('companai_propose_policy', { version: '1.2.0', title: 'narrower', rationale: 'r', expectation: 'e', fan_out: 2 })).toContain('becomes current')
      c.dream.applyPolicyEffect(c.store.runs.require(r.id), 'scientific')
      expect(c.dream.current().budget).toEqual({ evaluations: 200 })
      expect(c.dream.current().fan_out).toBe(2)
    })

    it('lets a budget be the only thing a proposal changes', async () => {
      const c = core()
      const r = run(c)
      const t = call(c, r)
      expect(await t('companai_propose_policy', { version: '1.1.0', title: 'capped', rationale: 'r', expectation: 'e', budget_evaluations: 50 }))
        .toContain('becomes current when the gate approves')
    })

    it('refuses a proposal that changes nothing, or that does not move the version', async () => {
      const c = core()
      const r = run(c)
      const t = call(c, r)
      expect(await t('companai_propose_policy', { version: '1.1.0', title: 't', rationale: 'r', expectation: 'e' }))
        .toContain('this is the policy already in force')
      expect(await t('companai_propose_policy', { version: '0.9.0', title: 't', rationale: 'r', expectation: 'e', fan_out: 2 }))
        .toContain('must be higher than the current 1.0.0')
      expect(await t('companai_propose_policy', { version: 'two', title: 't', rationale: 'r', expectation: 'e', fan_out: 2 }))
        .toContain('version must be semver')
    })

    it('records a proposal on the run and adopts it only when the gate approves', async () => {
      const c = core()
      const r = run(c)
      const t = call(c, r)
      expect(await t('companai_propose_policy', { version: '1.1.0', title: 'stop the stragglers', rationale: '19 of 34 candidates were below their siblings at epoch 5 and 17 lost', expectation: 'the live round reaches the same mAP for about 60% of the GPU time', abandon_rule: 'below_sibling_median', abandon_at_step: 'epoch 5' }))
        .toContain('becomes current when the gate approves')
      // Nothing changed yet: a proposal is not an adoption.
      expect(c.dream.current().version).toBe('1.0.0')

      const proposed = c.store.runs.require(r.id)
      c.dream.applyPolicyEffect(proposed, 'scientific')
      const now = c.dream.current()
      expect(now.version).toBe('1.1.0')
      expect(now.abandon).toEqual({ rule: 'below_sibling_median', at_step: 'epoch 5', margin: 0 })
      // The expectation travels with the policy, so a later reader can tell a finding from a coincidence.
      expect(now.rationale).toContain('expected: the live round reaches the same mAP')
      expect(now.rationale).toContain('approved by scientific')
    })

    it('will not adopt a policy nobody proposed', () => {
      const c = core()
      const r = run(c)
      expect(() => c.dream.applyPolicyEffect(c.store.runs.require(r.id), 'scientific')).toThrow(/without a proposed policy/)
    })

    it('reads the policy in force and the versions before it', async () => {
      const c = core()
      const r = run(c)
      c.dream.current() // the baseline is seeded when something first asks for the policy in force
      c.dream.put({ ...BASELINE_POLICY, version: '1.1.0', title: 'stop the stragglers', abandon: { rule: 'below_best', at_step: 'epoch 5', margin: 0.05 }, created_by: 'dreamer' })
      const out = await call(c, r)('companai_read_policy', {})
      expect(out).toContain('search@1.1.0')
      expect(out).toContain('abandon below_best at epoch 5 margin 0.05')
      expect(out).toContain('1.0.0 — Run everything that was proposed')
    })

    it('lists a search that cannot be replayed as one that cannot', async () => {
      const c = core()
      const r = run(c)
      const tree = c.search.open({ question: 'winners only', metric: 'm', direction: 'max', run_id: r.id })
      const [only] = c.search.propose(tree.id, undefined, [{ move: 'the one we kept' }], { run: r, actor: 'engineering' })
      const [child] = c.search.propose(tree.id, only!.id, [{ move: 'and its child' }], { run: r, actor: 'engineering' })
      c.search.settle(child!.id, 'scored', { score: 1, actor: 'engineering' })
      expect(await call(c, r)('companai_list_searches', {})).toContain('not replayable: only_child')
    })
  })
})

/**
 * Code policies run in ADR 0037's sandbox, which exists on the always-on box and not on a laptop whose kernel
 * forbids unprivileged user namespaces. So these tests assert the behaviour that machine actually has: where the
 * sandbox runs, a code policy decides; where it does not, it is refused with the reason and the declarative
 * policy is untouched. Neither outcome is skipped — the refusal is a supported outcome, not an absent test.
 */
describe('code policies', () => {
  const status = sandboxStatus()

  it('reports whether this machine can host one at all, and says why not', () => {
    expect(typeof status.ok).toBe('boolean')
    if (!status.ok) expect(status.reason.length).toBeGreaterThan(0)
  })

  it.runIf(status.ok)('lets a CEL expression stop the candidates that were behind their siblings', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const source = 'candidate.value < siblings.median'
    const policy = { ...c.dream.current(), abandon: { rule: 'never' as const, at_step: 'epoch 5', margin: 0 }, code: { language: 'cel' as const, source, hash: sha256(source) } }
    const out = c.dream.over(treeId, policy)
    // c and d were behind at epoch 5; each is charged the 200_000 it had spent by then instead of 4_000_000.
    expect(out.abandoned).toBe(2)
    expect(out.best).toBe(0.61)
    expect(out.cost.gpu_ms).toBe(1_000_000 + 4_000_000 + 4_000_000 + 200_000 + 200_000)
  })

  it.runIf(status.ok)('lets a JavaScript policy decide the same thing', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const source = 'return context.candidate.value !== undefined && context.siblings.median !== undefined && context.candidate.value < context.siblings.median'
    const policy = { ...c.dream.current(), abandon: { rule: 'never' as const, at_step: 'epoch 5', margin: 0 }, code: { language: 'javascript' as const, source, hash: sha256(source) } }
    expect(c.dream.over(treeId, policy).abandoned).toBe(2)
  })

  it.runIf(status.ok)('refuses a policy whose answers are not a function of the search', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const source = 'return Math.random() < 0.5'
    const policy = { ...c.dream.current(), code: { language: 'javascript' as const, source, hash: sha256(source) } }
    expect(() => c.dream.over(treeId, policy)).toThrow(/not a function of the search/)
  })

  it.runIf(status.ok)('refuses a policy that cannot answer for one of the candidates', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const source = 'candidate.nothing_here > 1'
    const policy = { ...c.dream.current(), code: { language: 'cel' as const, source, hash: sha256(source) } }
    expect(() => c.dream.over(treeId, policy)).toThrow(/on candidate node_/)
  })

  it.runIf(status.ok)('refuses a policy that does not finish', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const source = 'while (true) {}'
    const policy = { ...c.dream.current(), code: { language: 'javascript' as const, source, hash: sha256(source) } }
    expect(() => c.dream.over(treeId, policy)).toThrow(/did not finish within/)
  }, 30_000)

  it.runIf(status.ok)('refuses source that does not match the hash it was stored under', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const policy = { ...c.dream.current(), code: { language: 'cel' as const, source: 'true', hash: sha256('something else') } }
    expect(() => c.dream.over(treeId, policy)).toThrow(/does not match the hash/)
  })

  it.runIf(!status.ok)('refuses a code policy where the sandbox will not start, naming the reason', () => {
    const c = core()
    const r = run(c)
    const treeId = searched(c, r)
    const source = 'true'
    const policy = { ...c.dream.current(), code: { language: 'cel' as const, source, hash: sha256(source) } }
    expect(() => c.dream.over(treeId, policy)).toThrow(/no code policy runs on this machine/)
    // The declarative policy is untouched by any of that.
    expect(c.dream.over(treeId, c.dream.current()).expanded).toBe(5)
  })

  it('will not let a persona propose a code policy on a machine that cannot run one', async () => {
    const c = core()
    const r = run(c)
    const tools = c.dream.tools(r, 'dreamer')
    const out = await ((tools.find(t => t.name === 'companai_propose_policy')!.execute) as (a: never) => Promise<string>)({
      version: '1.1.0', title: 't', rationale: 'r', expectation: 'e', language: 'cel', source: 'candidate.value < siblings.median',
    } as never)
    if (status.ok) expect(out).toContain('becomes current when the gate approves')
    else expect(out).toContain('no code policy runs on this machine')
  })

  it('refuses half a code policy', async () => {
    const c = core()
    const r = run(c)
    const tools = c.dream.tools(r, 'dreamer')
    const call = async (args: Record<string, unknown>) => await ((tools.find(t => t.name === 'companai_propose_policy')!.execute) as (a: never) => Promise<string>)(args as never)
    expect(await call({ version: '1.1.0', title: 't', rationale: 'r', expectation: 'e', language: 'cel' })).toContain('needs both language and source')
    expect(await call({ version: '1.1.0', title: 't', rationale: 'r', expectation: 'e', language: 'perl', source: 'x' })).toContain('language must be cel, javascript or none')
  })
})

/**
 * The trigger is evidence, not configuration: a stage that recorded a replayable search starts a cycle when its
 * gate closes, and a stage that recorded nothing does not — whatever process it belonged to.
 */
describe('starting a cycle when a stage closes', () => {
  function closed(c: Companai, over: { stageRecords: boolean; replayable?: boolean; dream?: boolean } ) {
    const now = Date.now()
    const r = c.store.runs.put({ id: newId('run'), process_id: 'experiment-series', process_version: '1.1.0', state: 'running', completed_stages: [], participants: [], run_context: {}, stage_attempt: {}, project_id: 'drones', created_at: now, updated_at: now })
    const stageRun = c.store.stageRuns.put({ id: newId('stg'), run_id: r.id, stage_id: 'pilot', attempt: 1, state: 'done', artefact_ids: [], cost_usd: 0, started_at: now })
    if (over.stageRecords) {
      const tree = c.search.open({ question: 'detector config', metric: 'map50_95', direction: 'max', run_id: r.id })
      const made = c.search.propose(tree.id, undefined, [{ move: 'a' }, { move: 'b' }], { run: r, actor: 'engineering' })
      // A parent with one recorded child is the unreplayable shape: nothing says what that child was chosen over.
      if (over.replayable === false) made.push(...c.search.propose(tree.id, made[0]!.id, [{ move: 'the only one we kept' }], { run: r, actor: 'engineering' }))
      for (const n of made) {
        c.store.searchNodes.put({ ...c.store.searchNodes.get(n.id)!, stage_run_id: stageRun.id })
        c.search.settle(n.id, 'scored', { score: 0.5, cost: { evaluations: 1 }, actor: 'engineering' })
      }
    }
    const proposal = { id: newId('prop'), run_id: r.id, process_id: 'experiment-series', stage_id: 'pilot' } as never
    const decision = { id: newId('dec'), proposal_id: 'p', run_id: r.id, process_id: 'experiment-series', stage_id: 'pilot', outcome: 'approved' } as never
    return { r, proposal, decision }
  }

  const cycles = (c: Companai) => c.store.runs.list({ process_id: 'dream-cycle' })

  const nightly = (c: Companai) => {
    c.timetables.tick(Date.now())
    const arming = c.timetables.arming('dream-cycle')!
    return arming.entries[Object.keys(arming.entries)[0]!]!.next_due!
  }

  it('marks a dream due for a stage that recorded a replayable search, and dreams about it at night', () => {
    const c = core()
    const { proposal, decision } = closed(c, { stageRecords: true })
    const due = nightly(c)
    expect(c.dream.onStageClosed(proposal, decision)).toBeDefined()
    expect(cycles(c), 'the stage only marks the dream as due').toHaveLength(0)
    c.timetables.tick(due)
    const [cycle] = cycles(c)
    expect(cycle!.run_context.searches).toHaveLength(1)
    expect(cycle!.run_context.deferred, 'housekeeping waits for an idle company').toBe(true)
    expect(c.dream.pending()).toHaveLength(0)
  })

  it('dreams once about every stage that closed since the last dream', () => {
    const c = core()
    const due = nightly(c)
    const first = closed(c, { stageRecords: true })
    const second = closed(c, { stageRecords: true })
    c.dream.onStageClosed(first.proposal, first.decision)
    c.dream.onStageClosed(second.proposal, second.decision)
    c.timetables.tick(due)
    expect(cycles(c)).toHaveLength(1)
    expect(cycles(c)[0]!.run_context.searches).toHaveLength(2)
  })

  it('marks nothing for a stage that recorded no search at all, and dreams nothing that night', () => {
    const c = core()
    const due = nightly(c)
    const { proposal, decision } = closed(c, { stageRecords: false })
    expect(c.dream.onStageClosed(proposal, decision)).toBeUndefined()
    c.timetables.tick(due)
    expect(cycles(c)).toHaveLength(0)
  })

  it('marks nothing for a search whose record cannot be replayed', () => {
    const c = core()
    const { proposal, decision } = closed(c, { stageRecords: true, replayable: false })
    expect(c.dream.onStageClosed(proposal, decision)).toBeUndefined()
    expect(c.dream.pending()).toHaveLength(0)
  })

  it('keeps what is due while a cycle is still open, for the night after', () => {
    const c = core()
    const due = nightly(c)
    const first = closed(c, { stageRecords: true })
    c.dream.onStageClosed(first.proposal, first.decision)
    c.timetables.tick(due)
    const [open] = cycles(c)
    // Started in an idle moment and still working when the next night comes.
    const { deferred: _d, ...ctx } = c.store.runs.require(open!.id).run_context
    c.store.runs.put({ ...c.store.runs.require(open!.id), state: 'executing', run_context: ctx })
    const second = closed(c, { stageRecords: true })
    c.dream.onStageClosed(second.proposal, second.decision)
    c.timetables.tick(due + 24 * 3600_000)
    expect(cycles(c)).toHaveLength(1)
    expect(c.dream.pending()).toHaveLength(1)
  })

  it('starts none for a process that opted out', () => {
    const c = core()
    const { proposal, decision } = closed(c, { stageRecords: true })
    const proc = c.store.processes.require('experiment-series')
    c.store.processes.put({ ...proc, version: '9.9.9', dream: false })
    c.store.runs.put({ ...c.store.runs.require((proposal as unknown as { run_id: string }).run_id), process_version: '9.9.9' })
    expect(c.dream.onStageClosed(proposal, decision)).toBeUndefined()
  })

  it('starts none when the company turned the trigger off', () => {
    const c = core()
    const { proposal, decision } = closed(c, { stageRecords: true })
    c.applyConfig({ ...c.config, dream: { ...c.config.dream, auto: false } })
    expect(c.dream.onStageClosed(proposal, decision)).toBeUndefined()
  })
})
