import { describe, expect, it } from 'vitest'
import { makeServices } from './harness.ts'

const idle = async () => ({ text: 'ok' })

describe('process changes are bounded', () => {
  it('withholds companai_propose_process_change from reflections unless personas may change processes', () => {
    const { services } = makeServices(idle)
    const run = services.engine.createRun({ process_id: 'research-to-product', initiator: 'human:alice', run_context: { topic: 'limits' } })
    const names = (s: typeof services) => s.core.memory.reflectionTools(s.engine.run(run.id), 'scientific:p:default').map(t => t.name)
    expect(names(services)).not.toContain('companai_propose_process_change')
    expect(names(services)).toContain('companai_nominate_global_memory')

    const open = makeServices(idle, {}, { processChanges: { fromPersonas: true, maxDefinitionChars: 24000 } }).services
    const run2 = open.engine.createRun({ process_id: 'research-to-product', initiator: 'human:alice', run_context: { topic: 'limits' } })
    expect(open.core.memory.reflectionTools(open.engine.run(run2.id), 'scientific:p:default').map(t => t.name)).toContain('companai_propose_process_change')
  })

  it('refuses a proposed definition above maxDefinitionChars', async () => {
    const { services } = makeServices(idle, {}, { processChanges: { fromPersonas: false, maxDefinitionChars: 1000 } })
    const pc = services.core.memory.proposeProcessChange({ process_id: 'experiment-series', requested_by: 'human:alice', rationale: 'test', change: 'grow it' })
    const tools = new Map(services.core.memory.processChangeTools(services.engine.run(pc.id), 'management:p:default').map(t => [t.name, t]))
    const read = tools.get('companai_read_process') as unknown as { execute: (a: unknown, e: unknown) => Promise<string> }
    const propose = tools.get('companai_propose_process_version') as unknown as { execute: (a: unknown, e: unknown) => Promise<string> }
    const yaml = (await read.execute({ process_id: 'experiment-series' }, {})).replace(/^version: .*/m, 'version: 9.0.0')
    expect(yaml.length).toBeGreaterThan(1000)
    expect(await propose.execute({ yaml, summary: 'bigger' }, {})).toMatch(/^not accepted: the definition is \d+ characters, above the limit of 1000/)
  })
})
