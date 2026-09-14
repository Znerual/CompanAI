/** Turn-level failover: a failed turn restarts on the tier's next Candidate, and never silently past a budget cap. */
import { describe, expect, it } from 'vitest'
import { BudgetExceededError, Companai } from '../src/core.ts'
import type { AgentSpec, TurnResult } from '../src/agents.ts'
import { makeServices } from './harness.ts'

const TIERS = {
  small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }, { endpoint: 'mistral', model: 'mistral-small' }] },
}

const failed = (route: { provider: string; model: string }, error: string): TurnResult => ({
  sessionId: 'ses_fail', text: '', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
  toolCalls: [], retries: 0, turnEnd: 'error', route, startSeq: 0, endSeq: 0, error,
})
const ok = (route: { provider: string; model: string }): TurnResult => ({
  sessionId: 'ses_ok', text: 'done', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 },
  toolCalls: [], retries: 0, turnEnd: 'completed', route, startSeq: 0, endSeq: 1,
})

/** A core whose runner is scripted per route, with the real `runAgent` (the harness replaces it by default). */
function scripted(reply: (route: { provider: string; model: string }) => TurnResult, over: Record<string, unknown> = {}) {
  const { services } = makeServices(async () => ({ text: 'unused' }), {}, { models: { tiers: TIERS }, freeProviders: ['lmstudio'], ...over })
  const { core } = services
  const attempts: string[] = []
  ;(core as unknown as { runner: { runOnce: (spec: AgentSpec, prompt: string) => Promise<TurnResult> } }).runner = {
    runOnce: async spec => { attempts.push(`${spec.route.provider}/${spec.route.model}`); return reply(spec.route) },
  }
  const events: { type: string; payload: Record<string, unknown> }[] = []
  core.hub.subscribe(e => { events.push({ type: e.type, payload: e.payload }) })
  const run = (spec: Partial<AgentSpec> = {}, attribution: Record<string, unknown> = {}) =>
    Companai.prototype.runAgent.call(core, { label: 'test', persona: 'p', route: { provider: 'lmstudio', model: 'gemma' }, ...spec } as never, 'prompt', attribution as never, {})
  return { core, attempts, events, run }
}

describe('runAgent failover', () => {
  it('stays on one candidate when the turn succeeds', async () => {
    const { attempts, run } = scripted(route => ok(route))
    await run()
    expect(attempts).toEqual(['lmstudio/gemma'])
  })

  it('restarts on the next candidate after an infrastructure failure, and records the switch', async () => {
    const { attempts, events, run } = scripted(route => (route.provider === 'lmstudio' ? failed(route, 'connect ECONNREFUSED') : ok(route)))
    const result = await run()
    expect(attempts).toEqual(['lmstudio/gemma', 'mistral/mistral-small'])
    expect(result.error).toBeUndefined()
    const failover = events.find(e => e.type === 'endpoint/failover')
    expect(failover?.payload).toMatchObject({ to: { provider: 'mistral', model: 'mistral-small' }, free_to_paid: true })
  })

  it('does not fall over on a failure that says nothing about the endpoint', async () => {
    const { attempts, run } = scripted(route => failed(route, '400 bad request: tool schema invalid'))
    await run()
    expect(attempts).toEqual(['lmstudio/gemma'])
  })

  it('walks at most two candidates in one turn', async () => {
    const { attempts, run } = scripted(route => failed(route, 'ECONNREFUSED'))
    await run()
    expect(attempts).toEqual(['lmstudio/gemma', 'mistral/mistral-small'])
  })

  it('marks the endpoint down after the second failed turn, then skips it', async () => {
    const { core, attempts, run } = scripted(route => (route.provider === 'lmstudio' ? failed(route, 'ECONNREFUSED') : ok(route)))
    await run()
    expect(core.endpoints.isDown('lmstudio')).toBe(false) // one failure so far
    await run()
    expect(core.endpoints.isDown('lmstudio')).toBe(true)
    attempts.length = 0
    await run()
    expect(attempts).toEqual(['mistral/mistral-small']) // the down endpoint is not tried at all
  })

  it('declines a paid candidate the budget cannot afford, and says why', async () => {
    const { attempts, events, run } = scripted(route => (route.provider === 'lmstudio' ? failed(route, 'ECONNREFUSED') : ok(route)), { budget: { globalCapUsd: 0 } })
    await run()
    expect(attempts).toEqual(['lmstudio/gemma'])
    expect(events.find(e => e.type === 'endpoint/failover')).toBeUndefined()
    expect(events.find(e => e.type === 'endpoint/failover-declined')?.payload).toMatchObject({ reason: expect.stringContaining('global cap') })
  })

  it('takes a paid candidate while the budget covers it', async () => {
    const { attempts, run } = scripted(route => (route.provider === 'lmstudio' ? failed(route, 'ECONNREFUSED') : ok(route)), { budget: { globalCapUsd: 100 } })
    await run()
    expect(attempts).toEqual(['lmstudio/gemma', 'mistral/mistral-small'])
  })

  it('budget-checks the first candidate too, not only a failover', async () => {
    // The local endpoint is disabled, so the chain's head is already the paid one: without a check on the first
    // candidate a run with nothing left would spend on it, since the stage preflight priced the free local route.
    const { attempts, events, run } = scripted(route => ok(route), { endpoints: { lmstudio: { enabled: false } }, budget: { globalCapUsd: 0 } })
    await expect(run()).rejects.toThrow(BudgetExceededError)
    expect(attempts).toEqual([])
    expect(events.find(e => e.type === 'endpoint/declined')?.payload).toMatchObject({ route: { provider: 'mistral' } })
  })

  it('counts one failed turn as one failure against its endpoint', async () => {
    // A declined failover must not double-count: with the default two-strike threshold that would park the only
    // local endpoint after a single hiccup.
    const { core, run } = scripted(route => failed(route, 'ECONNREFUSED'), { budget: { globalCapUsd: 0 } })
    await run()
    expect(core.endpoints.list().find(e => e.route === 'lmstudio')).toMatchObject({ failures: 1, down: false })
  })

  it('walks the tier the turn was staffed on, not another tier that happens to list the model', async () => {
    const tiers = {
      small: { rank: 1, candidates: [{ endpoint: 'lmstudio', model: 'gemma' }, { endpoint: 'mistral', model: 'hosted' }] },
      large: { rank: 2, candidates: [{ endpoint: 'mistral', model: 'hosted' }, { endpoint: 'mistral', model: 'hosted-xl' }] },
    }
    const { attempts, run } = scripted(route => failed(route, 'ECONNREFUSED'), { models: { tiers } })
    await run({ route: { provider: 'mistral', model: 'hosted' }, tier: 'large' })
    expect(attempts).toEqual(['mistral/hosted', 'mistral/hosted-xl'])
  })

  it('respects a disabled endpoint: no failover to it at all', async () => {
    const { attempts, run } = scripted(route => failed(route, 'ECONNREFUSED'), { endpoints: { mistral: { enabled: false } } })
    await run()
    expect(attempts).toEqual(['lmstudio/gemma'])
  })
})

describe('route()', () => {
  it('picks the first usable candidate of the tier', () => {
    const { core } = scripted(route => ok(route))
    expect(core.route()).toEqual({ provider: 'lmstudio', model: 'gemma' })
    core.endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    core.endpoints.markFailure('lmstudio', 'ECONNREFUSED')
    expect(core.route()).toEqual({ provider: 'mistral', model: 'mistral-small' })
  })

  it('meters a free endpoint at zero and a paid one at list price', () => {
    const { core } = scripted(route => ok(route))
    expect(core.isFree('lmstudio')).toBe(true)
    expect(core.isFree('mistral')).toBe(false)
    // The `Answer ceiling` is the model's own maximum where the Endpoint reports one, and the configured fallback
    // where it reports nothing. Free or paid makes no difference to it: what free changes is Spend (ADR 0016).
    expect(core.maxTokensFor({ provider: 'lmstudio', model: 'gemma' })).toBe(core.config.agents.maxTokens)
    expect(core.maxTokensFor({ provider: 'mistral', model: 'mistral-small' })).toBe(core.config.agents.maxTokens)
  })
})
