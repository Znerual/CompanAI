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
import { deliverableKey, sameDeliverable, sha256, type ArtefactKind, type Priority, type ProcessRun, type Step } from '@companai/domain'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

export const ARTEFACT_KINDS = ['markdown', 'table', 'mermaid', 'json', 'text', 'html']

/** The typing fields of `companai_publish_artefact`, the same for a step and for a worker it spawns. */
export const TYPED_PUBLISH_PARAMETERS = {
  artefact_type: { type: 'string', description: 'What it is, e.g. "feasibility-memo" — the type your step was asked for.' },
  template_id: { type: 'string', description: 'The template it follows (see Templates), or "none" with a reason in the content.' },
  deviation: { type: 'string', description: 'Deviated from the template? What and why, one line.' },
  confirm_new_type: { type: 'boolean', description: 'Set true to publish under an artefact_type your step was not asked for. It will be judged as a new deliverable.' },
} as const

/** The template and deviation tags a publish carries. */
export function publishTags(core: Companai, args: { template_id?: string | undefined; deviation?: string | undefined }, projectId: string | undefined): string[] {
  const tpl = args.template_id && args.template_id !== 'none' ? core.templates.current(args.template_id, projectId) : undefined
  return [
    ...(tpl ? [`template:${tpl.template_id}@${tpl.version}${tpl.scope === 'project' ? `@${tpl.project_id}` : ''}`] : args.template_id === 'none' ? ['template:none'] : []),
    ...(args.deviation ? [`deviation:${String(args.deviation).slice(0, 200)}`] : []),
  ]
}

/**
 * Why a publish into a step must be refused, or undefined when it may go ahead. One rule for the step and for the
 * workers it spawns: a delegate that could publish a frozen deliverable or an undeclared type would be a way around
 * both checks.
 */
export function stepPublishRefusal(core: Companai, run: ProcessRun, stageId: string, step: Step, artefactType: string | undefined, title: string, confirmNewType: boolean): string | undefined {
  // A frozen deliverable is frozen. Refusing here rather than warning is the point: the jury will not be
  // shown it again, so a rework that rewrote it would put unreviewed work behind an approval.
  const frozen = (run.run_context.accepted_deliverables ?? {})[stageId] ?? {}
  const key = deliverableKey({ ...(artefactType ? { artefact_type: artefactType } : {}), title })
  // Matched by family, not by string: `implementation-note-rework` is the frozen `implementation-note` with a
  // suffix, and on the box that suffix was how a second copy of an accepted deliverable reached the jury.
  const frozenKey = Object.keys(frozen).find(k => sameDeliverable(k, key))
  if (frozenKey) return `\`${key}\` is \`${frozenKey}\`, which was accepted by the jury (${frozen[frozenKey]!.artefact_id}) and is frozen; the accepted version stands${frozenKey === key ? '' : ', and a renamed copy does not replace it'}. Publish only what the gate sent back; if it genuinely has to change, say so in your result and the gate decides.`
  // A type this step was not asked for, and that nothing in the stage has published yet, is a new deliverable
  // the jury will judge as such. It is asked about once, because the usual reason for one is a persona
  // reaching for a new name when the one it wanted was refused. A step that declares no types asked for
  // nothing in particular, so nothing it publishes is a surprise.
  if (artefactType && !confirmNewType && step.expected_artefact_types.length && !step.expected_artefact_types.some(t => sameDeliverable(t, artefactType))) {
    const seen = core.store.artefacts.list({ run_id: run.id, stage_id: stageId }).some(a => !a.meeting_id && a.artefact_type && sameDeliverable(a.artefact_type, artefactType))
    if (!seen) return `\`${artefactType}\` is not a type this step was asked for (${step.expected_artefact_types.map(t => `\`${t}\``).join(', ')}) and nothing in this stage has published one. The jury would judge it as a new deliverable. If that is what you mean, publish again with confirm_new_type: true; if you meant a deliverable that was refused as frozen, the accepted version stands and there is nothing to publish.`
  }
  return undefined
}

/**
 * `companai_publish_artefact` for a worker: one definition, one set of kinds, whether the worker was spawned
 * from a step or from a meeting.
 *
 * A step worker can type what it publishes, under the step's own rules. Without the type a delegate's deliverable
 * could never satisfy the step's expected types, and on the box 103 step runs failed `missing expected artefact
 * types` that way (Znerual/CompanAI#27). The worker gets no type by default, unlike its step: a worker
 * publishing its working tables must not have one of them claim to be the step's deliverable.
 */
export function publishArtefactTool(core: Companai, actor: string, target: ArtefactTarget, published: string[]): ToolDefinition {
  return defineTool({
    name: 'companai_publish_artefact',
    description: 'Publish a human-readable artefact (markdown report, table, mermaid diagram, json). Returns the artefact id; your owner will link it. Set artefact_type when it is the deliverable your owner\'s step was asked for.',
    parameters: {
      kind: { type: 'string', enum: ARTEFACT_KINDS, required: true },
      title: { type: 'string', required: true },
      content: { type: 'string', required: true },
      lineage: { type: 'array', items: { type: 'string' }, description: 'Artefact ids this one builds on.' },
      ...TYPED_PUBLISH_PARAMETERS,
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: { artefact_id: { type: 'string' }, artefact_type: { type: 'string' }, refused: { type: 'string' } } }, render: (_a, v) => [{ type: 'text', text: v.refused ? `Not published: ${v.refused}` : `Published artefact ${v.artefact_id}${v.artefact_type ? ` as ${v.artefact_type}` : ''}.` }] },
    async execute(args, exec) {
      const artefactType = typeof args.artefact_type === 'string' && args.artefact_type.trim() ? args.artefact_type.trim() : undefined
      if (target.kind === 'run' && target.step_id) {
        const run = core.store.runs.get(target.run_id)
        const step = run && target.process_version ? core.store.processes.get(target.process_id, target.process_version)?.stages.find(s => s.id === target.stage_id)?.steps.find(s => s.id === target.step_id) : undefined
        const refused = run && step ? stepPublishRefusal(core, run, target.stage_id, step, artefactType, args.title, args.confirm_new_type === true) : undefined
        if (refused) return { refused }
      }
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
        tags: publishTags(core, args, target.project_id),
        ...(artefactType ? { artefact_type: artefactType } : {}),
        ...(target.project_id ? { project_id: target.project_id } : {}),
        ...(exec.agent ? { agent_session_id: String(exec.agent.id) } : {}),
      })
      published.push(art.id)
      return { artefact_id: art.id, ...(art.artefact_type ? { artefact_type: art.artefact_type } : {}) }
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

/**
 * The canonical digest of an artefact or workspace file. One definition for the step and for the worker it spawns: a
 * worker on the box was briefed to call it and had to report the tool did not exist, because only steps carried it.
 */
export function digestTool(core: Companai, projectId: string | undefined): ToolDefinition {
  return defineTool({
    name: 'companai_digest',
    description: 'The canonical digest of an artefact, a workspace file, or an exact fragment of one. Cite what this returns — never a hash you worked out yourself. A reviewer checking your citation calls the same tool on the same thing and gets the same answer, which is the only way the two of you can agree about bytes.',
    parameters: {
      artefact_id: { type: 'string', description: 'Digest this artefact\'s content. Use this or `path`.' },
      path: { type: 'string', description: 'Digest this file, relative to the project workspace.' },
      fragment: { type: 'string', description: 'Digest only this exact substring of the content, and report how many times it occurs. Use it when you are citing a passage rather than a whole file.' },
    },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args) {
      let content: string
      let what: string
      if (args.artefact_id) {
        const a = core.store.artefacts.get(args.artefact_id)
        if (!a) return `artefact ${args.artefact_id} not found`
        content = a.content; what = `${args.artefact_id} (${a.title})`
      } else if (args.path) {
        const root = projectId ? core.workspace.rootFor(projectId) : undefined
        if (!root) return 'this run has no project workspace, so there is no path to read'
        const full = resolve(root, args.path)
        if (!full.startsWith(resolve(root))) return 'that path leaves the project workspace'
        if (!existsSync(full)) return `${args.path} does not exist`
        content = readFileSync(full, 'utf8'); what = args.path
      } else return 'name an artefact_id or a path'

      if (!args.fragment) return `${what}: sha256 ${sha256(content)} (${content.length} chars)`
      // The failure this exists for: a table cited a digest of a passage, a reviewer looked for the passage
      // and found it 0 times, and neither could tell whether the digest or the quotation was wrong. Now the
      // count comes back with the digest, so "it is not in there" is visible before anything is published.
      const occurrences = args.fragment ? content.split(args.fragment).length - 1 : 0
      if (occurrences === 0) return `${what}: that fragment occurs 0 times — do not cite it. Check the exact text (whitespace included) against the content first.`
      return `${what}: the fragment occurs ${occurrences}x, sha256 ${sha256(args.fragment)}; the whole content is sha256 ${sha256(content)}`
    },
  })
}
