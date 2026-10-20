/**
 * When a `Timetable` entry is next due. Every expected instant here was worked out by hand from the calendar and
 * the Vienna offsets (CEST is UTC+2 until 03:00 on 2026-10-25, CET is UTC+1 after it), never by the code under test.
 */
import { describe, expect, it } from 'vitest'
import { catchUpGrace, holdUntil, nextOccurrence, parseTimetableRule } from '../src/index.ts'

const VIENNA = 'Europe/Vienna'
const at = (iso: string) => Date.parse(iso)
const next = (spec: Parameters<typeof parseTimetableRule>[0], after: string, opts: { anchor?: string; zone?: string } = {}) => {
  const due = nextOccurrence(parseTimetableRule(spec), at(after), { zone: opts.zone ?? VIENNA, ...(opts.anchor ? { anchor: at(opts.anchor) } : {}) })
  return due === undefined ? undefined : new Date(due).toISOString()
}

describe('a calendar entry', () => {
  it('is due at nine in the morning where the company is', () => {
    expect(next({ every: 'day at 09:00' }, '2026-10-20T05:00:00Z')).toBe('2026-10-20T07:00:00.000Z')
    expect(next({ every: 'day at 09:00' }, '2026-10-20T07:00:00Z')).toBe('2026-10-21T07:00:00.000Z')
  })
})

describe('a calendar entry across the clocks', () => {
  it('keeps nine in the morning when daylight saving ends', () => {
    // 10:00 CEST on Saturday; Sunday 09:00 is already CET.
    expect(next({ every: 'day at 09:00' }, '2026-10-24T08:00:00Z')).toBe('2026-10-25T08:00:00.000Z')
  })
  it('runs a time the clocks skip an hour late rather than not at all', () => {
    // 02:30 does not exist in Vienna on 2026-03-29; the clock reads 03:30 CEST at 01:30Z.
    expect(next({ every: 'day at 02:30' }, '2026-03-28T12:00:00Z')).toBe('2026-03-29T01:30:00.000Z')
  })
  it('runs a time the clocks pass twice only the first time', () => {
    expect(next({ every: 'day at 02:30' }, '2026-10-24T12:00:00Z')).toBe('2026-10-25T00:30:00.000Z')
    expect(next({ every: 'day at 02:30' }, '2026-10-25T00:30:00Z')).toBe('2026-10-26T01:30:00.000Z')
  })
  it('reads the zone an entry names over the company one', () => {
    expect(next({ every: 'day at 09:00' }, '2026-10-20T05:00:00Z', { zone: 'UTC' })).toBe('2026-10-20T09:00:00.000Z')
  })
})

describe('the calendar phrases', () => {
  it('picks the next named weekday', () => {
    // Tuesday 2026-10-20; the next Thursday is the 22nd, still CEST.
    expect(next({ every: 'mon,thu at 08:30' }, '2026-10-20T05:00:00Z')).toBe('2026-10-22T06:30:00.000Z')
    expect(next({ every: 'mon-wed at 08:30' }, '2026-10-22T05:00:00Z')).toBe('2026-10-26T07:30:00.000Z')
  })
  it('skips the weekend for a weekday entry', () => {
    expect(next({ every: 'weekday at 09:00' }, '2026-10-23T08:00:00Z')).toBe('2026-10-26T08:00:00.000Z')
  })
  it('waits for a day of the month that exists', () => {
    expect(next({ every: 'month on 1 at 07:00' }, '2026-10-20T05:00:00Z')).toBe('2026-11-01T06:00:00.000Z')
    expect(next({ every: 'month on 31 at 07:00' }, '2026-11-01T00:00:00Z')).toBe('2026-12-31T06:00:00.000Z')
  })
  it('means exactly the times it lists', () => {
    expect(next({ every: 'day at 07:00, 13:30' }, '2026-10-20T06:00:00Z')).toBe('2026-10-20T11:30:00.000Z')
    expect(next({ every: 'day at 07:00, 13:30' }, '2026-10-20T11:30:00Z')).toBe('2026-10-21T05:00:00.000Z')
  })
  it('refuses what it cannot read', () => {
    expect(() => parseTimetableRule({ every: 'day at 25:00' })).toThrow(/no such time/)
    expect(() => parseTimetableRule({ every: 'funday at 09:00' })).toThrow(/unknown day/)
    expect(() => parseTimetableRule({ every: 'sometimes' })).toThrow(/cannot read/)
  })
})

describe('a cron entry', () => {
  it('reads five fields in the company zone', () => {
    expect(next({ cron: '0 9 * * 1-5' }, '2026-10-23T08:00:00Z')).toBe('2026-10-26T08:00:00.000Z')
    expect(next({ cron: '*/15 * * * *' }, '2026-10-20T05:07:00Z')).toBe('2026-10-20T05:15:00.000Z')
  })
  it('matches a restricted day of the month or of the week, as cron does', () => {
    // Sunday 2026-11-01: Friday the 6th comes before the 13th.
    expect(next({ cron: '0 9 13 * fri' }, '2026-11-01T00:00:00Z')).toBe('2026-11-06T08:00:00.000Z')
  })
  it('refuses a malformed line', () => {
    expect(() => parseTimetableRule({ cron: '0 9 * *' })).toThrow(/five fields/)
    expect(() => parseTimetableRule({ cron: '61 9 * * *' })).toThrow(/outside/)
  })
})

describe('an interval entry', () => {
  it('keeps the rhythm of when it was armed', () => {
    expect(next({ every: '4h' }, '2026-10-20T13:00:00Z', { anchor: '2026-10-20T06:00:00Z' })).toBe('2026-10-20T14:00:00.000Z')
    expect(next({ every: '1h30m' }, '2026-10-20T06:00:00Z', { anchor: '2026-10-20T06:00:00Z' })).toBe('2026-10-20T07:30:00.000Z')
  })
  it('is not a poll', () => {
    expect(() => parseTimetableRule({ every: '2m' })).toThrow(/shorter than 5 minutes/)
  })
})

describe('a one-off entry', () => {
  it('is due once, at the wall clock it names', () => {
    expect(next({ at: '2026-10-24T09:00' }, '2026-10-20T05:00:00Z')).toBe('2026-10-24T07:00:00.000Z')
    expect(next({ at: '2026-10-24T09:00' }, '2026-10-24T07:00:00Z')).toBeUndefined()
    expect(next({ at: '2026-10-24T09:00Z' }, '2026-10-20T05:00:00Z')).toBe('2026-10-24T09:00:00.000Z')
  })
  it('refuses a date that does not exist', () => {
    expect(() => parseTimetableRule({ at: '2026-02-30T09:00' })).toThrow(/no such date/)
  })
})

describe('how late a missed occurrence may still start', () => {
  const grace = (spec: Parameters<typeof parseTimetableRule>[0], due: string) => catchUpGrace(parseTimetableRule(spec), at(due), VIENNA)
  it('is half the period, at most twelve hours, and a day for a one-off', () => {
    expect(grace({ every: '4h' }, '2026-10-20T06:00:00Z')).toBe(2 * 3600_000)
    expect(grace({ every: 'day at 09:00' }, '2026-10-20T07:00:00Z')).toBe(12 * 3600_000)
    expect(grace({ every: 'mon at 09:00' }, '2026-10-19T07:00:00Z')).toBe(12 * 3600_000)
    expect(grace({ at: '2026-10-24T09:00' }, '2026-10-24T07:00:00Z')).toBe(24 * 3600_000)
  })
})

describe('a hold', () => {
  const from = at('2026-10-20T10:00:00Z') // a Tuesday
  it('releases after a duration, at a date, or at the next matching calendar time', () => {
    expect(holdUntil({ after: '4h' }, from, VIENNA)).toBe(at('2026-10-20T14:00:00Z'))
    expect(holdUntil({ not_before: '2026-10-24T09:00' }, from, VIENNA)).toBe(at('2026-10-24T07:00:00Z'))
    expect(holdUntil({ at: 'mon at 09:00' }, from, VIENNA)).toBe(at('2026-10-26T08:00:00Z'))
  })
  it('reads a calendar time without the word "at"', () => {
    expect(holdUntil({ at: 'mon 09:00' }, from, VIENNA)).toBe(at('2026-10-26T08:00:00Z'))
  })
})
