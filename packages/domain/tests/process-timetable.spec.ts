/** What a process definition may say about time: a `Timetable` on the process and a `Hold` on a stage. */
import { describe, expect, it } from 'vitest'
import { parseProcess, ProcessValidationError, renderProcessOverview, renderManagementCard } from '../src/index.ts'

const stage = (id: string, extra: Record<string, unknown> = {}) => ({ id, display_name: id, owner: 'scientific', metadata: { description: `stage ${id}` }, ...extra })
const proc = (extra: Record<string, unknown> = {}) => ({ id: 'daily-watch', display_name: 'Daily watch', stages: [stage('scan')], ...extra })

describe('a process with a timetable', () => {
  it('loads when it executes without a click', () => {
    const p = parseProcess(proc({ auto_execute: true, timetable: [{ id: 'morning', every: 'day at 09:00', brief: 'What appeared overnight?' }] }))
    expect(p.timetable).toHaveLength(1)
    expect(p.timetable[0]).toMatchObject({ id: 'morning', every: 'day at 09:00', brief: 'What appeared overnight?' })
    expect(renderProcessOverview(p)).toContain('every day at 09:00')
  })

  it('fails to load when it would wait for somebody to press start', () => {
    expect(() => parseProcess(proc({ timetable: [{ id: 'morning', every: 'day at 09:00' }] }))).toThrow(/auto_execute/)
  })

  it('fails to load with a rule it cannot read, or two entries of one name', () => {
    expect(() => parseProcess(proc({ auto_execute: true, timetable: [{ id: 'morning', every: 'day at 9am' }] }))).toThrow(ProcessValidationError)
    expect(() => parseProcess(proc({ auto_execute: true, timetable: [{ id: 'morning', every: 'day at 09:00', cron: '0 9 * * *' }] }))).toThrow(/exactly one of every, at, cron/)
    expect(() => parseProcess(proc({ auto_execute: true, timetable: [{ id: 'm', every: 'day at 09:00' }, { id: 'm', every: 'day at 10:00' }] }))).toThrow(/duplicate timetable entry/)
    expect(() => parseProcess(proc({ auto_execute: true, timetable: [{ id: 'm', every: 'day at 09:00', time_zone: 'Mars/Olympus' }] }))).toThrow(/unknown time zone/)
  })

  it('has no timetable unless it says so', () => {
    expect(parseProcess(proc()).timetable).toEqual([])
  })
})

describe('a stage with a hold', () => {
  it('loads with one of after, not_before or at, and says so to management', () => {
    const p = parseProcess(proc({ stages: [stage('scan'), stage('follow-up', { hold: { after: '4h' } })] }))
    expect(p.stages[1]!.hold).toEqual({ after: '4h' })
    expect(renderManagementCard(p.stages[1]!)).toContain('4h after the previous gate')
  })

  it('fails to load with two forms at once or one it cannot read', () => {
    expect(() => parseProcess(proc({ stages: [stage('scan', { hold: { after: '4h', at: 'mon at 09:00' } })] }))).toThrow(/exactly one of after, not_before, at/)
    expect(() => parseProcess(proc({ stages: [stage('scan', { hold: { after: 'soon' } })] }))).toThrow(/cannot read duration/)
  })
})
