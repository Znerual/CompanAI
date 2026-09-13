/**
 * How a step handled its tools, and whether it reported the way it was told to.
 *
 * These are facts about an `Attempt`, not judgements: nothing here decides what they are worth. They exist because
 * tool-calling quality is one of the things the company wants to learn from, and none of it was visible before —
 * a step that produced its artefact after ten failed calls looked identical to one that did not.
 */
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { summarizeForTest } from '../src/agents.ts'

const call = (callId: string, name: string): SessionEvent => ({ type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: '{}' } } as unknown as SessionEvent)
/**
 * A tool result as the harness appends it: one `tool-result` block carrying the model-facing text, `isError` when
 * the call failed, and an `error` object only when the failure had an internal identity. A guard denial has the
 * flag and the reason text but no `error` object, which is exactly the case that must not be read as a persona
 * mistake, so the fixture models the two separately.
 */
const result = (callId: string, opts: { error?: boolean; identified?: boolean; text?: string } = {}): SessionEvent => ({
  type: 'tool/result',
  data: {
    turn: 1, step: 1,
    message: {
      source: { callId },
      content: [{ type: 'tool-result', toolCallId: callId, text: opts.text ?? 'x', ...(opts.error ? { isError: true } : {}) }],
    },
    ...(opts.error && opts.identified ? { error: { name: 'ToolError', code: 'FAILED' } } : {}),
  },
} as unknown as SessionEvent)
const end = (): SessionEvent => ({ type: 'turn/end', data: { reason: { kind: 'stop' } } } as unknown as SessionEvent)

function summarize(events: SessionEvent[], refusals: string[] = []) {
  return summarizeForTest(events, 'ses_1', { provider: 'test', model: 'fake' }, 0, events.length, refusals)
}

describe('tool facts on a turn', () => {
  it('counts nothing when every tool call came back fine', () => {
    const r = summarize([call('c1', 'companai_catalogue_search'), result('c1'), end()])
    expect(r.toolErrors).toBe(0)
    expect(r.toolsFailed).toEqual({})
  })

  it('counts a failed call, and names the tool that failed', () => {
    const r = summarize([
      call('c1', 'companai_catalogue_search'), result('c1', { error: true }),
      call('c2', 'companai_catalogue_search'), result('c2', { error: true }),
      call('c3', 'read'), result('c3'),
      end(),
    ])
    expect(r.toolErrors).toBe(2)
    expect(r.toolsFailed).toEqual({ companai_catalogue_search: 2 })
  })

  it('reads a result that carries only the error flag, with no error object', () => {
    const r = summarize([call('c1', 'bash'), result('c1', { error: true }), end()])
    expect(r.toolErrors).toBe(1)
    expect(r.toolsFailed).toEqual({ bash: 1 })
  })

  it('reads a result identified by an error object as well as the flag', () => {
    const r = summarize([call('c1', 'bash'), result('c1', { error: true, identified: true }), end()])
    expect(r.toolErrors).toBe(1)
  })

  it("does not blame the persona for a call the company itself refused", () => {
    const closed = 'the research tools are closed for this turn'
    const r = summarize([
      call('c1', 'companai_catalogue_search'), result('c1', { error: true, text: `Error: ${closed}` }),
      call('c2', 'read'), result('c2', { error: true, text: 'Error: no such file' }),
      end(),
    ], [closed])
    expect(r.toolErrors).toBe(1)
    expect(r.toolsFailed).toEqual({ read: 1 })
    expect(r.toolRefusals).toBe(1)
  })

  it('does not let a refused second submit deny a contract the first one kept', () => {
    const r = summarize([
      call('c1', 'companai_submit'), result('c1'),
      call('c2', 'companai_submit'), result('c2', { error: true, text: 'Error: result already recorded: the task is complete' }),
      end(),
    ])
    expect(r.submitSchemaValid).toBe(true)
    expect(r.toolErrors).toBe(0)
    expect(r.toolRefusals).toBe(1)
  })

  it('says nothing when the submit never came back at all', () => {
    const r = summarize([call('c1', 'companai_submit'), end()])
    expect(r.submitSchemaValid).toBeUndefined()
  })

  it('says nothing about the reporting contract when the persona never reported', () => {
    const r = summarize([call('c1', 'read'), result('c1'), end()])
    expect(r.submitSchemaValid).toBeUndefined()
  })

  it('says the contract was kept when the submit validated', () => {
    const r = summarize([call('c1', 'companai_submit'), result('c1'), end()])
    expect(r.submitSchemaValid).toBe(true)
  })

  it('says the contract was broken when the submit was rejected by its schema', () => {
    const r = summarize([call('c1', 'companai_submit'), result('c1', { error: true }), end()])
    expect(r.submitSchemaValid).toBe(false)
    // A rejected submit is a tool failure too; the two facts answer different questions about the same call.
    expect(r.toolErrors).toBe(1)
  })

  it('keeps the last word when a rejected submit was retried and accepted', () => {
    const r = summarize([
      call('c1', 'companai_submit'), result('c1', { error: true }),
      call('c2', 'companai_submit'), result('c2'),
      end(),
    ])
    expect(r.submitSchemaValid).toBe(true)
    expect(r.toolErrors).toBe(1)
  })
})
