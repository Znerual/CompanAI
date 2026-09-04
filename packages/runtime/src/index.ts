/**
 * CompanAI — process-native AI company OS as a DeepSeek Harness plugin.
 *
 * One Loader row mounts everything: the `ctx.companai` service (store, budget, artefacts, agents), the process
 * engine, the decision chain, the meeting engine, model-facing tools for the chat agent, and the console HTTP API.
 * @module @companai/runtime
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { Config } from './config.ts'
import { registerCompanyToolSets } from './toolsets.ts'
import { Companai } from './core.ts'
import { DecisionChain } from './decisions.ts'
import { ProcessEngine } from './engine.ts'
import { MeetingEngine } from './meetings.ts'
import { registerCompanaiTools } from './tools.ts'
import { CompanaiApi } from './api.ts'

export { Config } from './config.ts'
export type { Config as CompanaiConfig, ModelRoute } from './config.ts'
export { Companai, BudgetExceededError } from './core.ts'
export { ProcessEngine, ProcessError } from './engine.ts'
export { DecisionChain } from './decisions.ts'
export { MeetingEngine } from './meetings.ts'
export { AgentRunner } from './agents.ts'
export type { AgentSpec, TurnResult, PersonaAgent } from './agents.ts'
export { Specialists } from './specialists.ts'
export type { CompanaiEvent } from './events.ts'

export const name = 'companai'
export const inject = ['tools', 'agents', 'sessions', 'systemPrompt', 'llm']
export { Config as schema }

export interface CompanaiServices { core: Companai; engine: ProcessEngine; decisions: DecisionChain; meetings: MeetingEngine }

declare module '@deepseek-ai/cordis' {
  interface Context { companaiServices?: CompanaiServices }
}

/** Build the service graph on a context (used by the plugin and by tests). */
export function createCompanai(ctx: Context, config: Config): CompanaiServices {
  const core = new Companai(ctx, config)
  const engine = new ProcessEngine(ctx, core)
  const decisions = new DecisionChain(ctx, core)
  engine.decisions = decisions
  decisions.engine = engine
  const meetings = new MeetingEngine(ctx, core, engine)
  core.meetings = meetings
  core.collaboration.engine = engine
  core.memory.engine = engine
  engine.registerEffect('apply_topology', core.collaboration.applyTopologyEffect)
  engine.registerEffect('promote_memories', core.memory.promoteMemoriesEffect)
  engine.registerEffect('apply_process_version', core.memory.applyProcessVersionEffect)
  core.guidelines.engine = engine
  engine.registerEffect('apply_guideline', core.guidelines.applyGuidelineEffect)
  engine.registerEffect('retire_guideline', core.guidelines.retireGuidelineEffect)
  engine.registerEffect('commit_workspace', core.workspace.commitEffect)
  engine.registerEffect('escalate_questions', engine.escalateQuestionsEffect)
  core.templates.engine = engine
  engine.registerEffect('apply_template', core.templates.applyTemplateEffect)
  registerCompanyToolSets(engine, core)
  const seededTemplates = core.templates.loadDir(core.paths.templatesDir)
  if (seededTemplates.loaded.length) ctx.logger.info('companai: templates loaded %s', seededTemplates.loaded.join(', '))
  // Seed/upgrade guidelines from the repo folder, then rebuild role prompts with the versioned set.
  const seeded = core.guidelines.loadDir(core.paths.guidelinesDir)
  core.specialists.reload()
  if (seeded.loaded.length) ctx.logger.info('companai: guidelines loaded %s', seeded.loaded.join(', '))
  const services = { core, engine, decisions, meetings }
  ctx.provide('companaiServices', services)
  return services
}

export function apply(ctx: Context, config: Config): void {
  const services = createCompanai(ctx, config)
  const { core, engine, decisions, meetings } = services
  const loaded = engine.loadProcessDir()
  ctx.logger.info('companai: processes %s%s', loaded.loaded.join(', ') || '(none)', loaded.errors.length ? ` — errors: ${loaded.errors.map(e => `${e.file}: ${e.error}`).join('; ')}` : '')
  core.record('system/started', 'system', { processes: loaded.loaded, errors: loaded.errors, roles: core.specialists.listRoles().map(r => r.role), models: core.models })

  registerCompanaiTools(ctx, core, engine, decisions, meetings)

  // SLA scanner + stale-job sweeper.
  ctx.inject(['timer'], timerCtx => {
    timerCtx.interval(() => { decisions.tick().catch(e => ctx.logger.warn('companai sla tick failed: %o', e)) }, Math.max(10, config.slaTickSeconds) * 1000)
    // Memory reviews run only when the company is idle (no stage executing, no live meeting).
    timerCtx.interval(() => { core.memory.scheduleIfIdle().catch(e => ctx.logger.warn('companai memory review tick failed: %o', e)) }, Math.max(30, config.slaTickSeconds) * 1000)
  })
  // Whatever was in flight when the process died is put into a state a human (or the schedulers below) can act on; every reset is audited.
  for (const job of core.store.jobs.list({ status: ['queued', 'running'] })) {
    core.store.jobs.put({ ...job, status: 'failed', error: 'interrupted by restart', updated_at: Date.now() })
    core.record('job/failed', 'system', { job_id: job.id, kind: job.kind, title: job.title, error: 'interrupted by restart', ref: job.ref }, job.ref.run_id ? { kind: 'run', id: String(job.ref.run_id) } : job.ref.meeting_id ? { kind: 'meeting', id: String(job.ref.meeting_id) } : undefined)
  }
  for (const m of core.store.meetings.list({ status: ['live', 'preparing', 'closing'] })) {
    const status = m.status === 'preparing' ? 'scheduled' : 'ready'
    core.store.meetings.put({ ...m, status, updated_at: Date.now() })
    core.record('meeting/reset', 'system', { meeting_id: m.id, from: m.status, to: status, reason: 'restart' }, { kind: 'meeting', id: m.id })
  }
  for (const run of core.store.runs.list({ state: 'executing' })) {
    core.store.runs.put({ ...run, state: 'failed', last_error: 'stage execution interrupted by restart — resume to retry', updated_at: Date.now() })
    core.record('process/stage-failed', 'system', { run_id: run.id, stage_id: run.current_stage_id ?? null, error: 'interrupted by restart' }, { kind: 'run', id: run.id })
  }
  const resumed = core.scheduler.resume()
  const envResume = process.env.COMPANAI_RESUME_ON_RESTART
  const recover = envResume !== undefined ? envResume !== '0' && envResume !== 'false' : config.resumeOnRestart
  if (!recover) ctx.logger.info('companai: restart recovery off (COMPANAI_RESUME_ON_RESTART / resumeOnRestart) — interrupted runs and jury gates wait for a human')
  const continued = engine.resumeAutonomous({ recover })
  if (continued) ctx.logger.info('companai: %d run(s) continue on their own after the restart', continued)
  if (resumed) ctx.logger.info('companai: %d unanswered request(s) re-scheduled', resumed)

  // Console API + UI when a web server is present (web profile); headless/sdk profiles skip it.
  ctx.inject(['webServer', 'connection'], webCtx => { new CompanaiApi(webCtx, core, engine, decisions, meetings).mount() })
}
