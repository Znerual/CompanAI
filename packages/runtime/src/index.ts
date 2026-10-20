/**
 * CompanAI — process-native AI company OS as a DeepSeek Harness plugin.
 *
 * One Loader row mounts everything: the `ctx.companai` service (store, budget, artefacts, agents), the process
 * engine, the decision chain, the meeting engine, model-facing tools for the chat agent, and the console HTTP API.
 * @module @companai/runtime
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { Config, type LiveConfig } from './config.ts'
import { registerCompanyToolSets } from './toolsets.ts'
import { Companai } from './core.ts'
import { DecisionChain } from './decisions.ts'
import { ProcessEngine } from './engine.ts'
import { MeetingEngine } from './meetings.ts'
import { Autonomy } from './autonomy.ts'
import { registerCompanaiTools } from './tools.ts'
import { CompanaiApi } from './api.ts'
import { recoverAfterRestart } from './recovery.ts'
import { installCompanaiSettings } from './settings.ts'
import { reembedIfModelChanged } from './reembed.ts'

export { Config } from './config.ts'
export type { Config as CompanaiConfig, ModelRoute } from './config.ts'
export { Companai, BudgetExceededError } from './core.ts'
export { Endpoints, classifyFailure } from './endpoints.ts'
export type { EndpointHealth } from './endpoints.ts'
export { Backends } from './backends.ts'
export { installCompanaiSettings, validateConfig, COMPANAI_NS } from './settings.ts'
export { reembedAll, reembedIfModelChanged } from './reembed.ts'
export { ProcessEngine, ProcessError } from './engine.ts'
export { DecisionChain } from './decisions.ts'
export { MeetingEngine } from './meetings.ts'
export { Autonomy } from './autonomy.ts'
export type { AutonomyAction } from './autonomy.ts'
export { AgentRunner } from './agents.ts'
export { Traces, toParts, type TraceContext } from './traces.ts'
export { TraceExport, pruneTraces, redact, type ExportSelection, type ExportManifest, type RetentionPolicy, type RetentionReport } from './dataset.ts'
export type { AgentSpec, TurnResult, PersonaAgent } from './agents.ts'
export { Specialists } from './specialists.ts'
export type { CompanaiEvent } from './events.ts'

export const name = 'companai'
export const inject = ['tools', 'agents', 'sessions', 'systemPrompt', 'llm']
export { Config as schema }

export interface CompanaiServices { core: Companai; engine: ProcessEngine; decisions: DecisionChain; meetings: MeetingEngine; autonomy: Autonomy }

declare module '@deepseek-ai/cordis' {
  interface Context { companaiServices?: CompanaiServices }
}

/** Build the service graph on a context (used by the plugin and by tests). */
export function createCompanai(ctx: Context, config: LiveConfig): CompanaiServices {
  const core = new Companai(ctx, config)
  const engine = new ProcessEngine(ctx, core)
  const decisions = new DecisionChain(ctx, core)
  engine.decisions = decisions
  decisions.engine = engine
  const autonomy = new Autonomy(ctx, core)
  autonomy.engine = engine
  autonomy.decisions = decisions
  engine.onRunFinished = run => autonomy.nudge(1000, run)
  const meetings = new MeetingEngine(ctx, core, engine)
  core.meetings = meetings
  core.collaboration.engine = engine
  // A Leitprojekt is staffed, gets its folder, charter and topology through `leit-start` the moment it exists.
  core.specialists.onProjectCreated = project => { if (project.kind === 'leit') engine.ensureProjectStart(project.id) }
  core.memory.engine = engine
  engine.registerEffect('apply_topology', core.collaboration.applyTopologyEffect)
  engine.registerEffect('promote_memories', core.memory.promoteMemoriesEffect)
  engine.registerEffect('apply_process_version', core.memory.applyProcessVersionEffect)
  core.guidelines.engine = engine
  core.dream.engine = engine
  core.timetables.engine = engine
  core.timetables.registerDueCheck('memories-due', q => core.memory.dueCheck(q))
  core.timetables.registerDueCheck('searches-settled', () => core.dream.dueCheck())
  engine.registerEffect('apply_exploration_policy', core.dream.applyPolicyEffect)
  engine.registerEffect('apply_guideline', core.guidelines.applyGuidelineEffect)
  engine.registerEffect('retire_guideline', core.guidelines.retireGuidelineEffect)
  engine.registerEffect('commit_workspace', core.workspace.commitEffect)
  engine.registerEffect('apply_protection', core.workspace.protectionEffect)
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
  const services = { core, engine, decisions, meetings, autonomy }
  ctx.provide('companaiServices', services)
  return services
}

export function apply(ctx: Context, config: LiveConfig): void {
  const services = createCompanai(ctx, config)
  const { core, engine, decisions, meetings, autonomy } = services
  const loaded = engine.loadProcessDir()
  ctx.logger.info('companai: processes %s%s', loaded.loaded.join(', ') || '(none)', loaded.errors.length ? ` — errors: ${loaded.errors.map(e => `${e.file}: ${e.error}`).join('; ')}` : '')
  core.record('system/started', 'system', { processes: loaded.loaded, errors: loaded.errors, roles: core.specialists.listRoles().map(r => r.role), models: core.models })

  registerCompanaiTools(ctx, core, engine, decisions, meetings)

  // The console's write surface. The live fields are references on this plugin's own Config, so a committed change
  // reaches the next read of `core.config` — there is nothing to hand back and nothing to notify.
  ctx.inject(['settings'], settingsCtx => {
    core.backends.attachSettings(settingsCtx)
    settingsCtx.effect(() => () => core.backends.detachSettings(), 'companai: detach settings')
    installCompanaiSettings(settingsCtx, config)
  })
  // The credential values behind an Endpoint's `apiKeyEnv`: described and written, never read back to the console.
  ctx.inject(['credentials'], credentialsCtx => {
    core.backends.attachCredentials(credentialsCtx)
    credentialsCtx.effect(() => () => core.backends.detachCredentials(), 'companai: detach credentials')
  })

  // SLA scanner + stale-job sweeper, and the probe that brings a Down Endpoint back.
  ctx.inject(['timer'], timerCtx => {
    // `health.probeIntervalMs` is editable from the console, so the tick is fixed and the interval is re-read each
    // time: setting it to 0 stops probing, and setting it back starts it again without a restart.
    let lastProbe = 0
    timerCtx.interval(() => {
      const every = core.config.health.probeIntervalMs
      if (!every || Date.now() - lastProbe < every) return
      lastProbe = Date.now()
      core.endpoints.probeDown().catch(e => ctx.logger.warn('companai endpoint probe failed: %o', e))
    }, 5_000)
    timerCtx.interval(() => { decisions.tick().catch(e => ctx.logger.warn('companai sla tick failed: %o', e)) }, Math.max(10, config.slaTickSeconds) * 1000)
    // Deferred housekeeping (reflections, idle-only timetable occurrences) starts in the lanes the company has free.
    timerCtx.interval(() => { core.memory.scheduleIfIdle().catch(e => ctx.logger.warn('companai memory review tick failed: %o', e)) }, Math.max(30, config.slaTickSeconds) * 1000)
    // The company looks at itself: gates nobody decided, runs that fell over, and a project with a goal and free hands.
    // The tick interval is read once, like every other timer here; the policy behind it is live, and each tick
    // reads the rest of it fresh through `core.config`.
    timerCtx.interval(() => { autonomy.tick().catch(e => ctx.logger.warn('companai autonomy tick failed: %o', e)) }, Math.max(30, core.config.autonomyPolicy.tickSeconds) * 1000)
    // Processes that start themselves (ADR 0042). The next due moments live in the store, so this tick is the whole
    // clock: a restart loses nothing, and a moment that came due while the company was down is caught up here.
    timerCtx.interval(() => { try { core.timetables.tick() } catch (e) { ctx.logger.warn('companai timetable tick failed: %o', e) } }, 30_000)
  })
  // Whatever was in flight when the process died is put back to work (or, with recovery off, parked for a human); every step is audited.
  const envResume = process.env.COMPANAI_RESUME_ON_RESTART
  const recover = envResume !== undefined ? envResume !== '0' && envResume !== 'false' : config.resumeOnRestart
  if (!recover) ctx.logger.info('companai: restart recovery off (COMPANAI_RESUME_ON_RESTART / resumeOnRestart) — interrupted runs, meetings and jury gates wait for a human')
  // An embedding-model change makes the stored corpus invisible to search (vectors are compared by dimension), so the
  // conversion runs itself rather than waiting to be remembered.
  const reindex = reembedIfModelChanged(core)
  ctx.logger.info('companai embeddings: %s — %s', core.embeddings.describe(), reindex.started ? `re-embedding in job ${reindex.job}` : reindex.reason)
  // Recovery waits for the agent loop. Plugin setup order is not a guarantee: booting without this, three runs were
  // re-executed before `@deepseek-ai/dsh-agent-loop` had registered its factory and failed on the spot with
  // "no agent factory registered (load an agent-loop plugin)" — a restart that marked live work failed instead of
  // resuming it. Injecting the service makes the wait explicit and costs nothing when the loop is already up.
  ctx.inject(['agentLoop'], () => {
    const rec = recoverAfterRestart(services, { recover })
    if (rec.boot_failure) ctx.logger.warn('companai: the previous boot never became ready — its stop counts against no run')
    if (rec.jobs_interrupted || rec.runs_reexecuted.length || rec.meetings_kept_live.length || rec.requests_rescheduled) ctx.logger.info('companai: restart recovery — %d job(s) interrupted, %d run(s) to re-execute once the boot is ready (%ds), %d meeting(s) kept live, %d worker(s) respawned, %d request(s) re-scheduled%s', rec.jobs_interrupted, rec.runs_reexecuted.length, Math.round(rec.ready_after_ms / 1000), rec.meetings_kept_live.length, rec.workers_respawned.length, rec.requests_rescheduled, rec.runs_given_up.length ? `; given up on ${rec.runs_given_up.join(', ')}` : '')
  })

  // Taking work again after a drain that no restart followed: the runs and messages the drain turned away are
  // re-driven here, because the drain refused them rather than queueing them and nothing else would come back.
  core.onUndrain(() => {
    const runs = engine.resumeAutonomous({ recover: true })
    const messages = core.scheduler.resume()
    if (runs || messages) ctx.logger.info('companai: took work again — %d run(s) continued, %d message(s) re-scheduled', runs, messages)
  })

  // Console API + UI when a web server is present (web profile); headless/sdk profiles skip it.
  ctx.inject(['webServer', 'connection'], webCtx => { new CompanaiApi(webCtx, core, engine, decisions, meetings, autonomy).mount() })
}
