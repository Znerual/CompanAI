/**
 * Timetable — when a process starts itself, and when a held stage may start.
 *
 * A `Timetable` entry is written in one of three ways: `every:` (a calendar phrase such as `day at 09:00`,
 * `mon,thu at 08:30`, `month on 1 at 07:00`, or a fixed interval such as `4h`), `at:` (one date-time, once) or
 * `cron:` (five fields, for what the phrases cannot say). Every calendar form is read into the same cron fields, so
 * there is one answer to "when is this next due", and it is computed in the `Company time zone` rather than in the
 * clock of the machine: "09:00" is nine in the morning in Vienna on both sides of a daylight saving change.
 *
 * Pure: no I/O and no clock of its own. The engine passes `after` and the zone in.
 */
import { z } from 'zod'
import { KEBAB_RE } from './ids.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** A fixed interval shorter than this is a poll, not a Timetable. */
export const MIN_INTERVAL_MS = 5 * MINUTE
/** How long a one-off Occurrence missed while the company was down may still start late. */
export const ONCE_GRACE_MS = DAY
/** The most a repeating Occurrence may start late, however long its period. */
export const MAX_REPEAT_GRACE_MS = 12 * HOUR

const kebab = z.string().regex(KEBAB_RE, 'must be a slug (a-z, 0-9, -, _)')

export const TimetableEntry = z.object({
  /** Names the entry, so an Occurrence can say which entry it answers and the overlap rule can find its predecessor. */
  id: kebab,
  every: z.string().min(1).optional(),
  at: z.string().min(1).optional(),
  cron: z.string().min(1).optional(),
  /** IANA zone; the `Company time zone` when absent. */
  time_zone: z.string().min(1).optional(),
  /** What the run is about, handed to it as its topic. */
  brief: z.string().optional(),
  /** `Usage cap` of each Occurrence's run; none unless somebody asks for one. */
  usage_cap_tokens: z.number().int().min(0).optional(),
  /** Spend cap of each Occurrence's run, in USD. */
  budget_cap_usd: z.number().min(0).optional(),
  /**
   * A `Due check`, by name: asked when the entry comes due whether there is anything for the run to do. A false
   * answer is a Skipped occurrence, never a failure. Checks are registered in code, like tool sets.
   */
  when: kebab.optional(),
  /** The run waits for an idle company (a housekeeping lane) instead of starting at once; not idle by the next moment is a skip. */
  when_idle: z.boolean().default(false),
  /** `project`: one Occurrence per active project — one with a Goal or a run in the last 30 days. Company processes only. */
  for_each: z.enum(['project']).optional(),
}).superRefine((e, ctx) => {
  const forms = [e.every, e.at, e.cron].filter(v => v !== undefined).length
  if (forms !== 1) { ctx.addIssue({ code: 'custom', message: `timetable entry ${e.id} needs exactly one of every, at, cron` }); return }
  try { parseTimetableRule(e) } catch (err) { ctx.addIssue({ code: 'custom', message: `timetable entry ${e.id}: ${(err as Error).message}` }) }
  if (e.time_zone && !validZone(e.time_zone)) ctx.addIssue({ code: 'custom', message: `timetable entry ${e.id}: unknown time zone ${e.time_zone}` })
})
export type TimetableEntry = z.infer<typeof TimetableEntry>

/** The earliest moment a stage may start inside a run. Exactly one of the three. */
export const StageHold = z.object({
  /** A duration after the previous stage's gate approved (after the run was created, on a first stage). */
  after: z.string().min(1).optional(),
  /** A date-time in the `Company time zone`, or with an offset of its own. */
  not_before: z.string().min(1).optional(),
  /** The next matching calendar time after the previous gate approved: `mon at 09:00`, `day at 07:30`. */
  at: z.string().min(1).optional(),
}).superRefine((h, ctx) => {
  const forms = [h.after, h.not_before, h.at].filter(v => v !== undefined).length
  if (forms !== 1) { ctx.addIssue({ code: 'custom', message: 'a hold needs exactly one of after, not_before, at' }); return }
  try {
    if (h.after !== undefined) parseDuration(h.after)
    if (h.not_before !== undefined) parseLocalDateTime(h.not_before)
    if (h.at !== undefined) parseCalendarPhrase(h.at)
  } catch (err) { ctx.addIssue({ code: 'custom', message: `hold: ${(err as Error).message}` }) }
})
export type StageHold = z.infer<typeof StageHold>

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Cron fields as sets; `domAny`/`dowAny` keep the cron rule that a restricted day-of-month OR day-of-week matches. */
export interface CronFields { minutes: number[]; hours: number[]; doms: Set<number>; months: Set<number>; dows: Set<number>; domAny: boolean; dowAny: boolean }
/** A local wall-clock date-time, or an absolute instant when the text carried its own offset. */
export type LocalDateTime = { y: number; mo: number; d: number; h: number; mi: number } | { instant: number }

export type TimetableRule =
  | { kind: 'calendar'; fields: CronFields }
  | { kind: 'interval'; ms: number }
  | { kind: 'once'; at: LocalDateTime }

export function parseTimetableRule(entry: Pick<TimetableEntry, 'every' | 'at' | 'cron'>): TimetableRule {
  if (entry.cron !== undefined) return { kind: 'calendar', fields: parseCron(entry.cron) }
  if (entry.at !== undefined) return { kind: 'once', at: parseLocalDateTime(entry.at) }
  if (entry.every === undefined) throw new Error('needs one of every, at, cron')
  const text = entry.every.trim()
  if (/^\d/.test(text)) {
    const ms = parseDuration(text)
    if (ms < MIN_INTERVAL_MS) throw new Error(`every ${text} is shorter than ${MIN_INTERVAL_MS / MINUTE} minutes`)
    return { kind: 'interval', ms }
  }
  return { kind: 'calendar', fields: parseCalendarPhrase(text) }
}

/** `4h`, `30m`, `1d`, `1h30m`, `90s`. */
export function parseDuration(text: string): number {
  const t = text.trim().toLowerCase()
  const re = /(\d+)\s*(d|h|m|s)/gy
  let ms = 0
  let m: RegExpExecArray | null
  let consumed = 0
  while ((m = re.exec(t))) {
    ms += Number(m[1]) * { d: DAY, h: HOUR, m: MINUTE, s: 1000 }[m[2] as 'd' | 'h' | 'm' | 's']
    consumed = re.lastIndex
    while (t[consumed] === ' ') consumed++
    re.lastIndex = consumed
  }
  if (!t || consumed !== t.length || ms <= 0) throw new Error(`cannot read duration "${text}" (write 4h, 30m, 1d, 1h30m)`)
  return ms
}

const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

function dayIndex(name: string): number {
  const i = DOW_NAMES.indexOf(name.slice(0, 3) as typeof DOW_NAMES[number])
  if (i < 0) throw new Error(`unknown day "${name}" (write mon, tue, wed, thu, fri, sat, sun)`)
  return i
}

function parseClock(text: string): { h: number; mi: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) throw new Error(`cannot read time "${text}" (write HH:MM)`)
  const h = Number(m[1]), mi = Number(m[2])
  if (h > 23 || mi > 59) throw new Error(`no such time ${text}`)
  return { h, mi }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

/**
 * `day at 09:00`, `weekday at 09:00`, `mon,thu at 08:30`, `mon-fri at 07:00, 13:00`, `month on 1,15 at 07:00`.
 * Several times after `at` all apply on every matching day.
 */
export function parseCalendarPhrase(text: string): CronFields {
  // "at" is optional before the times: `mon at 09:00` and `mon 09:00` say the same thing.
  const m = /^(.+?)\s+(?:at\s+)?(\d{1,2}:\d{2}(?:\s*,\s*\d{1,2}:\d{2})*)$/i.exec(text.trim())
  if (!m) throw new Error(`cannot read "${text}" (write day at 09:00, mon,thu at 08:30, month on 1 at 07:00, or an interval such as 4h)`)
  const when = m[1]!.trim().toLowerCase()
  const clocks = m[2]!.split(',').map(parseClock)
  const fields: CronFields = { minutes: [], hours: [], doms: new Set(range(1, 31)), months: new Set(range(1, 12)), dows: new Set(range(0, 6)), domAny: true, dowAny: true }
  if (when === 'day') { /* every day */ }
  else if (when === 'weekday') { fields.dows = new Set(range(1, 5)); fields.dowAny = false }
  else if (when.startsWith('month')) {
    const on = /^month\s+on\s+([\d,\s]+)$/.exec(when)
    if (!on) throw new Error(`cannot read "${text}" (write month on 1 at 07:00)`)
    const days = on[1]!.split(',').map(s => Number(s.trim()))
    if (days.some(d => !Number.isInteger(d) || d < 1 || d > 31)) throw new Error(`no such day of the month in "${text}"`)
    fields.doms = new Set(days); fields.domAny = false
  } else {
    const dows = new Set<number>()
    for (const part of when.split(',').map(s => s.trim())) {
      const [a, b] = part.split('-').map(s => s.trim())
      if (b === undefined) dows.add(dayIndex(a!))
      else { let i = dayIndex(a!); const end = dayIndex(b); for (;;) { dows.add(i); if (i === end) break; i = (i + 1) % 7 } }
    }
    fields.dows = dows; fields.dowAny = false
  }
  // Times are kept as pairs, so `07:00, 13:30` does not also mean 07:30 and 13:00.
  return withClocks(fields, clocks)
}

/** Calendar phrases with several times carry exact pairs; cron fields are a product. Both are stored as a pair list. */
interface ClockedFields extends CronFields { clocks?: { h: number; mi: number }[] }
function withClocks(fields: CronFields, clocks: { h: number; mi: number }[]): CronFields {
  const out: ClockedFields = { ...fields, hours: [...new Set(clocks.map(c => c.h))].sort((a, b) => a - b), minutes: [...new Set(clocks.map(c => c.mi))].sort((a, b) => a - b), clocks: [...clocks].sort((a, b) => a.h - b.h || a.mi - b.mi) }
  return out
}

function cronField(text: string, min: number, max: number, names?: readonly string[]): Set<number> {
  const out = new Set<number>()
  for (const part of text.split(',')) {
    const [body, stepText] = part.split('/')
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in cron field "${text}"`)
    const value = (s: string) => {
      const lower = s.toLowerCase()
      const named = names?.indexOf(lower.slice(0, 3))
      const n = named !== undefined && named >= 0 ? named : Number(s)
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`cron value ${s} is outside ${min}-${max}`)
      return n
    }
    let from: number, to: number
    if (body === '*') { from = min; to = max }
    else if (body!.includes('-')) { const [a, b] = body!.split('-'); from = value(a!); to = value(b!) }
    else { from = value(body!); to = stepText === undefined ? from : max }
    if (from > to) throw new Error(`cron range ${body} runs backwards`)
    for (let i = from; i <= to; i += step) out.add(i)
  }
  return out
}

/** Five fields: minute hour day-of-month month day-of-week. Day-of-week 0 and 7 are both Sunday. */
export function parseCron(text: string): CronFields {
  const parts = text.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error(`cron "${text}" needs five fields: minute hour day-of-month month day-of-week`)
  const [mi, h, dom, mo, dow] = parts as [string, string, string, string, string]
  const dows = cronField(dow, 0, 7, DOW_NAMES)
  if (dows.has(7)) { dows.delete(7); dows.add(0) }
  return {
    minutes: [...cronField(mi, 0, 59)].sort((a, b) => a - b),
    hours: [...cronField(h, 0, 23)].sort((a, b) => a - b),
    doms: cronField(dom, 1, 31), months: cronField(mo, 1, 12), dows,
    domAny: dom === '*', dowAny: dow === '*',
  }
}

/** `2026-10-24T09:00` (wall clock in the zone), `2026-10-24` (midnight), or with `Z`/an offset (an absolute instant). */
export function parseLocalDateTime(text: string): LocalDateTime {
  const t = text.trim()
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(t)) {
    const instant = Date.parse(t)
    if (Number.isNaN(instant)) throw new Error(`cannot read date "${text}"`)
    return { instant }
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(t)
  if (!m) throw new Error(`cannot read date "${text}" (write 2026-10-24T09:00)`)
  const v = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4] ?? 0), mi: Number(m[5] ?? 0) }
  const check = new Date(Date.UTC(v.y, v.mo - 1, v.d, v.h, v.mi))
  if (check.getUTCMonth() !== v.mo - 1 || check.getUTCDate() !== v.d || v.h > 23 || v.mi > 59) throw new Error(`no such date ${text}`)
  return v
}

/** The instant a written date-time names: its own offset when it carries one, the zone's wall clock otherwise. */
export function resolveLocalDateTime(text: string, zone: string): number {
  const v = parseLocalDateTime(text)
  return 'instant' in v ? v.instant : zonedInstant(v, zone)
}

// ---------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------

export function validZone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true } catch { return false }
}

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formatters.set(zone, f)
  }
  return f
}

/** The wall clock in `zone` at `instant`. */
export function wallClock(instant: number, zone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = Object.fromEntries(formatter(zone).formatToParts(new Date(instant)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]))
  return { y: parts.year!, mo: parts.month!, d: parts.day!, h: parts.hour! % 24, mi: parts.minute!, s: parts.second! }
}

function offsetAt(instant: number, zone: string): number {
  const w = wallClock(instant, zone)
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(instant / 1000) * 1000
}

/**
 * The instant a wall-clock time in `zone` names. A time the clocks skip (02:30 on the morning they spring forward)
 * is the instant the clock reads it an hour late, so the work happens rather than vanishing; a time they pass
 * twice (02:30 on the morning they fall back) is the first of the two.
 */
export function zonedInstant(v: { y: number; mo: number; d: number; h: number; mi: number }, zone: string): number {
  const naive = Date.UTC(v.y, v.mo - 1, v.d, v.h, v.mi)
  const candidates = [...new Set([offsetAt(naive - DAY, zone), offsetAt(naive, zone), offsetAt(naive + DAY, zone)])].map(o => naive - o)
  const exact = candidates.filter(c => { const w = wallClock(c, zone); return w.y === v.y && w.mo === v.mo && w.d === v.d && w.h === v.h && w.mi === v.mi }).sort((a, b) => a - b)
  if (exact.length) return exact[0]!
  // In a gap: the offset in force before it, which lands the instant after the jump.
  return naive - offsetAt(naive - DAY, zone)
}

// ---------------------------------------------------------------------------
// Next occurrence
// ---------------------------------------------------------------------------

/** How many days ahead a calendar rule is searched. Five years covers a 29 February. */
const SEARCH_DAYS = 5 * 366 + 1

function dayMatches(f: CronFields, y: number, mo: number, d: number): boolean {
  if (!f.months.has(mo)) return false
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay()
  if (f.domAny && f.dowAny) return true
  if (f.domAny) return f.dows.has(dow)
  if (f.dowAny) return f.doms.has(d)
  return f.doms.has(d) || f.dows.has(dow)
}

function clocksOf(f: CronFields): { h: number; mi: number }[] {
  const own = (f as ClockedFields).clocks
  if (own) return own
  return f.hours.flatMap(h => f.minutes.map(mi => ({ h, mi })))
}

/**
 * The first instant strictly after `after` at which the rule is due, or undefined when it never is again (a
 * one-off already past, a calendar rule naming a day that does not exist). An interval counts from `anchor` — when
 * the Timetable was armed — so it keeps its rhythm across restarts.
 */
export function nextOccurrence(rule: TimetableRule, after: number, opts: { zone: string; anchor?: number }): number | undefined {
  if (rule.kind === 'interval') {
    const anchor = opts.anchor ?? after
    if (anchor > after) return anchor
    return anchor + (Math.floor((after - anchor) / rule.ms) + 1) * rule.ms
  }
  if (rule.kind === 'once') {
    const due = onceInstant(rule, opts.zone)
    return due > after ? due : undefined
  }
  const f = rule.fields
  const clocks = clocksOf(f)
  const start = wallClock(after, opts.zone)
  for (let i = 0; i < SEARCH_DAYS; i++) {
    const day = new Date(Date.UTC(start.y, start.mo - 1, start.d + i))
    const y = day.getUTCFullYear(), mo = day.getUTCMonth() + 1, d = day.getUTCDate()
    if (!dayMatches(f, y, mo, d)) continue
    for (const c of clocks) {
      const due = zonedInstant({ y, mo, d, h: c.h, mi: c.mi }, opts.zone)
      if (due > after) return due
    }
  }
  return undefined
}

/** The moment a one-off rule names. */
export function onceInstant(rule: Extract<TimetableRule, { kind: 'once' }>, zone: string): number {
  return 'instant' in rule.at ? rule.at.instant : zonedInstant(rule.at, zone)
}

/**
 * How late an Occurrence missed while the company was down may still start: half its period, at most twelve hours,
 * and a day for a one-off, which never comes again.
 */
export function catchUpGrace(rule: TimetableRule, due: number, zone: string): number {
  if (rule.kind === 'once') return ONCE_GRACE_MS
  const following = nextOccurrence(rule, due, { zone, anchor: due })
  if (following === undefined) return ONCE_GRACE_MS
  return Math.min(MAX_REPEAT_GRACE_MS, Math.floor((following - due) / 2))
}

/** The instant a `Hold` releases its stage, counted from `from` (the previous gate's approval, or the run's creation). */
export function holdUntil(hold: StageHold, from: number, zone: string): number {
  if (hold.after !== undefined) return from + parseDuration(hold.after)
  if (hold.not_before !== undefined) return resolveLocalDateTime(hold.not_before, zone)
  return nextOccurrence({ kind: 'calendar', fields: parseCalendarPhrase(hold.at!) }, from, { zone }) ?? from
}

/** One line a person reads in the library: `every day at 09:00`, `once on 2026-10-24T09:00`, `cron 0 9 * * 1-5`. */
export function describeTimetableEntry(e: Pick<TimetableEntry, 'every' | 'at' | 'cron' | 'time_zone'>): string {
  const what = e.every !== undefined ? `every ${e.every}` : e.at !== undefined ? `once on ${e.at}` : `cron ${e.cron}`
  return e.time_zone ? `${what} (${e.time_zone})` : what
}

export function describeHold(h: StageHold): string {
  if (h.after !== undefined) return `${h.after} after the previous gate`
  if (h.not_before !== undefined) return `not before ${h.not_before}`
  return `at the next ${h.at}`
}

// ---------------------------------------------------------------------------
// Where a Timetable is armed, and what it has done there
// ---------------------------------------------------------------------------

/** Why an `Occurrence` started no run. */
export const SkipReason = z.enum(['overlap', 'missed', 'nothing_due', 'not_idle', 'start_failed'])
export type SkipReason = z.infer<typeof SkipReason>

export const OccurrenceSkip = z.object({
  /** The Timetable entry, or `booking:<id>` for a one-off. */
  entry_id: z.string(),
  /** The project of a `for_each: project` entry's Occurrence. */
  project_id: z.string().optional(),
  due: z.number(),
  reason: SkipReason,
  at: z.number(),
  /** The open run that made it an overlap. */
  run_id: z.string().optional(),
  /** How many earlier Occurrences the same outage swallowed, beyond this one. */
  also_missed: z.number().int().min(0).optional(),
  /** A person has seen this skip; a missed one-off stops asking for attention once somebody has. */
  acknowledged: z.boolean().optional(),
})
export type OccurrenceSkip = z.infer<typeof OccurrenceSkip>

/** What one entry has done where its Timetable is armed. */
export const EntryState = z.object({
  /** The rule as it was read, so a new process version with a different rule recomputes its next due time. */
  rule_key: z.string(),
  /** What an interval counts from: when the entry was first armed. */
  anchor: z.number(),
  /** Absent once a one-off has had its moment. */
  next_due: z.number().optional(),
  count: z.number().int().min(0).default(0),
  last_run_id: z.string().optional(),
  /** Skips in a row whose reason was something other than nothing being due. */
  consecutive_skips: z.number().int().min(0).default(0),
  /** A `for_each: project` entry: the last run and the skips in a row, per project. */
  per_project: z.record(z.string(), z.object({ last_run_id: z.string().optional(), consecutive_skips: z.number().int().min(0).default(0) })).default({}),
})
export type EntryState = z.infer<typeof EntryState>

/** A one-off `Occurrence` someone booked: this process, at this moment, once. */
export const OccurrenceBooking = z.object({
  id: z.string(),
  due: z.number(),
  booked_by: z.string(),
  booked_at: z.number(),
  brief: z.string().optional(),
  state: z.enum(['pending', 'started', 'skipped', 'cancelled']).default('pending'),
  run_id: z.string().optional(),
})
export type OccurrenceBooking = z.infer<typeof OccurrenceBooking>

/** One process's Timetable in one place: the company (no project) or one project. */
export const TimetableArming = z.object({
  /** `<process_id>@company` or `<process_id>@<project_id>`. */
  id: z.string(),
  process_id: z.string(),
  project_id: z.string().optional(),
  armed: z.boolean(),
  armed_at: z.number().optional(),
  changed_by: z.string(),
  entries: z.record(z.string(), EntryState).default({}),
  /** The most recent Skipped occurrences, newest last, bounded. */
  skips: z.array(OccurrenceSkip).default([]),
  bookings: z.array(OccurrenceBooking).default([]),
  created_at: z.number(),
  updated_at: z.number(),
})
export type TimetableArming = z.infer<typeof TimetableArming>

export function armingId(processId: string, projectId?: string): string { return `${processId}@${projectId ?? 'company'}` }

/** The rule an entry state was computed from; a change means its next due time is recomputed. */
export function ruleKey(e: Pick<TimetableEntry, 'every' | 'at' | 'cron' | 'time_zone'>): string {
  return JSON.stringify([e.every ?? null, e.at ?? null, e.cron ?? null, e.time_zone ?? null])
}
