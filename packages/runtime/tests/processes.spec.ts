import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseProcessYaml } from '@companai/domain'
import { makeServices } from './harness.ts'

const ROOT = resolve(import.meta.dirname, '../../..')

/** Every `.yaml` under `processes/`, except the template, which is a fill-in-the-blanks file and not a process. */
function definitions(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.yaml') && entry.name !== 'template.yaml') out.push({ path, text: readFileSync(path, 'utf8') })
    }
  }
  walk(join(ROOT, 'processes'))
  return out
}

/**
 * A definition that does not parse is not an error anyone sees: the loader skips it, the library comes up without
 * it, and the first symptom is a run that cannot be started weeks later. `dream-cycle` shipped broken this way —
 * its `dreamer` role was missing from `ROLE_NAMES`, so the file was silently absent from the library while its
 * own unit tests passed. This is the test that would have said so.
 */
describe('the shipped process definitions', () => {
  const files = definitions()

  it('are all parseable', () => {
    expect(files.length).toBeGreaterThan(10)
    const broken: string[] = []
    for (const f of files) {
      try { parseProcessYaml(f.text) } catch (e) { broken.push(`${f.path.replace(ROOT, '')}: ${(e as Error).message.split('\n').slice(0, 3).join(' ')}`) }
    }
    expect(broken).toEqual([])
  })

  it('are all in the library the company boots with', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const loaded = new Set(services.core.store.processes.list().map(p => p.id))
    const missing = files.map(f => parseProcessYaml(f.text).id).filter(id => !loaded.has(id))
    expect(missing).toEqual([])
  })

  it('ask only for tool sets that something registered', () => {
    const { services } = makeServices(async () => ({ text: 'ok' }))
    const registered = new Set(services.engine.listToolSets().map(t => t.name))
    const unknown: string[] = []
    for (const f of files) {
      const proc = parseProcessYaml(f.text)
      const named = [...proc.tool_sets, ...proc.stages.flatMap(st => [...st.tool_sets, ...st.steps.flatMap(step => step.tool_sets)])]
      for (const name of new Set(named)) if (!registered.has(name)) unknown.push(`${proc.id}: ${name}`)
    }
    expect(unknown).toEqual([])
  })
})
