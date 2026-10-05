/**
 * The run context — a run's own scratch space, named.
 *
 * `ProcessRun.run_context` is a JSON column, and for a long time it was written and read as
 * `Record<string, unknown>`: every gate effect, tool set and company process stashed its private protocol there
 * and cast it back out at the far end. Nothing could tell which keys existed, a shape change was invisible until
 * something crashed (which is why `questions()` still reads two shapes), and the console read engine internals
 * straight off the row.
 *
 * So the keys live here. `read()` is the only way in and `patch()` the only way out; `view()` says what may
 * cross the HTTP seam. The index signature stays: a process may carry inputs of its own, and losing that would
 * cost more than the names gain. Anything a second module reads, though, belongs in the interface below.
 */
import type { OpenQuestion, ProcessRun, RunContext } from '@companai/domain'
import type { CompanaiStore } from '@companai/store'

export type { OpenQuestion, PendingEffect, RunContext, Steer } from '@companai/domain'

/** Typed view of a run's context. Cheap: it is the same object, read through a named shape. */
export function read(run: ProcessRun): RunContext {
  return (run.run_context ?? {}) as RunContext
}

/**
 * The one write path. `patch` receives the current context and returns the keys to change; returning
 * `{ key: undefined }` clears a key, so a caller never has to rebuild the whole record to drop one.
 */
export function patch(store: CompanaiStore, runId: string, patch: RunContext | ((current: RunContext) => RunContext)): ProcessRun {
  return store.runs.update(runId, r => {
    const current = read(r)
    const delta = typeof patch === 'function' ? patch(current) : patch
    const next: RunContext = { ...current, ...delta }
    for (const [k, v] of Object.entries(delta)) if (v === undefined) delete next[k]
    return { ...r, run_context: next as Record<string, unknown> }
  })
}

/** Older runs stored questions as `[stage/step] text` strings; read both shapes. */
export function questions(run: ProcessRun | RunContext): OpenQuestion[] {
  const raw = 'run_context' in run ? read(run as ProcessRun).open_questions : (run as RunContext).open_questions
  if (!Array.isArray(raw)) return []
  return raw.map((q, i) => {
    if (typeof q === 'string') {
      const m = /^\[([^/\]]+)\/([^\]]+)\]\s*(.*)$/s.exec(q)
      return { id: `legacy_${i}`, text: m?.[3] ?? q, stage_id: m?.[1] ?? '?', step_id: m?.[2] ?? '?', actor: 'unknown', asked_at: 0 }
    }
    return q as OpenQuestion
  })
}

/**
 * Put the questions a triage marked for the human in front of the human. A mark wins over an answer a triage seat
 * gave in company: the seats routinely answer "the half the company owns" and mark the rest, and letting the answer
 * settle the question dropped 58 of 84 marks on the box between 2026-09-12 and 2026-10-05, a funding request among
 * them. That answer moves to `company_answer`. A question the human already answered, dismissed, or saw escalated
 * is left as it is.
 */
export function escalateMarked(qs: readonly OpenQuestion[], marked: Record<string, string>, now: number): { questions: OpenQuestion[]; escalated: string[] } {
  const escalated: string[] = []
  const next = qs.map(q => {
    const why = marked[q.id]
    if (!why || q.escalated_at || q.dismissed_at || (q.answer && byHuman(q.answered_by))) return q
    escalated.push(q.id)
    const { answer, answered_by, answered_at, ...rest } = q
    return {
      ...rest,
      ...(answer ? { company_answer: answer, ...(answered_by ? { company_answered_by: answered_by } : {}), ...(answered_at ? { company_answered_at: answered_at } : {}) } : {}),
      escalated_at: now, escalation_reason: why,
    }
  })
  return { questions: next, escalated }
}

function byHuman(actor: string | undefined): boolean { return actor === 'human' || Boolean(actor?.startsWith('human:')) }

/** Keys the engine keeps to itself: internal bookkeeping the console has no business reading. */
const INTERNAL: readonly string[] = ['pending_effect', 'restart_recoveries']

/**
 * What may cross the HTTP seam. Questions are normalised on the way out (so no reader re-implements the two
 * shapes) and the engine's bookkeeping stays behind.
 */
export function view(run: ProcessRun): RunContext & { open_questions: OpenQuestion[] } {
  const ctx = read(run)
  const out: RunContext = {}
  for (const [k, v] of Object.entries(ctx)) if (!INTERNAL.includes(k)) out[k] = v
  return { ...out, open_questions: questions(run) }
}
