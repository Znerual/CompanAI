/**
 * Restart recovery — the company picks up where it was when the process died.
 *
 * Everything durable lives in SQLite (projects, Leitprojekte and their catalogue, runs, meetings, turns, jobs, ledger,
 * audit); what dies with the process is in-flight work: agent sessions, background jobs, the meeting agents in memory.
 * On boot this module puts each of those back to work instead of parking it for a human:
 *
 * - jobs that were queued or running are closed as `interrupted by restart` (audited) — their work is re-entered below;
 * - runs that were `executing` a stage execute it again (any process, autonomous or not: the human had already asked
 *   for it); a step re-run keeps whatever the tool sets persisted (catalogue rows, memories, artefacts) and the engine's
 *   continuation checks let a persona resume mid-way. A run is recovered at most `MAX_RUN_RECOVERIES` times in a row so
 *   a crash loop ends in `failed` with a reason instead of burning budget;
 * - live meetings stay live: their agents are recreated lazily on the next turn and briefed with the transcript;
 *   interrupted meeting workers are spawned again with the same task; a meeting that was `preparing` is prepared again
 *   and one that was `closing` is closed again;
 * - pending jury gates are re-fired and unanswered requests re-scheduled (engine and scheduler), autonomous runs that
 *   were between stages continue (`ProcessEngine.resumeAutonomous`).
 *
 * `COMPANAI_RESUME_ON_RESTART=0` (or `resumeOnRestart: false`) turns the re-entry off: interrupted work is then only
 * closed and audited, and waits for a human.
 */
import type { Job } from '@companai/store'
import { DEPLOY_PARK_REASON } from './engine.ts'
import type { CompanaiServices } from './index.ts'

export const MAX_RUN_RECOVERIES = 3

/**
 * How many deploys in a row may park the same run before the company stops re-entering it.
 *
 * Its own tally rather than `restart_recoveries`, because the two count different things: that one counts crashes,
 * and a run parked by a deploy did not crash. But a stage that is never finished by any deploy's drain is a stuck
 * stage wearing better manners, and re-entering it forever is the crash loop the other cap exists to stop.
 */
export const MAX_DEPLOY_PARKS = 3

/**
 * How long a boot has to stay up before it counts as ready, and before recovery starts any stage.
 *
 * The harness has no ready event to wait for: it settles its plugin tree and then audits it, and a required plugin
 * that failed ends the process right there — after this plugin has run, and after recovery would have re-entered
 * every interrupted stage into a process about to exit. So recovery does its bookkeeping at once and starts the
 * work only once the boot has lived this long. A boot that dies sooner starts nothing, and the next boot sees a
 * record without `ready_at` and knows not to count the stop against the runs.
 */
export const BOOT_READY_AFTER_MS = 30_000

export interface RecoveryReport {
  recover: boolean
  /** True when the previous stop was a drain someone asked for, rather than a crash or a kill. */
  planned_stop: boolean
  /** True when the previous boot never became ready: the stop was a Boot failure and counts against no run. */
  boot_failure: boolean
  /** Stages are started this long after recovery, once the boot is ready. */
  ready_after_ms: number
  jobs_interrupted: number
  runs_reexecuted: string[]
  runs_given_up: string[]
  runs_continued: number
  meetings_kept_live: string[]
  meetings_reprepared: string[]
  /** Runs a deploy had parked, put back to work. A run a person interrupted is never in here. */
  runs_unparked: string[]
  /** Meetings whose next prep round was armed again. */
  meetings_prep_resumed: string[]
  meetings_reclosed: string[]
  workers_respawned: string[]
  requests_rescheduled: number
}

export function recoverAfterRestart(services: CompanaiServices, opts: { recover: boolean; readyAfterMs?: number }): RecoveryReport {
  const { core, engine, meetings } = services
  // A stop that was asked for is not an interruption. The work is picked up exactly where it was left, nothing is
  // recorded as a failure, and — the part that matters — it does not count against the crash-loop cap: a company
  // deployed four times in an afternoon must not end up refusing to re-enter its own work.
  const planned = core.plannedStop()
  core.clearPlannedStop()
  // Nor is a boot that never came up. The previous record without `ready_at` says the process died during
  // activation, before any stage it had re-entered could do anything; the work was interrupted by the boot before
  // it, and that stop was counted then. A first boot has no previous record and is nobody's failure.
  const previous = core.beginBoot()
  const bootFailure = !planned && previous !== undefined && previous.ready_at === undefined
  const excused = planned || bootFailure
  const stopped = planned ? 'paused by a planned drain' : bootFailure ? 'interrupted by boot failure' : 'interrupted by restart'
  const readyAfterMs = opts.readyAfterMs ?? BOOT_READY_AFTER_MS
  const report: RecoveryReport = { recover: opts.recover, planned_stop: planned, boot_failure: bootFailure, ready_after_ms: readyAfterMs, jobs_interrupted: 0, runs_reexecuted: [], runs_given_up: [], runs_unparked: [], runs_continued: 0, meetings_kept_live: [], meetings_reprepared: [], meetings_prep_resumed: [], meetings_reclosed: [], workers_respawned: [], requests_rescheduled: 0 }
  const now = Date.now()

  // 1. In-flight jobs are over; remember them so their work can be re-entered.
  const interrupted: Job[] = []
  for (const job of core.store.jobs.list({ status: ['queued', 'running'] })) {
    core.store.jobs.put({ ...job, status: 'failed', error: stopped, updated_at: now })
    core.record('job/failed', 'system', { job_id: job.id, kind: job.kind, title: job.title, error: stopped, ref: job.ref }, job.ref.run_id ? { kind: 'run', id: String(job.ref.run_id) } : job.ref.meeting_id ? { kind: 'meeting', id: String(job.ref.meeting_id) } : undefined)
    interrupted.push(job)
    report.jobs_interrupted++
  }

  // 1b. Step and stage runs the dead process left `running` are closed, so the run detail shows what really happened.
  for (const stepRun of core.store.stepRuns.list({ state: 'running' })) core.store.stepRuns.put({ ...stepRun, state: 'cancelled', error: stopped, ended_at: now })
  for (const stageRun of core.store.stageRuns.list({ state: 'running' })) core.store.stageRuns.put({ ...stageRun, state: 'cancelled', error: stopped, ended_at: now })

  // 2. Runs caught mid-stage: back to `running` and — when recovering — the stage executed again, once the boot is ready.
  const reenter: { id: string; from: 'executing' | 'interrupted'; reason: string }[] = []
  for (const run of core.store.runs.list({ state: 'executing' })) {
    // A planned stop or a boot failure leaves the tally alone: it is counting crashes, and this was not one.
    const recoveries = excused ? Number(run.run_context.restart_recoveries ?? 0) : Number(run.run_context.restart_recoveries ?? 0) + 1
    if (!opts.recover) {
      core.store.runs.put({ ...run, state: 'failed', last_error: `stage execution ${stopped} — resume to retry`, updated_at: now })
      core.record('process/stage-failed', 'system', { run_id: run.id, stage_id: run.current_stage_id ?? null, error: stopped }, { kind: 'run', id: run.id })
      continue
    }
    if (!excused && recoveries > MAX_RUN_RECOVERIES) {
      core.store.runs.put({ ...run, state: 'failed', last_error: `interrupted by ${MAX_RUN_RECOVERIES} restarts in a row while executing a stage; not re-executed automatically — resume to retry`, run_context: { ...run.run_context, restart_recoveries: recoveries }, updated_at: now })
      core.record('process/stage-failed', 'system', { run_id: run.id, stage_id: run.current_stage_id ?? null, error: `interrupted by restart ${recoveries} times; not re-executed automatically` }, { kind: 'run', id: run.id })
      report.runs_given_up.push(run.id)
      continue
    }
    // The tally is written now; the run stays `executing` until the boot is ready and its stage really starts. A
    // boot that dies in between leaves the run exactly as the crash did, which is what lets the next boot see it.
    core.store.runs.put({ ...run, run_context: { ...run.run_context, restart_recoveries: recoveries }, updated_at: now })
    reenter.push({ id: run.id, from: 'executing', reason: planned ? 'planned drain: the stage is picked up where it was left' : bootFailure ? 'boot failure: the previous boot never came up, the stage is picked up where it was left' : `restart recovery ${recoveries}/${MAX_RUN_RECOVERIES}: the stage is executed again` })
    report.runs_reexecuted.push(run.id)
  }
  // 2b. Runs the deploy parked. They were stopped by the restart and nobody decided anything about them, so they go
  // back to work — unlike a run a person interrupted, which stays exactly where that person left it.
  if (opts.recover) {
    for (const run of core.store.runs.list({ state: 'interrupted' })) {
      if (!String(run.run_context.interrupt_reason ?? '').startsWith(DEPLOY_PARK_REASON)) continue
      const parks = Number(run.run_context.deploy_parks ?? 0) + 1
      if (parks > MAX_DEPLOY_PARKS) {
        const { interrupt_reason: _parked, ...ctx } = run.run_context
        core.store.runs.put({ ...run, state: 'failed', last_error: `parked by ${MAX_DEPLOY_PARKS} deploys in a row without finishing the stage; not re-entered automatically — resume to retry`, run_context: { ...ctx, deploy_parks: parks }, updated_at: now })
        core.record('process/stage-failed', 'system', { run_id: run.id, stage_id: run.current_stage_id ?? null, error: `parked by ${parks} deploys; not re-entered automatically` }, { kind: 'run', id: run.id })
        report.runs_given_up.push(run.id)
        continue
      }
      // Same as above: the tally now, the park lifted when the boot is ready. `interrupt_reason` stays until then so
      // that a boot which dies first leaves a Deploy park, not a run a person seems to have stopped.
      core.store.runs.put({ ...run, run_context: { ...run.run_context, deploy_parks: parks }, updated_at: now })
      reenter.push({ id: run.id, from: 'interrupted', reason: `parked for a deploy (${parks}/${MAX_DEPLOY_PARKS}); the deploy is over` })
      report.runs_unparked.push(run.id)
    }
  }


  // 3. Meetings.
  for (const m of core.store.meetings.list({ status: ['live', 'preparing', 'closing'] })) {
    if (m.status === 'live') {
      // Agents are recreated on the next turn (MeetingEngine.ensureAgents briefs them with the transcript).
      meetings.markRejoin(m.id)
      core.record('meeting/kept-live', 'system', { meeting_id: m.id, reason: 'restart: participants rejoin on the next turn' }, { kind: 'meeting', id: m.id })
      report.meetings_kept_live.push(m.id)
      continue
    }
    if (m.status === 'preparing') {
      // Prep rounds are checkpointed on the meeting: a restart on day three resumes at round seven (below, through
      // `resumePrep`) instead of preparing from zero. Only a meeting from before rounds existed is prepared again.
      if (m.prep) continue
      core.store.meetings.put({ ...m, status: 'scheduled', updated_at: now })
      core.record('meeting/reset', 'system', { meeting_id: m.id, from: 'preparing', to: 'scheduled', reason: 'restart' }, { kind: 'meeting', id: m.id })
      if (opts.recover) { try { meetings.prepare(m.id, 'system'); report.meetings_reprepared.push(m.id) } catch { /* not preparable any more */ } }
      continue
    }
    // closing: the summary was being written; write it again from the stored turns.
    core.store.meetings.put({ ...m, status: 'live', updated_at: now })
    core.record('meeting/reset', 'system', { meeting_id: m.id, from: 'closing', to: 'live', reason: 'restart: minutes are written again' }, { kind: 'meeting', id: m.id })
    if (opts.recover) { report.meetings_reclosed.push(m.id); setTimeout(() => { meetings.close(m.id, 'system').catch(() => undefined) }, 0) }
  }

  // 3b. Meetings mid-preparation: the armed round is re-armed from the stored `prep.next_at` (a round due in the past
  // fires at once), so the window keeps working across restarts.
  if (opts.recover) report.meetings_prep_resumed = meetings.resumePrep()

  // 4. Meeting workers whose meeting is still live get their task again.
  if (opts.recover) for (const job of interrupted) {
    if (job.kind !== 'meeting-worker') continue
    const meetingId = String(job.ref.meeting_id ?? '')
    const actor = String(job.ref.actor ?? '')
    const task = String(job.ref.task ?? '')
    const m = core.store.meetings.get(meetingId)
    if (!m || m.status !== 'live' || !actor || !task) continue
    try {
      const { job: again } = meetings.spawnWorker(meetingId, actor, task, 'system', { restarted_from: job.id })
      report.workers_respawned.push(again.id)
    } catch { /* meeting gone or actor unknown */ }
  }

  // 5. Unanswered requests now; jury gates, autonomous runs and the stages above once the boot is ready. Starting a
  // stage is what costs model time, and a boot that is about to die must not be allowed to spend any: see
  // `BOOT_READY_AFTER_MS`. What the timer starts is exactly what an immediate start would have.
  report.requests_rescheduled = core.scheduler.resume()
  const start = () => {
    core.markBootReady()
    const started: string[] = []
    for (const { id, from, reason } of reenter) {
      // Only a run still as recovery left it. A person who acted on it in the meantime has decided for themselves.
      const run = core.store.runs.get(id)
      if (!run || run.state !== from || (from === 'interrupted' && !String(run.run_context.interrupt_reason ?? '').startsWith(DEPLOY_PARK_REASON))) continue
      const { interrupt_reason: _lifted, ...ctx } = run.run_context
      core.store.runs.put({ ...run, state: 'running', run_context: from === 'interrupted' ? ctx : run.run_context, updated_at: Date.now() })
      core.record('process/resumed', 'system', { run_id: id, from, reason }, { kind: 'run', id })
      started.push(id)
    }
    report.runs_continued = engine.resumeAutonomous({ recover: opts.recover, skip: new Set(started) })
    for (const runId of started) { try { engine.executeStage(runId, 'system') } catch (error) { core.record('process/auto-execute-failed', 'system', { run_id: runId, error: error instanceof Error ? error.message : String(error) }, { kind: 'run', id: runId }) } }
    core.record('system/reentered', 'system', { runs_reexecuted: started, runs_continued: report.runs_continued, skipped: reenter.filter(r => !started.includes(r.id)).map(r => r.id) })
    if (started.length || report.runs_continued) core.logger.info('companai: boot ready — %d stage(s) re-entered, %d run(s) continue', started.length, report.runs_continued)
  }
  const timer = setTimeout(start, readyAfterMs)
  timer.unref?.()

  core.record('system/recovered', 'system', { ...report })
  // A run in `running` with no current stage and its stages all done ran off the end of its process (an old
  // auto-advance fault); it is finished and is recorded as such, or it counts as live for the rest of its life.
  for (const r of core.store.runs.list({ state: 'running' })) {
    if (r.current_stage_id || !r.completed_stages.length || r.waiting_proposal_id) continue
    core.store.runs.put({ ...r, state: 'completed', updated_at: now })
    core.record('process/completed', 'system', { run_id: r.id, reason: 'restart recovery: every stage was done and no stage was current' }, { kind: 'run', id: r.id })
  }
  return report
}
