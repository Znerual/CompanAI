/**
 * Timetables — processes that start themselves (ADR 0042).
 *
 * A process definition declares a `Timetable`; this module decides where it is armed, notices when an entry comes
 * due, and starts one run per `Occurrence`. Nothing loops inside a run: an Occurrence is a run with its own
 * Attempts, gates and Usage cap, and it ends like any other.
 *
 * The state lives in the store (`timetables`), one row per process and place — the company, or one project — so a
 * restart loses nothing: the next tick after a ready boot finds whatever came due while the company was down and
 * starts at most the latest of it, within its grace. The clock itself is the harness `timer` (`index.ts`), which
 * calls `tick` and nothing else.
 *
 * Three rules a reader would not guess:
 * - Arming does not fire what was due before it. The next moment is counted from the arming.
 * - An Occurrence whose predecessor is still open is skipped and recorded, never started beside it.
 * - Times are read in the `Company time zone`, never in the machine's clock.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  ONCE_GRACE_MS, armingId, onceInstant, parseDuration, resolveLocalDateTime, catchUpGrace, describeTimetableEntry, newId, nextOccurrence, parseTimetableRule, ruleKey,
  type EntryState, type OccurrenceBooking, type OccurrenceSkip, type Process, type ProcessRun, type TimetableArming, type TimetableEntry,
} from '@companai/domain'
import type { Companai } from './core.ts'
import { ProcessError, type ProcessEngine } from './engine.ts'

/** How many Skipped occurrences one row keeps; the audit log keeps all of them. */
const KEPT_SKIPS = 50
/** Skips in a row, for any reason but nothing being due, before a person hears about it. */
export const SKIPS_BEFORE_INBOX = 3
/** How many one-offs management may have pending for one project, so a persona cannot fill the calendar. */
export const MAX_PENDING_BOOKINGS = 3
/** A run in one of these states is over; any other state is an open Occurrence. */
const CLOSED: ReadonlySet<string> = new Set(['completed', 'aborted'])

export interface TickReport { started: string[]; skipped: OccurrenceSkip[] }

/** One moment a person sees on a calendar: an entry or a booking, and when it is due. */
export interface UpcomingOccurrence { process_id: string; display_name: string; project_id?: string; entry_id?: string; booking_id?: string; due: number; what: string }

/** How recently a project must have run anything to count as active for a `for_each: project` entry. */
const ACTIVE_PROJECT_MS = 30 * 24 * 3600_000

/** What a `Due check` found: what the run is for, and what to forget once a run has taken it on. Null: nothing is due. */
export interface DueAnswer { brief?: string; run_context?: Record<string, unknown>; consume?: (run: ProcessRun) => void }
export type DueCheck = (q: { project_id?: string; now: number; last_run?: ProcessRun }) => DueAnswer | null

export class Timetables {
  engine!: ProcessEngine
  private readonly checks = new Map<string, DueCheck>()

  /** A `Due check` a timetable entry may name with `when:`. One name, one check; registering twice replaces it. */
  registerDueCheck(name: string, check: DueCheck): void { this.checks.set(name, check) }

  constructor(private readonly ctx: Context, private readonly core: Companai) {}

  private get store() { return this.core.store }

  /** The zone an entry reads its times in: its own, or the company's. */
  zone(entry?: Pick<TimetableEntry, 'time_zone'>): string { return entry?.time_zone ?? this.core.config.companyTimeZone }

  arming(processId: string, projectId?: string): TimetableArming | undefined { return this.store.timetables.get(armingId(processId, projectId)) }

  list(filter: { process_id?: string; project_id?: string } = {}): TimetableArming[] {
    return this.store.timetables.list({ ...(filter.process_id ? { process_id: filter.process_id } : {}), ...(filter.project_id ? { project_id: filter.project_id } : {}) })
  }

  // -- where it fires ---------------------------------------------------------------------------

  /** Arm a process's Timetable for the company (a company process) or one project (a project process). */
  arm(processId: string, projectId: string | undefined, actor: string, now = Date.now()): TimetableArming {
    const proc = this.engine.process(processId)
    this.checkPlace(proc, projectId)
    if (!proc.timetable.length) throw new ProcessError(`process ${processId} has no timetable to arm`, 'BAD_STATE')
    const current = this.arming(processId, projectId)
    // Arming counts the next moment from now: what was due before somebody armed it is not owed.
    const row = this.save({ ...(current ?? this.blank(proc, projectId, actor, now)), armed: true, armed_at: now, changed_by: actor, entries: {} })
    this.core.record('timetable/armed', actor, { process_id: processId, project_id: projectId ?? null }, this.ref(processId, projectId))
    return this.refresh(row, proc, now)
  }

  /** Stop firing here. What is already running is left alone. */
  pause(processId: string, projectId: string | undefined, actor: string): TimetableArming {
    const current = this.arming(processId, projectId)
    if (!current?.armed) throw new ProcessError(`the timetable of ${processId} is not armed ${projectId ? `for project ${projectId}` : 'for the company'}`, 'BAD_STATE')
    const row = this.save({ ...current, armed: false, changed_by: actor })
    this.core.record('timetable/paused', actor, { process_id: processId, project_id: projectId ?? null }, this.ref(processId, projectId))
    return row
  }

  /** A one-off Occurrence: this process, at this moment, once. It needs no Timetable. */
  book(processId: string, projectId: string | undefined, due: number, actor: string, opts: { brief?: string } = {}, now = Date.now()): OccurrenceBooking {
    const proc = this.engine.process(processId)
    this.checkPlace(proc, projectId)
    if (!proc.auto_execute) throw new ProcessError(`process ${processId} does not execute without a click (auto_execute), so an occurrence of it would wait for somebody to press start`, 'BAD_STATE')
    if (!Number.isFinite(due) || due <= now) throw new ProcessError(`${new Date(due).toISOString()} is in the past`, 'BAD_STATE')
    const booking: OccurrenceBooking = { id: newId('occ'), due, booked_by: actor, booked_at: now, state: 'pending', ...(opts.brief ? { brief: opts.brief } : {}) }
    const current = this.arming(processId, projectId) ?? this.blank(proc, projectId, actor, now, false)
    this.save({ ...current, bookings: [...current.bookings, booking] })
    this.core.record('timetable/booked', actor, { process_id: processId, project_id: projectId ?? null, booking_id: booking.id, due }, this.ref(processId, projectId))
    return booking
  }

  cancelBooking(processId: string, projectId: string | undefined, bookingId: string, actor: string): OccurrenceBooking {
    const current = this.arming(processId, projectId)
    const booking = current?.bookings.find(b => b.id === bookingId)
    if (!current || !booking) throw new ProcessError(`no booking ${bookingId} for ${processId}`, 'NOT_FOUND')
    if (booking.state !== 'pending') throw new ProcessError(`booking ${bookingId} is ${booking.state}, not pending`, 'BAD_STATE')
    const cancelled = { ...booking, state: 'cancelled' as const }
    this.save({ ...current, bookings: current.bookings.map(b => b.id === bookingId ? cancelled : b) })
    this.core.record('timetable/booking-cancelled', actor, { process_id: processId, project_id: projectId ?? null, booking_id: bookingId }, this.ref(processId, projectId))
    return cancelled
  }

  /** A person has seen that this one-off was missed; it leaves the Inbox. */
  acknowledge(processId: string, projectId: string | undefined, entryId: string, actor: string): TimetableArming {
    const current = this.arming(processId, projectId)
    if (!current) throw new ProcessError(`no timetable of ${processId} ${projectId ? `for project ${projectId}` : 'for the company'}`, 'NOT_FOUND')
    const row = this.save({ ...current, skips: current.skips.map(s => s.entry_id === entryId && s.reason === 'missed' ? { ...s, acknowledged: true } : s) })
    this.core.record('timetable/skip-acknowledged', actor, { process_id: processId, project_id: projectId ?? null, entry_id: entryId }, this.ref(processId, projectId))
    return row
  }

  private checkPlace(proc: Process, projectId: string | undefined): void {
    if (proc.kind === 'project' && !projectId) throw new ProcessError(`${proc.id} is a project process: name the project it runs for`, 'BAD_STATE')
    if (proc.kind === 'company' && projectId) throw new ProcessError(`${proc.id} is a company process: it runs for the company, not for project ${projectId}`, 'BAD_STATE')
  }

  private blank(proc: Process, projectId: string | undefined, actor: string, now: number, armed = true): TimetableArming {
    return { id: armingId(proc.id, projectId), process_id: proc.id, ...(projectId ? { project_id: projectId } : {}), armed, ...(armed ? { armed_at: now } : {}), changed_by: actor, entries: {}, skips: [], bookings: [], created_at: now, updated_at: now }
  }

  private save(row: TimetableArming): TimetableArming { return this.store.timetables.put({ ...row, updated_at: Date.now() }) }

  private ref(processId: string, projectId?: string) { return projectId ? { kind: 'project', id: projectId } : { kind: 'process', id: processId } }

  /**
   * Company processes are armed for the company the first time they are seen with a Timetable, and a project
   * process that names its `project_id` for that project. A place somebody paused stays paused; a process whose
   * current version has no Timetable any more is disarmed everywhere.
   */
  sync(now = Date.now()): void {
    const procs = this.engine.listProcesses()
    for (const proc of procs) {
      if (!proc.timetable.length) continue
      const place = proc.kind === 'company' ? undefined : proc.project_id
      if (proc.kind === 'project' && !place) continue
      if (this.arming(proc.id, place)) continue
      this.save(this.blank(proc, place, 'system', now))
      this.core.record('timetable/armed', 'system', { process_id: proc.id, project_id: place ?? null, reason: proc.kind === 'company' ? 'a company process is armed for the company' : 'the definition names its project' }, this.ref(proc.id, place))
    }
    const byId = new Map(procs.map(p => [p.id, p]))
    for (const row of this.store.timetables.list({ armed: 1 })) {
      const proc = byId.get(row.process_id)
      if (proc?.timetable.length) continue
      this.save({ ...row, armed: false, changed_by: 'system' })
      this.core.record('timetable/disarmed', 'system', { process_id: row.process_id, project_id: row.project_id ?? null, reason: proc ? `version ${proc.version} has no timetable` : 'the process is gone' }, this.ref(row.process_id, row.project_id))
    }
  }

  // -- the clock --------------------------------------------------------------------------------

  /**
   * Start every Occurrence that is due. Called by the harness timer; tests call it with the moment they mean.
   * A draining company takes no new work, and a boot that is not ready yet starts nothing (ADR 0041): what came due
   * in the meantime is caught up by the first tick after, within its grace.
   */
  tick(now = Date.now()): TickReport {
    const report: TickReport = { started: [], skipped: [] }
    if (this.core.draining || !this.core.bootReady) return report
    // A held stage's moment is a clock like any other: released here, under the same boot and drain guards.
    this.engine.releaseDueHolds(now)
    this.sync(now)
    for (const row0 of this.store.timetables.list()) {
      const proc = this.store.processes.get(row0.process_id)
      if (!proc) continue
      let row = row0
      if (row.armed) {
        row = this.refresh(row, proc, now)
        for (const entry of proc.timetable) row = this.fireEntry(row, proc, entry, now, report)
      }
      row = this.fireBookings(row, proc, now, report)
    }
    return report
  }

  /** Every entry has a state computed from its current rule: a new entry, or a new rule from a new version, is (re)read here. */
  private refresh(row: TimetableArming, proc: Process, now: number): TimetableArming {
    let changed = false
    const entries: Record<string, EntryState> = {}
    for (const entry of proc.timetable) {
      const key = ruleKey(entry)
      const old = row.entries[entry.id]
      if (old && old.rule_key === key) { entries[entry.id] = old; continue }
      const rule = parseTimetableRule(entry)
      const anchor = old?.anchor ?? row.armed_at ?? now
      // A one-off that passed a moment ago is still owed, within the grace a missed one-off gets; the definition load
      // already warned about one that never will be (`ProcessEngine.pastOneOffs`).
      const once = rule.kind === 'once' ? onceInstant(rule, this.zone(entry)) : undefined
      const next = once !== undefined && once <= now && now - once <= ONCE_GRACE_MS ? once : nextOccurrence(rule, now, { zone: this.zone(entry), anchor })
      entries[entry.id] = { ...(old ?? { count: 0, consecutive_skips: 0 }), rule_key: key, anchor, ...(next !== undefined ? { next_due: next } : { next_due: undefined }) } as EntryState
      changed = true
    }
    if (Object.keys(row.entries).some(id => !entries[id])) changed = true
    return changed ? this.save({ ...row, entries }) : row
  }

  private fireEntry(row: TimetableArming, proc: Process, entry: TimetableEntry, now: number, report: TickReport): TimetableArming {
    const st = row.entries[entry.id]
    if (!st || st.next_due === undefined || st.next_due > now) return row
    const rule = parseTimetableRule(entry)
    const zone = this.zone(entry)
    // Whatever came due while nobody looked: the latest moment counts, the ones before it are one skip between them.
    const firstMissed = st.next_due
    let due = st.next_due
    let missed = 0
    for (;;) {
      const n = nextOccurrence(rule, due, { zone, anchor: st.anchor })
      if (n === undefined || n > now) break
      due = n
      missed++
    }
    const number = st.count + missed + 1
    const next: EntryState = { ...st, count: number, next_due: nextOccurrence(rule, due, { zone, anchor: st.anchor }), per_project: { ...st.per_project } }
    const skips: OccurrenceSkip[] = []
    if (missed) skips.push({ entry_id: entry.id, due: firstMissed, reason: 'missed', at: now, ...(missed > 1 ? { also_missed: missed - 1 } : {}) })
    const late = now - due > catchUpGrace(rule, due, zone)
    // One slot per place the entry starts runs in: the arming's own, or one per active project for `for_each`.
    const places = entry.for_each === 'project' ? this.activeProjects(now) : [row.project_id]
    for (const place of places) {
      const fan = entry.for_each === 'project'
      const slot = fan ? next.per_project[place!] ?? { consecutive_skips: 0 } : { last_run_id: next.last_run_id, consecutive_skips: next.consecutive_skips }
      const put = (v: { last_run_id?: string | undefined; consecutive_skips: number }) => {
        if (fan) next.per_project[place!] = { consecutive_skips: v.consecutive_skips, ...(v.last_run_id ? { last_run_id: v.last_run_id } : {}) }
        else { next.consecutive_skips = v.consecutive_skips; if (v.last_run_id) next.last_run_id = v.last_run_id }
      }
      const at = { entry_id: entry.id, due, at: now, ...(fan ? { project_id: place! } : {}) }
      if (late) { skips.push({ ...at, reason: 'missed' }); put({ ...slot, consecutive_skips: slot.consecutive_skips + 1 }); continue }
      const previous = slot.last_run_id ? this.store.runs.get(slot.last_run_id) : undefined
      if (previous && !CLOSED.has(previous.state)) {
        // A run that waited for an idle company all period long was never started: it is given up for the new one
        // rather than blocking it, because what it would do is what the new one does.
        if (previous.run_context.deferred === true && previous.run_context.occurrence) {
          this.engine.withdrawDeferred(previous.id, 'the company was never idle before the next occurrence came due')
          skips.push({ ...at, due: previous.run_context.occurrence.due, reason: 'not_idle', run_id: previous.id })
        } else { skips.push({ ...at, reason: 'overlap', run_id: previous.id }); put({ ...slot, consecutive_skips: slot.consecutive_skips + 1 }); continue }
      }
      let answer: DueAnswer | null = {}
      if (entry.when) {
        const check = this.checks.get(entry.when)
        if (!check) {
          this.core.record('timetable/start-failed', 'system', { process_id: proc.id, project_id: place ?? null, entry_id: entry.id, due, error: `due check ${entry.when} is not registered (known: ${[...this.checks.keys()].join(', ') || 'none'})` }, this.ref(proc.id, place))
          skips.push({ ...at, reason: 'start_failed' }); put({ ...slot, consecutive_skips: slot.consecutive_skips + 1 }); continue
        }
        answer = check({ ...(place ? { project_id: place } : {}), now, ...(previous ? { last_run: previous } : {}) })
        if (!answer) { skips.push({ ...at, reason: 'nothing_due' }); continue }
      }
      const brief = answer.brief ?? entry.brief
      const run = this.start(proc, place, { entry_id: entry.id, due, number, ...(slot.last_run_id ? { previous_run_id: slot.last_run_id } : {}) }, brief, { usage_cap_tokens: entry.usage_cap_tokens, budget_cap_usd: entry.budget_cap_usd }, { ...(answer.run_context ?? {}), ...(entry.when_idle ? { deferred: true } : {}) })
      // A moment whose run could not be created is gone like any other: it counts as a skip, so a timetable that
      // never manages to start reaches a person instead of failing quietly every day.
      if (!run) { skips.push({ ...at, reason: 'start_failed' }); put({ ...slot, consecutive_skips: slot.consecutive_skips + 1 }); continue }
      answer.consume?.(run)
      put({ last_run_id: run.id, consecutive_skips: 0 })
      report.started.push(run.id)
    }
    return this.recordSkips(row, proc, { ...row.entries, [entry.id]: next }, skips, report)
  }

  /** Projects a `for_each: project` entry starts runs in: one with a Goal, or one that ran anything in the last 30 days. */
  activeProjects(now = Date.now()): string[] {
    const since = now - ACTIVE_PROJECT_MS
    return this.store.projects.list().filter(p => (p as { goal?: string }).goal?.trim() || this.store.runs.list({ project_id: p.id }).some(r => r.created_at >= since || r.updated_at >= since)).map(p => p.id)
  }

  private fireBookings(row: TimetableArming, proc: Process, now: number, report: TickReport): TimetableArming {
    const due = row.bookings.filter(b => b.state === 'pending' && b.due <= now)
    if (!due.length) return row
    const skips: OccurrenceSkip[] = []
    const bookings = row.bookings.map(b => {
      if (b.state !== 'pending' || b.due > now) return b
      if (now - b.due > ONCE_GRACE_MS) { skips.push({ entry_id: `booking:${b.id}`, due: b.due, reason: 'missed', at: now }); return { ...b, state: 'skipped' as const } }
      const run = this.start(proc, row.project_id, { booking_id: b.id, due: b.due, number: 1 }, b.brief, {})
      if (!run) return b
      report.started.push(run.id)
      return { ...b, state: 'started' as const, run_id: run.id }
    })
    return this.recordSkips({ ...row, bookings }, proc, row.entries, skips, report)
  }

  private recordSkips(row: TimetableArming, proc: Process, entries: Record<string, EntryState>, skips: OccurrenceSkip[], report: TickReport): TimetableArming {
    for (const s of skips) {
      this.core.record('timetable/skipped', 'system', { process_id: proc.id, project_id: row.project_id ?? null, ...s }, this.ref(proc.id, row.project_id))
      report.skipped.push(s)
    }
    // A quiet night is in the audit log, not in the ledger: a `for_each` entry would otherwise fill the kept skips with
    // "nothing due" and push out the overlap or outage a person needs to read.
    const kept = skips.filter(s => s.reason !== 'nothing_due')
    return this.save({ ...row, entries, skips: kept.length ? [...row.skips, ...kept].slice(-KEPT_SKIPS) : row.skips })
  }

  /** One Occurrence's run. A run that cannot be created is recorded; the caller counts it as a skip. */
  private start(proc: Process, projectId: string | undefined, occurrence: NonNullable<ProcessRun['run_context']['occurrence']>, brief: string | undefined, caps: { usage_cap_tokens?: number | undefined; budget_cap_usd?: number | undefined }, extra: Record<string, unknown> = {}): ProcessRun | undefined {
    const when = new Date(occurrence.due).toLocaleString('en-GB', { timeZone: this.core.config.companyTimeZone, dateStyle: 'medium', timeStyle: 'short' })
    const topic = brief?.trim() || `${proc.display_name}, as scheduled`
    const { deferred, ...rest } = extra
    try {
      const run = this.engine.createRun({
        process_id: proc.id, initiator: occurrence.entry_id ? `timetable:${occurrence.entry_id}` : `booking:${occurrence.booking_id}`,
        ...(projectId ? { project_id: projectId } : {}),
        run_context: { ...rest, topic, occurrence, priority: proc.kind === 'company' ? 'background' : 'foreground', ...(projectId ? { project_id: projectId } : {}) },
        ...(deferred ? { deferred: true } : {}),
        ...(caps.usage_cap_tokens !== undefined ? { usage_cap_tokens: caps.usage_cap_tokens } : {}),
        ...(caps.budget_cap_usd !== undefined ? { budget_cap_usd: caps.budget_cap_usd } : {}),
      })
      this.core.record('timetable/occurrence-started', 'system', { process_id: proc.id, project_id: projectId ?? null, run_id: run.id, when, ...occurrence }, this.ref(proc.id, projectId))
      return run
    } catch (error) {
      this.core.record('timetable/start-failed', 'system', { process_id: proc.id, project_id: projectId ?? null, error: error instanceof Error ? error.message : String(error), ...occurrence }, this.ref(proc.id, projectId))
      this.ctx.logger.warn('companai: occurrence of %s could not start: %o', proc.id, error)
      return undefined
    }
  }

  // -- what management may do ----------------------------------------------------------------------

  /**
   * `companai_timetable`, for management of a project inside that project's runs. It arms and pauses only what a
   * definition already declares — a recurring rule a persona invents would be work that never passed a process-change
   * gate — and books a bounded number of one-offs.
   */
  tools(run: ProcessRun, actor: string): ToolDefinition[] {
    const projectId = run.project_id
    if (!projectId || actor.split(':')[1] !== projectId || !this.core.specialists.hasCapability(actor, 'topology_core')) return []
    const self = this
    return [defineTool({
      name: 'companai_timetable',
      description: 'The project\'s scheduled processes. list: what is armed and when it is next due. arm / pause: start or stop a process\'s declared timetable for this project (you cannot change its times; that is a process change). book: start a process once, later (`in` such as 4h, or `due` such as 2026-10-24T09:00), for example to check results again. cancel: drop a pending booking.',
      parameters: {
        action: { type: 'string', enum: ['list', 'arm', 'pause', 'book', 'cancel'], required: true },
        process_id: { type: 'string', description: 'The process (arm, pause, book, cancel).' },
        in: { type: 'string', description: 'book: how long from now, e.g. 4h or 1d.' },
        due: { type: 'string', description: 'book: a date-time in the company time zone, e.g. 2026-10-24T09:00.' },
        brief: { type: 'string', description: 'book: what the run is about.' },
        booking_id: { type: 'string', description: 'cancel: the booking.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        try {
          const pid = args.process_id
          const need = () => { if (!pid) throw new ProcessError('process_id required', 'BAD_REQUEST'); return pid }
          switch (args.action) {
            case 'list': {
              const lines = self.upcoming({ project_id: projectId }).map(u => `- ${u.display_name} (\`${u.process_id}\`) ${u.booking_id ? `booking ${u.booking_id}` : `entry ${u.entry_id}`}: ${u.what}, next ${new Date(u.due).toISOString()}`)
              return lines.length ? lines.join('\n') : 'Nothing is scheduled for this project.'
            }
            case 'arm': { self.arm(need(), projectId, actor); return `armed ${need()} for ${projectId}` }
            case 'pause': { self.pause(need(), projectId, actor); return `paused ${need()} for ${projectId}` }
            case 'book': {
              const pending = self.list({ project_id: projectId }).flatMap(r => r.bookings).filter(b => b.state === 'pending').length
              if (pending >= MAX_PENDING_BOOKINGS) return `this project already has ${pending} one-off occurrences pending; cancel one first`
              const now = Date.now()
              const due = args.in ? now + parseDuration(args.in) : args.due ? resolveLocalDateTime(args.due, self.zone()) : undefined
              if (due === undefined) return 'book needs in or due'
              const b = self.book(need(), projectId, due, actor, { ...(args.brief ? { brief: args.brief } : {}) }, now)
              return `booked ${b.id}: ${need()} once at ${new Date(b.due).toISOString()}`
            }
            case 'cancel': { if (!args.booking_id) return 'cancel needs booking_id'; self.cancelBooking(need(), projectId, args.booking_id, actor); return `cancelled ${args.booking_id}` }
            default: return `unknown action ${String(args.action)}`
          }
        } catch (error) { return error instanceof Error ? error.message : String(error) }
      },
    })]
  }

  // -- what a person sees -----------------------------------------------------------------------

  /** Every armed entry's next moment and every pending booking, up to `until`, soonest first. */
  upcoming(filter: { project_id?: string; until?: number } = {}): UpcomingOccurrence[] {
    const out: UpcomingOccurrence[] = []
    for (const row of this.list(filter.project_id ? { project_id: filter.project_id } : {})) {
      const proc = this.store.processes.get(row.process_id)
      if (!proc) continue
      const base = { process_id: proc.id, display_name: proc.display_name, ...(row.project_id ? { project_id: row.project_id } : {}) }
      if (row.armed) for (const entry of proc.timetable) {
        const due = row.entries[entry.id]?.next_due
        if (due !== undefined && (filter.until === undefined || due <= filter.until)) out.push({ ...base, entry_id: entry.id, due, what: describeTimetableEntry(entry) })
      }
      for (const b of row.bookings) if (b.state === 'pending' && (filter.until === undefined || b.due <= filter.until)) out.push({ ...base, booking_id: b.id, due: b.due, what: b.brief ?? 'one-off' })
    }
    return out.sort((a, b) => a.due - b.due)
  }

  /**
   * Every moment an armed entry or a pending booking is due inside a window, from now on — what the calendar draws
   * ahead of today. Bounded per entry, because `every: 5m` across a fortnight is a smear, not a calendar.
   */
  scheduledBetween(from: number, to: number, filter: { project_id?: string; watched?: (projectId?: string) => boolean } = {}, now = Date.now()): UpcomingOccurrence[] {
    const out: UpcomingOccurrence[] = []
    const lo = Math.max(from, now)
    for (const row of this.list(filter.project_id ? { project_id: filter.project_id } : {})) {
      if (filter.watched && !filter.watched(row.project_id)) continue
      const proc = this.store.processes.get(row.process_id)
      if (!proc) continue
      const base = { process_id: proc.id, display_name: proc.display_name, ...(row.project_id ? { project_id: row.project_id } : {}) }
      if (row.armed) for (const entry of proc.timetable) {
        const st = row.entries[entry.id]
        if (st?.next_due === undefined) continue
        const rule = parseTimetableRule(entry)
        const what = describeTimetableEntry(entry)
        for (let due: number | undefined = st.next_due, n = 0; due !== undefined && due <= to && n < 60; due = nextOccurrence(rule, due, { zone: this.zone(entry), anchor: st.anchor }), n++) {
          if (due >= lo) out.push({ ...base, entry_id: entry.id, due, what })
        }
      }
      for (const b of row.bookings) if (b.state === 'pending' && b.due >= lo && b.due <= to) out.push({ ...base, booking_id: b.id, due: b.due, what: b.brief ?? 'one-off' })
    }
    return out.sort((a, b) => a.due - b.due)
  }
}
