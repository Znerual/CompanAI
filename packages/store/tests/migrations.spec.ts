import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { applied, runMigrations, type Migration } from '../src/migrations.ts'

function db() {
  const d = new DatabaseSync(':memory:')
  d.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  return d
}

const tx = <T>(fn: () => T): T => fn()

function step(id: string, log: string[], body?: (d: DatabaseSync) => void): Migration {
  return { id, up: d => { log.push(id); body?.(d) } }
}

describe('runMigrations', () => {
  it('runs every step once, in order', () => {
    const d = db()
    const log: string[] = []
    const steps = [step('0001-a', log), step('0002-b', log)]
    expect(runMigrations(d, steps, tx)).toEqual(['0001-a', '0002-b'])
    expect(log).toEqual(['0001-a', '0002-b'])
    expect(runMigrations(d, steps, tx)).toEqual([])
    expect(log).toEqual(['0001-a', '0002-b'])
    expect(applied(d)).toEqual(['0001-a', '0002-b'])
  })

  it('runs only what is new when a step is added later', () => {
    const d = db()
    const log: string[] = []
    runMigrations(d, [step('0001-a', log)], tx)
    expect(runMigrations(d, [step('0001-a', log), step('0002-b', log)], tx)).toEqual(['0002-b'])
    expect(log).toEqual(['0001-a', '0002-b'])
  })

  it('refuses to run a step out of order', () => {
    const d = db()
    const log: string[] = []
    expect(() => runMigrations(d, [step('0002-b', log), step('0001-a', log)], tx)).toThrow(/order/)
    expect(log).toEqual([])
  })

  it('refuses two steps with the same id', () => {
    const log: string[] = []
    expect(() => runMigrations(db(), [step('0001-a', log), step('0001-a', log)], tx)).toThrow(/0001-a/)
  })

  it('stops at the first failure and does not record it', () => {
    const d = db()
    const log: string[] = []
    const boom: Migration = { id: '0002-boom', up: () => { throw new Error('nope') } }
    expect(() => runMigrations(d, [step('0001-a', log), boom, step('0003-c', log)], tx)).toThrow('nope')
    expect(applied(d)).toEqual(['0001-a'])
    expect(log).toEqual(['0001-a'])
  })

  it('treats a step whose work a kv key already records as done', () => {
    const d = db()
    d.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('ledger.project_backfill', JSON.stringify(true))
    const log: string[] = []
    const steps: Migration[] = [{ id: '0001-backfill', supersedesKv: 'ledger.project_backfill', up: d2 => { log.push('ran'); void d2 } }]
    expect(runMigrations(d, steps, tx)).toEqual([])
    expect(log).toEqual([])
    expect(applied(d)).toEqual(['0001-backfill'])
  })

  it('runs a kv-guarded step when the key says the work was undone', () => {
    const d = db()
    d.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('ledger.project_backfill', JSON.stringify(false))
    const undone: string[] = []
    expect(runMigrations(d, [{ id: '0001-backfill', supersedesKv: 'ledger.project_backfill', up: () => { undone.push('ran') } }], tx)).toEqual(['0001-backfill'])
    expect(undone).toEqual(['ran'])
  })

  it('runs a kv-guarded step when the key is absent', () => {
    const d = db()
    const log: string[] = []
    const steps: Migration[] = [{ id: '0001-backfill', supersedesKv: 'ledger.project_backfill', up: () => { log.push('ran') } }]
    expect(runMigrations(d, steps, tx)).toEqual(['0001-backfill'])
    expect(log).toEqual(['ran'])
  })
})
