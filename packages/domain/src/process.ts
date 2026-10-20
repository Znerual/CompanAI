/**
 * Process DSL — Process > Stage > Step, with rich management metadata per stage.
 * Strict zod validation: a malformed process never loads (fail loud).
 */
import { z } from 'zod'
import YAML from 'yaml'
import { KEBAB_RE } from './ids.ts'
import { StageHold, TimetableEntry, describeHold, describeTimetableEntry } from './timetable.ts'

export const GateType = z.enum(['none', 'peer_review', 'budget_check', 'management', 'chairman'])
export type GateType = z.infer<typeof GateType>

export const Escalation = z.enum(['escalate', 'auto_approve', 'auto_reject'])
export type Escalation = z.infer<typeof Escalation>

/**
 * What a gate may require before it is proposed. Every kind here is a fact the company verifies for itself; a person's
 * word is not one of them (ADR 0007) — what a person *knows* enters as an artefact they supply, what a person *thinks*
 * is decided at the gate.
 */
export const RequirementKind = z.enum(['artefact', 'knowledge', 'workspace', 'git', 'file', 'templates'])
export type RequirementKind = z.infer<typeof RequirementKind>

export const ROLE_NAMES = ['scientific', 'engineering', 'business', 'budget', 'management', 'chairman', 'psychiatrist', 'research', 'general', 'secretary', 'librarian', 'software_engineer', 'dreamer'] as const
export const RoleName = z.enum(ROLE_NAMES)
export type RoleName = z.infer<typeof RoleName>

const kebab = z.string().regex(KEBAB_RE, 'must be a slug (a-z, 0-9, -, _)')
/** A reviewer/jury reference: bare role (`scientific`), persona instance (`scientific:proj:dr-aris`) or human (`human:alice`). */
export const ActorRef = z.string().min(1)
export type ActorRef = z.infer<typeof ActorRef>

export const GateRequirement = z.object({
  id: kebab,
  kind: RequirementKind,
  description: z.string().min(1),
  blocking: z.boolean().default(true),
  process_id: kebab.optional(),
  stage_id: kebab.optional(),
  /** Format the artefact must be written in (`markdown`, `image`). Says nothing about what the artefact is. */
  artefact_kind: z.string().optional(),
  /** What the artefact must be (`legal-clearance`). Some step must declare it in `expected_artefact_types`, or the requirement must be `human_supplied`. */
  artefact_type: z.string().optional(),
  /** The artefact comes from a person, because the fact originates outside the company (a legal clearance). No step produces it. */
  human_supplied: z.boolean().default(false),
  query: z.string().optional(),
  min_hits: z.number().int().min(0).default(1),
  /** Cross-process edge: artefacts from another process satisfy this requirement. */
  cross_project: kebab.optional(),
  /** Scope of artefact lookup: `project` (default — same project cohort), `run` (this run only), `global`. */
  scope: z.enum(['project', 'run', 'global']).default('project'),
  /** `file` requirement: project-relative paths that must exist. `workspace`: the guideline id that defines the layout (default project-folder-structure). */
  paths: z.array(z.string()).default([]),
  guideline_id: z.string().optional(),
})
export type GateRequirement = z.infer<typeof GateRequirement>

export const StageGate = z.object({
  type: GateType.default('none'),
  reviewers: z.array(ActorRef).default([]),
  sla_seconds: z.number().int().min(1).default(3600),
  escalation: Escalation.default('escalate'),
  jury: z.array(ActorRef).default([]),
  require_artefact: z.boolean().default(true),
  confidence_threshold: z.number().min(0).max(1).default(0.85),
  requires: z.array(GateRequirement).default([]),
  /**
   * `jury` (default): the reviewers vote as a jury and settle the gate themselves when unanimous; a gate they leave open
   * is decided by the `final_authority` once the grace has passed. `human`: the decision cannot be undone, so the company
   * may never take it — when the grace passes with nobody there the gate is decided on the safe side (blocked) rather
   * than approved or left hanging. `jury_only`: the jury decides and nobody else may, so a gate it leaves open is
   * blocked when the grace passes rather than handed to the `final_authority` — what a `Protected folder` needs, because
   * protection the chairman can lift after thirty minutes of quiet is protection during office hours. Independent of
   * `risk`, which says how senior the decider must be, not whether the company may decide at all.
   */
  decided_by: z.enum(['human', 'jury', 'jury_only']).default('jury'),
})
export type StageGate = z.infer<typeof StageGate>

export const StageMetadata = z.object({
  description: z.string().min(1, 'metadata.description is required (management must understand the stage)'),
  purpose: z.string().optional(),
  comments: z.string().optional(),
  key_questions: z.array(z.string()).default([]),
  expected_artefacts: z.array(z.string()).default([]),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  links: z.array(z.string()).default([]),
  checklist: z.array(z.string()).default([]),
  budget_hint: z.string().optional(),
  owner_notes: z.string().optional(),
  abstract_for_next_level: z.string().optional(),
})
export type StageMetadata = z.infer<typeof StageMetadata>

export const Step = z.object({
  id: kebab,
  name: z.string().min(1),
  description: z.string().optional(),
  /** Tool/skill hint, e.g. `tool:paper_search`. Informational for the executing agent. */
  uses: z.string().optional(),
  agent_role: RoleName.optional(),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  /**
   * A step's wall clock, or 0 for none — which is the default, because a step has as long as the work takes.
   * Every clock we tried was wrong: ten minutes cancelled steps after 30 or 60 tool calls, twenty minutes
   * cancelled the same steps once two runs shared one Endpoint and each turn queued behind the other's. A step
   * that is cut off publishes nothing, so the clock destroyed the work it was meant to bound. What bounds a step
   * now is the context watchdog (tools close, the persona is asked for its result) and the Endpoint's own stream
   * idle timeout. A process that genuinely needs a deadline still sets one.
   */
  timeout_seconds: z.number().int().min(0).default(0),
  /**
   * Long steps: a tool set may report unfinished work after the agent returns (e.g. catalogue entries still without a
   * summary); the step is then run again with that message, at most this many times. Every continuation is its own step run.
   */
  max_continuations: z.number().int().min(0).default(3),
  allowed_tools: z.array(z.string()).default([]),
  /**
   * Named tool sets this step asks for, on top of the stage's and the process's. A step declares the ones its own
   * work needs — `workspace` for a step that lays a project folder out — rather than the whole stage carrying them
   * for the one step that uses them (ADR 0035).
   */
  tool_sets: z.array(kebab).default([]),
  /** Artefact formats this step must publish; empty = at least one artefact of any format. */
  expected_artefact_kinds: z.array(z.string()).default([]),
  /** What this step publishes (`feasibility-memo`), so a gate can require it by name. Independent of the format. */
  expected_artefact_types: z.array(z.string()).default([]),
  /** Steps sharing a `parallel_group` run concurrently; others run in order. */
  parallel_group: z.string().optional(),
  /** `participants`: one instance of this step per actor in `run_context.participants`, run in parallel. */
  for_each: z.enum(['participants']).optional(),
})
export type Step = z.infer<typeof Step>

export const Stage = z.object({
  id: kebab,
  display_name: z.string().min(1),
  owner: RoleName,
  metadata: StageMetadata,
  gate: StageGate.default(() => StageGate.parse({})),
  steps: z.array(Step).default([]),
  /** Named side effect the engine runs when this stage's gate is approved (e.g. `apply_topology`, `promote_memories`). */
  on_approve: z.string().optional(),
  /** Guideline ids injected into every step prompt of this stage (in addition to those that apply by role/process). */
  guidelines: z.array(z.string()).default([]),
  /** Named tool sets the engine hands to this stage's steps, in addition to the process-level ones (e.g. `memory_review`). */
  tool_sets: z.array(kebab).default([]),
  entry_criteria: z.string().optional(),
  exit_criteria: z.string().optional(),
  /**
   * This stage is where the line of work ends. The engine cannot tell a process that finished from one that ran out
   * of stages: both arrive at the last stage with nothing after it. A stage that says so here completes its run
   * quietly; a last stage that does not is reported as a continuation gap, because a run that stops without saying
   * what comes next is how work disappears.
   */
  ends_line: z.boolean().default(false),
  /**
   * The earliest moment this stage may start: some time after the previous stage's gate approved, not before a date,
   * or at the next matching calendar time. It holds the stage's first Attempt only — a rework is not held again,
   * because what a Hold waits for is the world, not the author.
   */
  hold: StageHold.optional(),
}).superRefine((stage, ctx) => {
  const ids = stage.steps.map(s => s.id)
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: `duplicate step ids in stage ${stage.id}: ${ids.join(', ')}` })
  const reqIds = stage.gate.requires.map(r => r.id)
  if (new Set(reqIds).size !== reqIds.length) ctx.addIssue({ code: 'custom', message: `duplicate requirement ids in stage ${stage.id}` })
})
export type Stage = z.infer<typeof Stage>

const SEMVER_RE = /^\d+\.\d+\.\d+$/

export const CompanyRole = z.enum(['project_start', 'leit_start', 'topology_change', 'reflection', 'memory_review', 'process_change', 'guideline_change', 'guideline_retire', 'human_question', 'template_change', 'project_template_change', 'write_claim', 'directory_protection', 'dream_cycle'])
export type CompanyRole = z.infer<typeof CompanyRole>
/** Definitions from before `company_role` existed are recognised by their historical id. */
export function legacyCompanyProcessId(role: CompanyRole): string { return role.replace(/_/g, '-') }
export function hasCompanyRole(proc: { id: string; company_role?: CompanyRole | undefined }, role: CompanyRole): boolean { return proc.company_role ? proc.company_role === role : proc.id === legacyCompanyProcessId(role) }

export const Process = z.object({
  id: kebab,
  version: z.string().regex(SEMVER_RE, 'version must be semver x.y.z').default('1.0.0'),
  display_name: z.string().min(1),
  mission: z.string().optional(),
  owners: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  description: z.string().optional(),
  global_context: z.string().optional(),
  project_id: kebab.optional(),
  depends_on: z.array(kebab).default([]),
  /** Folder path in the process library, e.g. `dissemination/publications`. Defaults to the YAML file's folder. */
  category: z.string().optional(),
  /** `company`: a process the company runs on itself (project start, reflection, memory review, topology/process change). */
  kind: z.enum(['project', 'company']).default('project'),
  /** Stages execute and gates are proposed without a human click (company processes). */
  auto_execute: z.boolean().default(false),
  /** false: only the company starts this process (an event, a gate, a tool); it is not offered under "Start a process". */
  human_start: z.boolean().default(true),
  /**
   * Which company event this process answers: the engine looks processes up by role, never by id, so a renamed or
   * re-versioned definition keeps its job (`project_start` runs when a project gets its first run, `reflection` after a
   * gate, `human_question` when a run asks the human, ...). One current process per role.
   */
  company_role: CompanyRole.optional(),
  /** Human sentence: when does the company start this process (shown in the library). */
  trigger: z.string().optional(),
  /** false: gates of this process do not start a reflection (housekeeping). */
  reflect: z.boolean().default(true),
  /**
   * false: closing a stage of this process never starts a `dream-cycle`, whatever it recorded.
   *
   * The default is true and costs nothing on its own, because what actually decides is whether the stage left a
   * settled `Search node` behind. A process that searches without wanting its budget second-guessed — and the
   * dream cycle itself, which would otherwise dream about its own shadow round — says so here.
   */
  dream: z.boolean().default(true),
  /** Guideline ids every step of this process must follow (injected into prompts, shown in the process view). */
  guidelines: z.array(z.string()).default([]),
  /** Named tool sets every step of this process gets (registered in code, listed by `processes.tool_sets`; e.g. `topology`, `guidelines`). */
  tool_sets: z.array(kebab).default([]),
  /**
   * When this process starts itself. Every entry that comes due starts a new run — an `Occurrence` — and a process
   * never loops inside one run to repeat itself (ADR 0042). Where it fires is runtime state: a company process is armed
   * for the company when it loads, a project process only for the projects it was armed for.
   */
  timetable: z.array(TimetableEntry).default([]),
  stages: z.array(Stage).min(1, 'Process must have at least one stage'),
}).superRefine((proc, ctx) => {
  const ids = proc.stages.map(s => s.id)
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: `duplicate stage ids: ${ids.join(', ')}` })
  const entryIds = proc.timetable.map(e => e.id)
  if (new Set(entryIds).size !== entryIds.length) ctx.addIssue({ code: 'custom', message: `duplicate timetable entry ids: ${entryIds.join(', ')}` })
  for (const e of proc.timetable) if (e.for_each && proc.kind !== 'company') ctx.addIssue({ code: 'custom', message: `timetable entry ${e.id}: for_each: project fans a company process out over projects; process ${proc.id} is a project process and is armed per project instead` })
  // Scheduled work that waits for somebody to press start is not scheduled.
  if (proc.timetable.length && !proc.auto_execute) ctx.addIssue({ code: 'custom', message: `process ${proc.id} has a timetable, so it must set auto_execute: true — an occurrence nobody executes is not scheduled` })
  // A requirement that names an artefact type nothing produces can never be satisfied. Catching it here costs a failed
  // load; catching it at runtime costs a stage that reworks against a condition no rework can meet.
  const produced = new Set(proc.stages.flatMap(st => st.steps.flatMap(step => step.expected_artefact_types)))
  for (const stage of proc.stages) {
    for (const req of stage.gate.requires) {
      // A person hands over a document, which only an artefact requirement can be satisfied by. Anywhere else the flag
      // would put a task in the inbox that nothing they do could ever complete.
      if (req.human_supplied && req.kind !== 'artefact') ctx.addIssue({ code: 'custom', message: `requirement ${stage.id}.${req.id} is human_supplied but of kind ${req.kind} — only an artefact requirement can be satisfied by a document a person hands over` })
      // A requirement pointing at another process is satisfied by that process's steps, which this definition cannot see.
      if (!req.artefact_type || req.human_supplied || req.process_id || req.cross_project || produced.has(req.artefact_type)) continue
      ctx.addIssue({ code: 'custom', message: `requirement ${stage.id}.${req.id} needs artefact type "${req.artefact_type}", which no step publishes — declare it in a step's expected_artefact_types, or mark the requirement human_supplied` })
    }
  }
})
export type Process = z.infer<typeof Process>

export class ProcessValidationError extends Error {
  constructor(message: string, readonly issues: z.core.$ZodIssue[]) {
    super(message)
    this.name = 'ProcessValidationError'
  }
}

/**
 * Definitions written before ADR 0007 wait for a person at the gate: `manual` and `checklist` requirements are a
 * person's word, which is no longer a requirement at all, and `web_search` was always company evidence. They are
 * migrated on read rather than by a store migration — a stored row that fails to parse takes its whole process out of
 * the library, with no way back from inside the app.
 */
export function migrateLegacyDefinition(data: unknown, warn: (message: string) => void = () => {}): unknown {
  const proc = data as { id?: unknown; stages?: unknown }
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stages)) return data
  const procId = typeof proc.id === 'string' ? proc.id : 'process'
  for (const stage of proc.stages as { id?: unknown; gate?: { requires?: unknown } }[]) {
    const requires = stage?.gate?.requires
    if (!Array.isArray(requires)) continue
    const stageId = typeof stage.id === 'string' ? stage.id : 'stage'
    const kept: unknown[] = []
    for (const raw of requires) {
      const req = raw as { id?: unknown; kind?: unknown }
      const reqId = typeof req?.id === 'string' ? req.id : '?'
      if (req?.kind === 'manual' || req?.kind === 'checklist') {
        warn(`${procId}/${stageId}: dropped requirement ${reqId} (${String(req.kind)}) — a person's word is not a requirement; it is decided at the gate or supplied as an artefact (ADR 0007)`)
        continue
      }
      if (req?.kind === 'web_search') {
        warn(`${procId}/${stageId}: requirement ${reqId} changed from web_search to artefact — the search results are the evidence, not the click`)
        kept.push({ ...(raw as object), kind: 'artefact' })
        continue
      }
      kept.push(raw)
    }
    stage.gate!.requires = kept
  }
  backfillToolSets(proc, procId, warn)
  return data
}

/**
 * Definitions stored before a process declared its tool sets carried the mapping the engine used to hard-code. The
 * engine no longer has that fallback — what a step may reach is what it declared (ADR 0035) — so the mapping is
 * written into the definition as it is read, once, and a row saved afterwards carries it for good.
 */
const LEGACY_TOOL_SETS: Record<string, string[]> = {
  'project-start': ['topology', 'project_templates'],
  'topology-change': ['topology'],
  reflection: ['reflection'],
  'process-change': ['process_change'],
  'guideline-change': ['guidelines'],
  'guideline-retire': ['guidelines'],
  'human-question': ['triage'],
  'template-change': ['templates'],
  'project-template-change': ['templates'],
}

function backfillToolSets(proc: { id?: unknown; tool_sets?: unknown; stages?: unknown }, procId: string, warn: (message: string) => void): void {
  const declared = Array.isArray(proc.tool_sets) ? proc.tool_sets : []
  const stages = (proc.stages ?? []) as { id?: unknown; tool_sets?: unknown }[]
  const anywhere = declared.length || stages.some(st => Array.isArray(st?.tool_sets) && st.tool_sets.length)
  if (anywhere) return
  // `memory-review` only ever wanted its set on one stage, so it is backfilled there rather than on the process.
  if (procId === 'memory-review') {
    const curate = stages.find(st => st?.id === 'curate')
    if (!curate) return
    curate.tool_sets = ['memory_review']
    warn(`${procId}: backfilled stage curate tool_sets [memory_review] from the historical mapping (ADR 0035)`)
    return
  }
  const legacy = LEGACY_TOOL_SETS[procId]
  if (!legacy) return
  proc.tool_sets = [...legacy]
  warn(`${procId}: backfilled tool_sets [${legacy.join(', ')}] from the historical mapping (ADR 0035)`)
}

export function parseProcess(data: unknown, opts: { onWarning?: (message: string) => void } = {}): Process {
  const result = Process.safeParse(migrateLegacyDefinition(data, opts.onWarning))
  if (!result.success) {
    const lines = result.error.issues.map(i => `  - ${i.path.join('.') || '<root>'}: ${i.message}`)
    throw new ProcessValidationError(`Invalid process definition:\n${lines.join('\n')}`, result.error.issues)
  }
  return result.data
}

export function parseProcessYaml(text: string, opts: { onWarning?: (message: string) => void } = {}): Process {
  return parseProcess(YAML.parse(text), opts)
}

export function serializeProcessYaml(proc: Process): string {
  return YAML.stringify(proc, { lineWidth: 100 })
}

export function getStage(proc: Process, stageId: string): Stage {
  const stage = proc.stages.find(s => s.id === stageId)
  if (!stage) throw new Error(`Stage ${stageId} not found in process ${proc.id}`)
  return stage
}

export function stageIndex(proc: Process, stageId: string): number {
  const idx = proc.stages.findIndex(s => s.id === stageId)
  if (idx < 0) throw new Error(`Stage ${stageId} not found in process ${proc.id}`)
  return idx
}

export function nextStageId(proc: Process, stageId: string): string | undefined {
  const idx = stageIndex(proc, stageId)
  return proc.stages[idx + 1]?.id
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

// ---------------------------------------------------------------------------
// Rendering — what management reads at the gate. Verbatim, no hidden leaps.
// ---------------------------------------------------------------------------

export function renderManagementCard(stage: Stage): string {
  const md = stage.metadata
  const g = stage.gate
  const lines: string[] = [
    `# Stage: ${stage.display_name} (\`${stage.id}\`)`,
    `**Owner:** \`${stage.owner}\`  |  **Gate:** \`${g.type}\`  |  **SLA:** ${g.sla_seconds}s → \`${g.escalation}\``,
    `**Reviewers:** ${g.reviewers.length ? g.reviewers.join(', ') : '— (auto/jury)'}  |  **Jury:** ${g.jury.length ? g.jury.join(', ') : '—'}`,
    ...(g.decided_by === 'human' ? ['', '**This decision cannot be undone, so only a person may take it.** With nobody there when the grace passes, the gate is blocked rather than approved.'] : []),
    ...(stage.hold ? ['', `**Hold:** this stage does not start before ${describeHold(stage.hold)}.`] : []),
    ...(g.decided_by === 'jury_only' ? ['', '**This gate is the named jury\'s alone.** No policy, clock or final authority may open it; a jury that does not settle it within the grace leaves it blocked.'] : []),
    '',
    `**Description:** ${md.description}`,
  ]
  if (md.purpose) lines.push('', `**Purpose (why this stage exists):** ${md.purpose}`)
  if (md.comments) lines.push('', '> **Comments / Caveats for Management**', `> ${md.comments.trim().replace(/\n/g, '\n> ')}`)
  if (md.key_questions.length) {
    lines.push('', '**Key questions management must answer before approving:**')
    md.key_questions.forEach((q, i) => lines.push(`${i + 1}. ${q}`))
  }
  if (md.expected_artefacts.length) lines.push('', `**Expected artefacts (human-readable):** ${md.expected_artefacts.join(', ')}`)
  if (md.inputs.length || md.outputs.length) lines.push('', `**Inputs:** ${md.inputs.join(', ') || '—'}  |  **Outputs:** ${md.outputs.join(', ') || '—'}`)
  if (md.risks.length) { lines.push('', '**Risks / Failure modes:**'); md.risks.forEach(r => lines.push(`- ${r}`)) }
  if (stage.steps.length) {
    lines.push('', '**Steps (work inside the stage, tightly coupled locally):**')
    stage.steps.forEach(s => lines.push(`- \`${s.id}\` ${s.name}${s.description ? ` — ${s.description}` : ''}${s.agent_role ? ` (\`${s.agent_role}\`)` : ''}`))
  }
  if (md.checklist.length) { lines.push('', '**Pre-gate checklist (tick before proposing):**'); md.checklist.forEach(c => lines.push(`- [ ] ${c}`)) }
  if (stage.entry_criteria) lines.push('', `**Entry criteria:** ${stage.entry_criteria}`)
  if (stage.exit_criteria) lines.push('', `**Exit criteria:** ${stage.exit_criteria}`)
  if (md.links.length) { lines.push('', '**Links:**'); md.links.forEach(l => lines.push(`- ${l}`)) }
  if (md.budget_hint) lines.push('', `**Budget hint:** ${md.budget_hint}`)
  if (md.owner_notes) lines.push('', `**Owner notes to management:** ${md.owner_notes}`)
  if (g.requires.length) {
    lines.push('', '**Gate requirements (all must be satisfied before the gate can open):**')
    for (const r of g.requires) {
      const flag = r.blocking ? 'blocking' : 'advisory'
      const supply = r.human_supplied ? ', supplied by a person' : ''
      const type = r.artefact_type ? ` <${r.artefact_type}>` : ''
      lines.push(`- \`${r.id}\` [${r.kind}${type}] — ${r.description} (${flag}${supply})`)
    }
  }
  return lines.join('\n')
}

export function renderProcessOverview(proc: Process): string {
  const lines = [`# Process: ${proc.display_name} (\`${proc.id}\`) v${proc.version}`, '']
  if (proc.mission) lines.push(`**Mission:** ${proc.mission}`, '')
  if (proc.description) lines.push(proc.description.trim(), '')
  if (proc.global_context) lines.push(`> **Global strategy (propagated to every stage):** ${proc.global_context.trim()}`, '')
  if (proc.timetable.length) {
    lines.push('## Timetable', '')
    proc.timetable.forEach(e => lines.push(`- \`${e.id}\` ${describeTimetableEntry(e)}${e.brief ? ` — ${e.brief.trim()}` : ''}`))
    lines.push('')
  }
  lines.push('## Stages', '')
  proc.stages.forEach((s, i) => lines.push(`${i + 1}. **${s.display_name}** \`${s.id}\` — owner \`${s.owner}\` — gate \`${s.gate.type}\` — ${s.metadata.description}`))
  return lines.join('\n')
}
