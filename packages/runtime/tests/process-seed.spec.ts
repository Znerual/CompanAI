/**
 * The process folder seeds definitions; it does not roll back what the company approved since.
 *
 * Every boot loads the folder. A file older than the registered current version used to become current again, so a
 * deploy on 2026-10-19 put experiment-series back from 1.41.0 to its 1.2.1 seed and reflection from 1.0.34 to 1.0.5.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'

const proc = (version: string, stage = 'work') => `
id: seed-probe
version: ${version}
display_name: Seed probe
kind: company
auto_execute: false
human_start: true
reflect: false
stages:
  - id: ${stage}
    display_name: Work
    owner: engineering
    metadata: { description: Do the work }
    gate: { type: management, decided_by: human, require_artefact: false }
    ends_line: true
`

function folder(version: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'companai-seed-'))
  mkdirSync(join(dir, 'research'))
  writeFileSync(join(dir, 'research', 'seed-probe.yaml'), proc(version))
  return dir
}

describe('loading the process folder', () => {
  it('keeps a newer registered version current and stores the older file beside it', () => {
    const { services } = makeServices(async () => ({}))
    const { engine, core } = services
    engine.registerProcess(proc('1.41.0', 'approved'), 'process-change:run_x', 'management')

    const result = engine.loadProcessDir(folder('1.2.1'))
    expect(result.loaded).toContain('seed-probe@1.2.1')
    expect(core.store.processes.require('seed-probe').version).toBe('1.41.0')
    expect(core.store.processes.require('seed-probe').stages.map(s => s.id)).toEqual(['approved'])
    expect(core.store.processes.versions('seed-probe').map(r => [r.version, r.current]).sort()).toEqual([['1.2.1', false], ['1.41.0', true]])

    // A second boot changes nothing.
    engine.loadProcessDir(folder('1.2.1'))
    expect(core.store.processes.require('seed-probe').version).toBe('1.41.0')
  })

  it('makes a newer file current, which is how a deployed seed update takes effect', () => {
    const { services } = makeServices(async () => ({}))
    const { engine, core } = services
    engine.registerProcess(proc('1.0.4'), 'test', 'human')
    engine.loadProcessDir(folder('1.1.0'))
    expect(core.store.processes.require('seed-probe').version).toBe('1.1.0')
  })

  it('loads a process the store has never seen as current', () => {
    const { services } = makeServices(async () => ({}))
    services.engine.loadProcessDir(folder('1.0.0'))
    expect(services.core.store.processes.require('seed-probe').version).toBe('1.0.0')
  })
})
