/** Test doubles: a Companai graph on a bare Cordis Context with a scripted agent runner and fake direct LLM. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Config } from '../src/config.ts'
import { createCompanai, type CompanaiServices } from '../src/index.ts'
import type { AgentSpec, TurnResult, TurnHooks } from '../src/agents.ts'
import type { Attribution } from '../src/core.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export const ROOT = resolve(import.meta.dirname, '../../..')

export interface ScriptedCall { spec: Omit<AgentSpec, 'onUsage'>; prompt: string; attribution: Attribution
  /** Set when the caller closed the research tools for this turn (a wrap-up). */
  toolsClosed?: string
  /** The turn's wall clock as the caller asked for it; 0 or absent is no clock. */
  timeoutMs?: number }
export type Script = (call: ScriptedCall, tools: Map<string, ToolDefinition>) => Promise<Partial<TurnResult> & { structured?: unknown; text?: string; error?: string }>

export function makeServices(script: Script, llm: { json?: (system: string, user: string) => unknown; text?: (system: string, user: string) => string } = {}, overrides: Record<string, unknown> = {}): { services: CompanaiServices; ctx: Context; calls: ScriptedCall[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'companai-test-'))
  const ctx = new Context()
  const config = Config({
    dataDir: dir, processesDir: join(ROOT, 'processes'), guidelinesDir: join(ROOT, 'guidelines'), specialistsDir: join(ROOT, 'specialists_configs'), pricingPath: join(ROOT, 'pricing.yaml'),
    models: { primary: { provider: 'test', model: 'fake-model' }, fallback: { provider: 'test-fallback', model: 'fake-model' } },
    slaTickSeconds: 3600, uiDist: join(dir, 'no-ui'), workspaceDir: join(dir, 'ws'), autonomy: false, ...overrides,
  } as never)
  const services = createCompanai(ctx, config)
  const calls: ScriptedCall[] = []
  let n = 0
  services.core.runAgent = async (spec, prompt, attribution, hooks: TurnHooks = {}) => {
    const call = { spec, prompt, attribution, ...(hooks.toolsClosed ? { toolsClosed: hooks.toolsClosed } : {}), ...(hooks.timeoutMs !== undefined ? { timeoutMs: hooks.timeoutMs } : {}) }
    calls.push(call)
    // Tool calls the script makes are counted like the harness would report them (the engine reads toolCalls as an activity signal).
    const toolCalls: { name: string; arguments: string }[] = []
    const tools = new Map((spec.scopedTools ?? []).map(t => [t.name, { ...t, execute: async (a: unknown, e: unknown) => { toolCalls.push({ name: t.name, arguments: JSON.stringify(a) }); return (t as unknown as { execute: (a: unknown, e: unknown) => Promise<unknown> }).execute(a, e) } } as unknown as ToolDefinition]))
    const out = await script(call, tools)
    const sessionId = `ses_test_${++n}`
    services.core.meter({ provider: spec.route.provider, model: spec.route.model, usage: { inputTokens: 1000, outputTokens: 200 }, sessionId }, attribution)
    hooks.onText?.(out.text ?? '')
    return { sessionId, text: out.text ?? '', usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0 }, toolCalls, retries: 0, turnEnd: out.error ? 'error' : 'completed', route: spec.route, startSeq: 0, endSeq: 1, ...(out.structured !== undefined ? { structured: out.structured } : {}), ...(out.error ? { error: out.error } : {}) }
  }
  // Persistent agents (meetings, scheduled replies) run through the same script, one call per turn.
  services.core.createPersistentAgent = async (spec, attribution) => {
    const route = spec.route ?? { provider: 'test', model: 'fake-model' }
    let sessionId = 'ses_test_persistent'
    return {
      get sessionId() { return sessionId }, agent: undefined as never, route,
      async send(prompt: string, hooks?: TurnHooks) { const r = await services.core.runAgent({ ...spec, route } as never, prompt, attribution, hooks); sessionId = r.sessionId; return r },
      inject() {}, cancel() {}, async dispose() {},
    }
  }
  services.core.llm.json = (async (_route: unknown, system: string, user: string, validate: (v: unknown) => unknown) => ({ value: validate(llm.json ? llm.json(system, user) : {}), raw: '' })) as never
  services.core.llm.text = (async (_route: unknown, system: string, user: string) => ({ text: llm.text ? llm.text(system, user) : 'What should we decide next?', route: { provider: 'test', model: 'fake-model' }, finish: 'stop' })) as never
  services.engine.loadProcessDir()
  return { services, ctx, calls, dir }
}

/** Invoke a scoped tool the way the agent would. */
export async function callTool(tools: Map<string, ToolDefinition>, name: string, args: Record<string, unknown>): Promise<unknown> {
  const tool = tools.get(name)
  if (!tool) throw new Error(`tool ${name} not registered on agent scope; have ${[...tools.keys()].join(', ')}`)
  return (tool as unknown as { execute: (a: unknown, exec: unknown) => Promise<unknown> }).execute(args, { agent: undefined, signal: AbortSignal.timeout(10_000), callId: 'c', name, arguments: args, deferContext() {}, concludeTurn() {} })
}
