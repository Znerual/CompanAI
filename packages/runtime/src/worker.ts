/**
 * Workers — a persona's own short-lived helper.
 *
 * A worker is one concept with three callers: a step owner delegates a sub-task (`Collaboration.spawnWorker`),
 * a meeting participant sends one off mid-discussion (`MeetingEngine.spawnWorker`), and a gate discussion asks
 * for deep thinking or a visual (`DecisionChain.ask`). They differ only in where the result is reported, so the
 * turn itself — budget, prompt tail, structured contract, published-artefact collection, partial-summary
 * rescue — lives here once and the callers keep their own reporting.
 *
 * The artefact tools a worker holds also live here: a worker publishes into whatever it was spawned from
 * (a run's stage, or a meeting) and reads anything by id.
 */
import { defineTool, type ObjectJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ArtefactKind, Priority } from '@companai/domain'
import type { TurnHooks } from './agents.ts'
import type { Attribution, Companai } from './core.ts'
import type { Specialists } from './specialists.ts'

/** A resolved actor: the persona id plus the role it acts as. */
export type ResolvedActor = ReturnType<Specialists['resolveActor']>

/** What every worker submits. `artefact_ids` is a courtesy: ids published through the tool are collected anyway. */
export const WORKER_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary'],
  properties: {
    summary: { type: 'string', description: 'What you found, in ≤ 200 words, with the concrete numbers/facts your owner needs.' },
    artefact_ids: { type: 'array', items: { type: 'string' } },
  },
} as unknown as ObjectJsonSchema

/** The one sentence that tells a worker what its budget buys. Kept in one place so the prose cannot drift from the config. */
export function budgetLine(budgetMs: number): string {
  const clock = budgetMs > 0 ? `You have about ${Math.round(budgetMs / 60_000)} minutes.` : 'Take the time the work needs; a colleague is waiting for the result, so do not wander.'
  return `${clock} Publish what you have as you go with companai_publish_artefact — a worker that stops early contributes only what it has already published — then call companai_submit with a short summary (and artefact ids if you published any).`
}

export interface WorkerResult extends Record<string, unknown> {
  summary: string
  artefact_ids: string[]
  session_id: string
  error: string | null
  /** Endpoint queue: a worker takes no persona lock, so this is the only wait it can have. */
  queued_ms: number | null
}

export interface WorkerBrief {
  /** Agent label, e.g. `worker/<meeting>/<actor>`. */
  label: string
  actor: ResolvedActor
  persona: string
  /** The task text; the budget sentence is appended here, not by the caller. */
  task: string
  tools: ToolDefinition[]
  /** Ids the worker published through its tools; `runWorker` merges them into the result. */
  published: string[]
  attribution: Attribution
  jobId: string
  traceRef?: { kind: string; id: string }
  budgetMs?: number
  allowTools?: string[]
  /** How much of a cut-off worker's own words to keep when it never submitted. */
  partialSummary?: (text: string) => string
  /** Inherited from whatever spawned this worker: a background turn must not win back the slot it yielded. */
  priority?: Priority
}

/**
 * Run one worker turn to completion. Never throws for a worker that merely failed: the error is reported in the
 * result so each caller can decide whether a failed worker fails its own work.
 */
export async function runWorker(core: Companai, brief: WorkerBrief): Promise<WorkerResult> {
  const budgetMs = brief.budgetMs ?? core.config.agents.workerTimeoutMs
  const result = await core.runAgent(
    {
      label: brief.label,
      persona: brief.persona,
      route: core.specialists.routeFor(brief.actor, core.route()),
      ...(core.specialists.tierNameFor(brief.actor) ? { tier: core.specialists.tierNameFor(brief.actor)! } : {}),
      allowTools: brief.allowTools ?? brief.actor.role.tools,
      scopedTools: brief.tools,
      outputSchema: WORKER_SCHEMA,
      ...(brief.priority ? { priority: brief.priority } : {}),
    },
    [brief.task, '', budgetLine(budgetMs)].join('\n'),
    brief.attribution,
    { timeoutMs: budgetMs, ...core.traceHooks(brief.jobId, brief.traceRef, brief.actor.actor) } as TurnHooks,
  )
  core.noteJobSession(brief.jobId, brief.actor.actor, result.sessionId)
  const structured = result.structured as { summary?: string; artefact_ids?: string[] } | undefined
  const claimed = (structured?.artefact_ids ?? []).filter(id => core.store.artefacts.has(id))
  const ids = [...new Set([...brief.published, ...claimed])]
  // No structured summary means the worker was cut off before it could submit: keep its own words rather than
  // reporting nothing, but let the caller decide how much and how to mark it.
  const summary = structured?.summary ?? (brief.partialSummary ?? ((t: string) => t.slice(0, 1500)))(result.text ?? '')
  return { summary, artefact_ids: ids, session_id: result.sessionId, error: result.error ?? null, queued_ms: result.queuedMs ?? null }
}

/** Where a worker's published artefact belongs. */
export type ArtefactTarget =
  | { kind: 'run'; process_id: string; process_version?: string; stage_id: string; step_id?: string; run_id: string; project_id?: string }
  | { kind: 'meeting'; process_id: string; stage_id: string; meeting_id: string; project_id?: string }

const ARTEFACT_KINDS = ['markdown', 'table', 'mermaid', 'json', 'text', 'html']

/**
 * `companai_publish_artefact` for a worker: one definition, one set of kinds, whether the worker was spawned
 * from a step or from a meeting.
 */
export function publishArtefactTool(core: Companai, actor: string, target: ArtefactTarget, published: string[]): ToolDefinition {
  return defineTool({
    name: 'companai_publish_artefact',
    description: 'Publish a human-readable artefact (markdown report, table, mermaid diagram, json). Returns the artefact id; your owner will link it.',
    parameters: {
      kind: { type: 'string', enum: ARTEFACT_KINDS, required: true },
      title: { type: 'string', required: true },
      content: { type: 'string', required: true },
      lineage: { type: 'array', items: { type: 'string' }, description: 'Artefact ids this one builds on.' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: { artefact_id: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: `Published artefact ${v.artefact_id}.` }] },
    async execute(args, exec) {
      const where = target.kind === 'run'
        ? { process_id: target.process_id, ...(target.process_version ? { process_version: target.process_version } : {}), stage_id: target.stage_id, ...(target.step_id ? { step_id: target.step_id } : {}), run_id: target.run_id }
        : { process_id: target.process_id, stage_id: target.stage_id, meeting_id: target.meeting_id }
      const art = core.publishArtefact({
        ...where,
        kind: args.kind as ArtefactKind,
        title: args.title,
        content: args.content,
        created_by: actor,
        participants: [],
        lineage: args.lineage ?? [],
        ...(target.project_id ? { project_id: target.project_id } : {}),
        ...(exec.agent ? { agent_session_id: String(exec.agent.id) } : {}),
      })
      published.push(art.id)
      return { artefact_id: art.id }
    },
  })
}

/** `companai_read_artefact` — one definition for every caller that hands it out. */
export function readArtefactTool(core: Companai): ToolDefinition {
  return defineTool({
    name: 'companai_read_artefact',
    description: 'Read an artefact by id in full.',
    parameters: { artefact_id: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args) {
      const a = core.store.artefacts.get(args.artefact_id)
      return a ? `# ${a.title} [${a.kind}]\n\n${a.content}` : `artefact ${args.artefact_id} not found`
    },
  })
}
