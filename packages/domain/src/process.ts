/**
 * Process DSL — Process > Stage > Step, with rich management metadata per stage.
 * Strict zod validation: a malformed process never loads (fail loud).
 */
import { z } from 'zod'
import YAML from 'yaml'
import { KEBAB_RE } from './ids.ts'

export const GateType = z.enum(['none', 'peer_review', 'budget_check', 'management', 'chairman'])
export type GateType = z.infer<typeof GateType>

export const Escalation = z.enum(['escalate', 'auto_approve', 'auto_reject'])
export type Escalation = z.infer<typeof Escalation>

export const RequirementKind = z.enum(['artefact', 'knowledge', 'web_search', 'checklist', 'manual', 'workspace', 'git', 'file', 'templates'])
export type RequirementKind = z.infer<typeof RequirementKind>

export const ROLE_NAMES = ['scientific', 'engineering', 'business', 'budget', 'management', 'chairman', 'psychiatrist', 'research', 'general', 'secretary', 'librarian', 'software_engineer'] as const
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
  abort_on_match: z.boolean().default(false),
  process_id: kebab.optional(),
  stage_id: kebab.optional(),
  artefact_kind: z.string().optional(),
  query: z.string().optional(),
  min_hits: z.number().int().min(0).default(1),
  /** Cross-process edge: artefacts from another process satisfy this requirement. */
  cross_project: kebab.optional(),
  allow_human_override: z.boolean().default(true),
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
  /** `jury` (default): the reviewers vote as a jury and settle the gate themselves when unanimous; disagreement goes to the human. `human`: always waits for the human. */
  decided_by: z.enum(['human', 'jury']).default('jury'),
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
  retry: z.number().int().min(0).default(0),
  /**
   * Long steps: a tool set may report unfinished work after the agent returns (e.g. catalogue entries still without a
   * summary); the step is then run again with that message, at most this many times. Every continuation is its own step run.
   */
  max_continuations: z.number().int().min(0).default(3),
  allowed_tools: z.array(z.string()).default([]),
  /** Artefact kinds this step must publish; empty = at least one artefact of any kind. */
  expected_artefact_kinds: z.array(z.string()).default([]),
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
  /**
   * How long an answer this stage's turns may be, in tokens. The ceiling that bites on a long write-up: a turn that
   * reaches it is cut off mid-sentence and publishes nothing. Unset = the company default for the Endpoint that answers
   * (a `Free Endpoint` gets the wide one). A run may raise or lower it for itself without touching the definition.
   */
  max_tokens: z.number().int().min(256).optional(),
  /** Guideline ids injected into every step prompt of this stage (in addition to those that apply by role/process). */
  guidelines: z.array(z.string()).default([]),
  /** Named tool sets the engine hands to this stage's steps, in addition to the process-level ones (e.g. `memory_review`). */
  tool_sets: z.array(kebab).default([]),
  entry_criteria: z.string().optional(),
  exit_criteria: z.string().optional(),
}).superRefine((stage, ctx) => {
  const ids = stage.steps.map(s => s.id)
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: `duplicate step ids in stage ${stage.id}: ${ids.join(', ')}` })
  const reqIds = stage.gate.requires.map(r => r.id)
  if (new Set(reqIds).size !== reqIds.length) ctx.addIssue({ code: 'custom', message: `duplicate requirement ids in stage ${stage.id}` })
})
export type Stage = z.infer<typeof Stage>

const SEMVER_RE = /^\d+\.\d+\.\d+$/

export const CompanyRole = z.enum(['project_start', 'leit_start', 'topology_change', 'reflection', 'memory_review', 'process_change', 'guideline_change', 'guideline_retire', 'human_question', 'template_change', 'project_template_change'])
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
  /** Guideline ids every step of this process must follow (injected into prompts, shown in the process view). */
  guidelines: z.array(z.string()).default([]),
  /** Named tool sets every step of this process gets (registered in code, listed by `processes.tool_sets`; e.g. `topology`, `guidelines`). */
  tool_sets: z.array(kebab).default([]),
  stages: z.array(Stage).min(1, 'Process must have at least one stage'),
}).superRefine((proc, ctx) => {
  const ids = proc.stages.map(s => s.id)
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: `duplicate stage ids: ${ids.join(', ')}` })
})
export type Process = z.infer<typeof Process>

export class ProcessValidationError extends Error {
  constructor(message: string, readonly issues: z.core.$ZodIssue[]) {
    super(message)
    this.name = 'ProcessValidationError'
  }
}

export function parseProcess(data: unknown): Process {
  const result = Process.safeParse(data)
  if (!result.success) {
    const lines = result.error.issues.map(i => `  - ${i.path.join('.') || '<root>'}: ${i.message}`)
    throw new ProcessValidationError(`Invalid process definition:\n${lines.join('\n')}`, result.error.issues)
  }
  return result.data
}

export function parseProcessYaml(text: string): Process {
  return parseProcess(YAML.parse(text))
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
      const abort = r.abort_on_match ? ', aborts the run if matched' : ''
      lines.push(`- \`${r.id}\` [${r.kind}] — ${r.description} (${flag}${abort})`)
    }
  }
  return lines.join('\n')
}

export function renderProcessOverview(proc: Process): string {
  const lines = [`# Process: ${proc.display_name} (\`${proc.id}\`) v${proc.version}`, '']
  if (proc.mission) lines.push(`**Mission:** ${proc.mission}`, '')
  if (proc.description) lines.push(proc.description.trim(), '')
  if (proc.global_context) lines.push(`> **Global strategy (propagated to every stage):** ${proc.global_context.trim()}`, '')
  lines.push('## Stages', '')
  proc.stages.forEach((s, i) => lines.push(`${i + 1}. **${s.display_name}** \`${s.id}\` — owner \`${s.owner}\` — gate \`${s.gate.type}\` — ${s.metadata.description}`))
  return lines.join('\n')
}
