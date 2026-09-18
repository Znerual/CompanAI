/**
 * Workspace — the project folder (`<projectsDir>/<project-id>--<slug>/`), its layout per the
 * `project-folder-structure` guideline, version control, the artefact mirror, and the write gate.
 *
 * Step agents get the harness file tools with the project root as cwd (their personal workspace is a folder in it). A
 * write outside the project folder is refused in the tool's own result and nothing is filed: a persona that needs the
 * path asks for it with a reason (`WriteRequest`, audited), a person approves or rejects it (tool or console), an
 * approved path is allowed from then on, and a rejected one is refused with what the person said until it is appealed.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition, type ToolGuard } from '@deepseek-ai/dsh-tools'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { newId, normalizeProtectedPath, type Artefact, type ProcessRun, type Project } from '@companai/domain'
import type { WriteRequest } from '@companai/store'
import type { Companai } from './core.ts'
import { ProcessError } from './engine.ts'

const DEFAULT_REQUIRED = ['README.md', '.gitignore', 'PM/', 'Work/', 'Data/', 'Code/', 'Results/', 'Personas/']
const EXT: Record<string, string> = { markdown: 'md', table: 'md', mermaid: 'mmd', json: 'json', text: 'txt', html: 'html', yaml: 'yaml', image: 'png' }

export interface WorkspaceCheck { root: string; exists: boolean; ok: boolean; missing: string[]; present: string[]; guideline: { id: string; version: string } | null; git: GitStatus }
export interface GitStatus { initialised: boolean; commits: number; head?: string; dirty: boolean; error?: string }

export class Workspace {
  constructor(readonly ctx: Context, private readonly core: Companai) {}
  private get store() { return this.core.store }
  /**
   * The call a persona was refused for, per project, persona and path, so an ask that follows carries what it was
   * actually trying to write. Best effort and in memory only: the persona's own reason is what a person decides on,
   * and a restart between the refusal and the ask costs context, never the ask itself. Bounded and evicted oldest
   * first, because its keys are paths a persona chose — a typo is a key, and the box runs for weeks.
   */
  private readonly lastRefusedCall = new Map<string, { tool: string; arguments: string; at: number }>()
  private refusedCallKey(projectId: string, actor: string, target: string): string { return `${projectId}\u0000${actor}\u0000${target}` }
  private rememberRefusedCall(projectId: string, actor: string, target: string, call: { tool: string; arguments: string }): void {
    this.lastRefusedCall.set(this.refusedCallKey(projectId, actor, target), { ...call, at: Date.now() })
    if (this.lastRefusedCall.size > REFUSED_CALLS_KEPT) {
      const oldest = [...this.lastRefusedCall.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) this.lastRefusedCall.delete(oldest[0])
    }
  }

  // -- paths -------------------------------------------------------------------------------------
  slug(s: string): string { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project' }
  /** Project root; stored on the project record the first time it is asked for. */
  rootFor(projectId: string): string {
    const p = this.core.specialists.ensureProject(projectId)
    if (p.root_dir) return p.root_dir
    const root = join(this.core.paths.projectsDir, `${projectId}--${this.slug(p.display_name || projectId)}`)
    this.store.projects.put({ ...p, root_dir: root })
    return root
  }
  personaDir(projectId: string, actor: string): string {
    const [role, , character] = actor.split(':')
    return join(this.rootFor(projectId), 'Personas', `${role}--${character ?? 'default'}`)
  }
  /**
   * cwd for a step agent: the project root. The harness sandbox takes the session cwd as its write boundary
   * (`workspace-write`), so a persona working from its personal folder could not write README.md, PM/ or Results/ at the
   * root — the write was denied, the model asked for an escalation nobody answers, and the step ran into its timeout.
   * The personal workspace (`Personas/<role>--<character>/`) is named in the prompt instead.
   */
  cwdFor(projectId: string, _actor: string): string {
    const root = this.rootFor(projectId)
    // The folder is created rather than fallen back from. With the fallback, the step that sets the project up had no
    // writable place at all: the harness sandbox bounds writes by the session cwd (`workspaceDir`), while the guard
    // below bounds them by the project root — two disjoint boundaries, so every write was either refused by the
    // sandbox or refused by this guard, and the stage could only work through the plugin tools.
    try { mkdirSync(root, { recursive: true }); return root } catch (error) {
      this.ctx.logger.warn('companai workspace: cannot create the project folder %s: %s', root, String(error))
      return this.core.paths.workspaceDir
    }
  }
  isInside(root: string, target: string): boolean {
    const rel = relative(resolve(root), resolve(target))
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  }

  // -- layout ------------------------------------------------------------------------------------
  /** Required paths from the guideline's table (`| \`path\` | ... |`), falling back to the built-in list. */
  requiredPaths(guidelineId = 'project-folder-structure'): { paths: string[]; guideline: { id: string; version: string } | null } {
    const g = this.core.guidelines.current(guidelineId)
    if (!g) return { paths: DEFAULT_REQUIRED, guideline: null }
    const rows = [...g.body_md.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(m => m[1]!).filter(p => p !== 'path')
    return { paths: rows.length ? rows : DEFAULT_REQUIRED, guideline: { id: g.guideline_id, version: g.version } }
  }

  check(projectId: string, guidelineId?: string): WorkspaceCheck {
    const root = this.rootFor(projectId)
    const { paths, guideline } = this.requiredPaths(guidelineId)
    const missing: string[] = [], present: string[] = []
    for (const p of paths) {
      const full = join(root, p)
      const wantDir = p.endsWith('/')
      const ok = existsSync(full) && (!wantDir || statSync(full).isDirectory())
      ;(ok ? present : missing).push(p)
    }
    const exists = existsSync(root)
    return { root, exists, ok: exists && missing.length === 0, missing, present, guideline, git: this.git(root) }
  }

  filesExist(projectId: string, paths: string[]): { ok: boolean; missing: string[] } {
    const root = this.rootFor(projectId)
    const missing = paths.filter(p => !existsSync(join(root, p)))
    return { ok: missing.length === 0, missing }
  }

  /** Create the required layout, personal workspaces and git; idempotent. */
  init(projectId: string, actor: string, runId?: string): WorkspaceCheck {
    const root = this.rootFor(projectId)
    mkdirSync(root, { recursive: true })
    const { paths } = this.requiredPaths()
    for (const p of paths) {
      const full = join(root, p)
      if (p.endsWith('/')) mkdirSync(full, { recursive: true })
      else if (!existsSync(full)) {
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, p === 'README.md' ? this.readmeTemplate(projectId) : p === '.gitignore' ? GITIGNORE : '')
      }
    }
    for (const d of ['Data/raw', 'Data/derived', 'Results/artefacts']) mkdirSync(join(root, d), { recursive: true })
    for (const inst of this.core.specialists.listInstances({ project_id: projectId })) mkdirSync(this.personaDir(projectId, inst.id), { recursive: true })
    if (!existsSync(join(root, 'Data', 'README.md'))) writeFileSync(join(root, 'Data', 'README.md'), '# Data\n\nProvenance of every dataset in raw/ and derived/: source, date, licence, how it was derived.\n')
    const git = this.git(root)
    if (!git.initialised && !git.error) {
      try { this.gitRun(root, ['init', '-q']); this.gitRun(root, ['add', '-A']); this.gitRun(root, ['-c', 'user.name=CompanAI', '-c', 'user.email=companai@local', 'commit', '-q', '-m', `project ${projectId}: initial layout`]) } catch (error) { this.ctx.logger.warn('companai workspace git init failed: %s', String(error)) }
    }
    const check = this.check(projectId)
    this.core.record('workspace/initialized', actor, { project_id: projectId, root, present: check.present, missing: check.missing, git: check.git, run_id: runId ?? null }, { kind: 'project', id: projectId })
    return check
  }

  private readmeTemplate(projectId: string): string {
    const p = this.core.specialists.ensureProject(projectId)
    return `# ${p.display_name}\n\nProject id: \`${projectId}\`. ${p.description ?? ''}\n\n## Layout\n\nSee the project-folder-structure guideline: PM/ (project management), Work/ (working area), Data/ (raw, derived), Code/, Results/ (artefacts mirror in Results/artefacts), Personas/ (personal workspaces).\n\n## Team\n\n${this.core.specialists.listInstances({ project_id: projectId }).map(i => `- ${i.display_name} (\`${i.id}\`)`).join('\n')}\n`
  }

  // -- git ---------------------------------------------------------------------------------------
  private gitRun(root: string, args: string[]): string { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }).trim() }
  git(root: string): GitStatus {
    if (!existsSync(root) || !existsSync(join(root, '.git'))) return { initialised: false, commits: 0, dirty: false }
    try {
      const commits = Number(this.gitRun(root, ['rev-list', '--count', 'HEAD']).trim() || '0')
      const head = commits ? this.gitRun(root, ['rev-parse', '--short', 'HEAD']) : undefined
      const dirty = this.gitRun(root, ['status', '--porcelain']).length > 0
      return { initialised: true, commits, dirty, ...(head ? { head } : {}) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { initialised: true, commits: 0, dirty: false, error: message.split('\n')[0] ?? message }
    }
  }
  commit(projectId: string, message: string, actor: string, runId?: string): GitStatus {
    const root = this.rootFor(projectId)
    const before = this.git(root)
    if (!before.initialised) return before
    try {
      this.gitRun(root, ['add', '-A'])
      if (this.gitRun(root, ['status', '--porcelain']).length) this.gitRun(root, ['-c', 'user.name=CompanAI', '-c', 'user.email=companai@local', 'commit', '-q', '-m', message.slice(0, 200)])
    } catch (error) { this.ctx.logger.warn('companai workspace commit failed: %s', String(error)) }
    const after = this.git(root)
    this.core.record('workspace/committed', actor, { project_id: projectId, message, head: after.head ?? null, commits: after.commits, run_id: runId ?? null }, { kind: 'project', id: projectId })
    return after
  }
  /** Gate effect: commit the project folder when a gate passes. */
  commitEffect = (run: ProcessRun, decidedBy: string): void => {
    const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
    if (!projectId) return
    this.commit(projectId, `${run.process_id}/${run.completed_stages.at(-1) ?? run.current_stage_id}: gate approved by ${decidedBy}`, decidedBy, run.id)
  }

  // -- artefact mirror ---------------------------------------------------------------------------
  mirrorArtefact(a: Artefact): string | undefined {
    if (!a.project_id) return undefined
    const root = this.rootFor(a.project_id)
    if (!existsSync(root)) return undefined
    const dir = join(root, 'Results', 'artefacts')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${a.id}--${this.slug(a.title)}.${EXT[a.kind] ?? 'txt'}`)
    writeFileSync(file, a.content)
    return file
  }

  // -- write gate --------------------------------------------------------------------------------
  /**
   * What approved `WriteRequest`s allow. An approval covers the exact path it names; `subtree` widens it to the folder
   * that path sits in and everything below, which is what a human means by "stop asking me about this folder". Every
   * approval used to be a prefix, so saying yes to one file quietly handed out its whole folder — and, when the path
   * had been truncated at a space, its grandparent.
   */
  private approvedTargets(projectId: string): { path: string; subtree: boolean }[] {
    return this.store.writeRequests.list({ project_id: projectId, status: 'approved' }).map(r => r.scope === 'subtree' ? { path: resolve(dirname(r.path)), subtree: true } : { path: resolve(r.path), subtree: false })
  }
  private isApproved(projectId: string, target: string): boolean {
    const t = resolve(target)
    return this.approvedTargets(projectId).some(a => a.subtree ? this.isInside(a.path, t) : a.path === t)
  }
  pending(projectId?: string): WriteRequest[] { return this.store.writeRequests.list({ status: 'pending', ...(projectId ? { project_id: projectId } : {}) }, { orderBy: 'created_at ASC' }) }
  requests(projectId: string): WriteRequest[] { return this.store.writeRequests.list({ project_id: projectId }, { orderBy: 'created_at DESC' }) }

  private requestWrite(input: { project_id: string; actor: string; tool: string; path: string; reason?: string; arguments?: string; run_id?: string; step_run_id?: string }): WriteRequest {
    const existing = this.store.writeRequests.list({ project_id: input.project_id, status: 'pending', actor: input.actor }).find(r => r.path === input.path)
    if (existing) return existing
    const now = Date.now()
    const rec = this.store.writeRequests.put({ id: newId('job').replace('job_', 'wrq_'), project_id: input.project_id, actor: input.actor, tool: input.tool, path: input.path, reason: input.reason ?? '', scope: 'path', arguments: (input.arguments ?? '').slice(0, ARGUMENTS_MAX), chat: [], explanation_asks: [], status: 'pending', created_at: now, updated_at: now, ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}) })
    this.core.record('workspace/write-held', input.actor, { request_id: rec.id, project_id: rec.project_id, tool: rec.tool, path: rec.path, reason: rec.reason, run_id: rec.run_id ?? null, step_run_id: rec.step_run_id ?? null }, { kind: 'project', id: rec.project_id })
    return rec
  }
  /** The request already waiting on a person for this path, if any: what makes asking twice a no-op. */
  pendingFor(projectId: string, actor: string, path: string): WriteRequest | undefined {
    return this.store.writeRequests.list({ project_id: projectId, status: 'pending', actor }).find(r => r.path === path)
  }

  /**
   * The rejection standing against this path, if any: the latest rejected request nobody has appealed yet.
   *
   * A rejection that only stopped one tool call is not an answer — the persona retried, a fresh request was filed,
   * and the same path came back to the inbox as though nothing had been decided. The decision stands until it is
   * appealed, and the appeal is a separate request carrying what changed.
   */
  standingRejection(projectId: string, actor: string, path: string): WriteRequest | undefined {
    const { rejected, appealed } = this.rulingOn(projectId, actor, path)
    if (!rejected) return undefined
    // An appeal already filed answers for itself: the persona is waiting on a person, not on a refusal to repeat.
    return appealed ? undefined : rejected
  }

  /**
   * What has been decided about one path for one persona: the newest refusal, and whether it has been appealed.
   *
   * One reading for both callers — the guard, which refuses on it, and the appeal, which spends it. Two readings
   * drifted apart once already, and a rule that says "once" has to be counted in exactly one place.
   */
  private rulingOn(projectId: string, actor: string, path: string): { rejected?: WriteRequest; appealed?: WriteRequest } {
    const mine = this.store.writeRequests.list({ project_id: projectId, actor }).filter(r => r.path === path)
    const refusals = mine.filter(r => r.status === 'rejected')
    // Newest by the chain, not by the clock. An appeal and the refusal it supersedes are decided in the same
    // millisecond often enough that `updated_at` alone picked between them arbitrarily, and the two answers are
    // different rules: the end of the chain is "asked twice, that is the answer", an earlier link is "an appeal is
    // already pending". The row nothing supersedes is the newest, whatever the clock says.
    const superseded = new Set(mine.map(r => r.supersedes).filter((id): id is string => !!id))
    const byRecency = (a: WriteRequest, b: WriteRequest) => b.updated_at - a.updated_at
    const rejected = refusals.filter(r => !superseded.has(r.id)).sort(byRecency)[0] ?? refusals.sort(byRecency)[0]
    if (!rejected) return {}
    return { rejected, ...(mine.find(r => r.supersedes === rejected.id) ? { appealed: mine.find(r => r.supersedes === rejected.id)! } : {}) }
  }

  /**
   * The persona asking, in its own words, for one path outside the project folder.
   *
   * Separate from `requestWrite`, which is what the gate used to do on the persona's behalf: this one carries a
   * stated reason, because a person deciding needs to know what the path is for, and the persona is the only one who
   * knows. A path already refused goes through `appealWrite` instead — a refusal is not re-openable by re-asking.
   */
  askForWrite(input: { project_id: string; actor: string; path: string; why: string; run_id?: string; step_run_id?: string }): WriteRequest {
    const target = resolve(this.rootFor(input.project_id), input.path)
    const why = input.why.trim()
    if (!why) throw new ProcessError('say what you will write there and why the work needs it', 'BAD_REQUEST')
    if (this.isInside(this.rootFor(input.project_id), target)) throw new ProcessError(`${target} is inside the project folder; write it, nobody needs to approve it`, 'BAD_REQUEST')
    if (this.isApproved(input.project_id, target)) throw new ProcessError(`${target} is already approved for you; write it`, 'BAD_REQUEST')
    const { rejected, appealed } = this.rulingOn(input.project_id, input.actor, target)
    if (rejected && !appealed) throw new ProcessError(`${target} was refused: ${rejected.decision_reason || 'no reason was given'}. Asking again is companai_appeal_write, and only with what has changed.`, 'BAD_REQUEST')
    // Asking twice is one ask, but the second telling may be the better one: a persona that has since understood its
    // own step says so, and a person reads that rather than the first fumbled sentence.
    const pending = this.pendingFor(input.project_id, input.actor, target)
    if (pending) return why === pending.reason ? pending : this.store.writeRequests.put({ ...pending, reason: why, updated_at: Date.now() })
    const key = this.refusedCallKey(input.project_id, input.actor, target)
    const attempted = this.lastRefusedCall.get(key)
    this.lastRefusedCall.delete(key)
    return this.requestWrite({
      project_id: input.project_id, actor: input.actor, tool: attempted?.tool ?? 'write', path: target, reason: why,
      ...(attempted?.arguments ? { arguments: attempted.arguments } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}),
    })
  }

  /**
   * Ask again about a rejected write, once, saying what has changed.
   *
   * The persona may not simply retry: the guard refuses a path a person has ruled on, and re-filing the same request
   * would put the decision back in the inbox unchanged. One appeal carries its own reasoning, so whoever decides
   * sees what is new beside what they refused, and a second appeal is refused rather than queued.
   */
  appealWrite(input: { project_id: string; actor: string; path: string; reasoning: string; run_id?: string; step_run_id?: string }): WriteRequest {
    // Resolved the way the guard resolves a write target — against the project folder the persona works in, which is
    // its cwd. The tool invites the path "as you asked for it", and a persona that asked relatively was told there
    // was no such refusal; `resolve` leaves an absolute path alone, so both spellings land on the same row.
    const target = resolve(this.rootFor(input.project_id), input.path)
    const { rejected, appealed } = this.rulingOn(input.project_id, input.actor, target)
    if (!rejected) throw new ProcessError(`no rejected write for ${target}; make the write and it is held for a person in the usual way`, 'BAD_REQUEST')
    if (appealed) throw new ProcessError(`${target} was already asked again (${appealed.id}, ${appealed.status}); one is all you get`, 'BAD_REQUEST')
    // A refused appeal is the end of it. Without this, asking again about the refusal of an ask-again is itself a
    // first appeal, and the persona can outwait any number of refusals one "what changed" at a time.
    if (rejected.supersedes) throw new ProcessError(`${target} was refused, asked again, and refused again: ${rejected.decision_reason || 'no reason was given'}. That is the answer; do not ask a third time.`, 'BAD_REQUEST')
    const reasoning = input.reasoning.trim()
    if (!reasoning) throw new ProcessError('say what has changed since it was refused', 'BAD_REQUEST')
    const now = Date.now()
    const rec = this.store.writeRequests.put({
      id: newId('job').replace('job_', 'wrq_'), project_id: input.project_id, actor: input.actor, tool: rejected.tool, path: target,
      reason: reasoning, scope: 'path', arguments: rejected.arguments, chat: [], explanation_asks: [], supersedes: rejected.id, status: 'pending',
      created_at: now, updated_at: now, ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}),
    })
    this.core.record('workspace/write-appealed', input.actor, { request_id: rec.id, supersedes: rejected.id, project_id: rec.project_id, path: rec.path, reasoning, refused_reason: rejected.decision_reason ?? '' }, { kind: 'project', id: rec.project_id })
    return rec
  }

  decideWrite(id: string, outcome: 'approved' | 'rejected', by: string, reason: string, scope: 'path' | 'subtree' = 'path'): WriteRequest {
    const rec = this.store.writeRequests.require(id)
    if (rec.status !== 'pending') throw new ProcessError(`write request ${id} is ${rec.status}`, 'ALREADY_DECIDED')
    const role = by.split(':')[0]!
    if (role !== 'human' && !this.core.specialists.hasCapability(role, 'approve_writes')) throw new ProcessError(`${by} may not approve writes outside the project; ${this.core.specialists.rolesWith('approve_writes').join('/') || 'nobody'} decides`, 'NOT_AUTHORIZED')
    // The default belongs here, not in whichever client happened to send the decision: the guard reads this back to
    // the persona, and a rejection that arrives over the API with no reason must not reach it as an empty string.
    const said = reason.trim() || (outcome === 'approved' ? 'approved by the human' : 'rejected by the human')
    const next = this.store.writeRequests.put({ ...rec, status: outcome, scope, decided_by: by, decision_reason: said, updated_at: Date.now() })
    this.core.record(outcome === 'approved' ? 'workspace/write-approved' : 'workspace/write-rejected', by, { request_id: rec.id, project_id: rec.project_id, path: rec.path, scope, actor: rec.actor, reason: said }, { kind: 'project', id: rec.project_id })
    return next
  }

  // -- protected folders -------------------------------------------------------------------------
  /** This project's `Protected folder`s, absolute, with the jury that judges entry to each. */
  protectedDirs(projectId: string): { path: string; abs: string; jury: string[]; reason: string }[] {
    const project = this.core.specialists.ensureProject(projectId)
    const root = this.rootFor(projectId)
    return (project.protected_dirs ?? []).map(d => ({ path: d.path, abs: resolve(root, d.path), jury: d.jury, reason: d.reason }))
  }

  /** The Protected folder a target falls in, if any. A folder covers everything beneath it, existing or not. */
  protectionFor(projectId: string, target: string): { path: string; abs: string; jury: string[]; reason: string } | undefined {
    return this.protectedDirs(projectId).find(d => this.isInside(d.abs, target))
  }

  /**
   * Paths a run has been let into. A `Write claim` that its jury approved completes its own run, and the grant is that
   * completed run — nothing else to write down, nothing to expire, and no grant can outlive the run that earned it.
   */
  grantedDirs(projectId: string, runId?: string): string[] {
    if (!runId) return []
    return this.store.runs.list({ project_id: projectId })
      .filter(r => r.process_id === WRITE_CLAIM_PROCESS && r.state === 'completed' && r.run_context.claim_run_id === runId)
      .map(r => String(r.run_context.claim_dir ?? ''))
      .filter(Boolean)
  }

  /** Whether a claim for this folder was already judged in this run, and how. A refusal survives the run that earned it. */
  claimsFor(projectId: string, runId: string, dir: string): ProcessRun[] {
    return this.store.runs.list({ project_id: projectId })
      .filter(r => r.process_id === WRITE_CLAIM_PROCESS && r.run_context.claim_run_id === runId && r.run_context.claim_dir === dir)
  }

  /**
   * The read-only carve-outs one agent launch runs under: every Protected folder this run has not been let into. The
   * sandbox resolves its policy once when the session starts, so a grant that arrives mid-step cannot widen it — which
   * is why a claim opens the folder from the run's NEXT step onward and never the one that filed it.
   */
  readOnlyRootsFor(projectId: string, runId?: string): string[] {
    const granted = new Set(this.grantedDirs(projectId, runId))
    return this.protectedDirs(projectId).filter(d => !granted.has(d.path)).map(d => d.abs)
  }

  /** What a step agent is told about the folders it may not write in, so it meets a rule rather than a wall. */
  protectionBriefing(projectId: string, runId?: string): string {
    const granted = new Set(this.grantedDirs(projectId, runId))
    const dirs = this.protectedDirs(projectId)
    if (!dirs.length) return ''
    const lines = dirs.map(d => `- \`${d.path}/\`${granted.has(d.path) ? ' — this run may write here' : `${d.reason ? ` — ${d.reason}` : ''} (jury: ${d.jury.join(', ') || 'the write-claim gate\'s own'})`}`)
    return [`Protected folders in this project. You may read all of them. You may not write in one unless this run has been let in:`, ...lines,
      'To ask, call `companai_claim_write` with the folder and what you intend to write there. A jury judges the intent. An approved claim opens the folder for the rest of this run, from your next step onward — never this one, so file it and carry on with other work.'].join('\n')
  }

  /** Set a project's Protected folders. Human-only from the console; the company changes them through a proposal. */
  setProtectedDirs(projectId: string, dirs: { path: string; jury?: string[]; reason?: string }[], by: string): Project {
    const project = this.core.specialists.ensureProject(projectId)
    const now = Date.now()
    const seen = new Set<string>()
    const next = dirs.map(d => {
      const path = normalizeProtectedPath(d.path)
      if (seen.has(path)) throw new ProcessError(`${path} is listed twice`, 'BAD_REQUEST')
      seen.add(path)
      const was = (project.protected_dirs ?? []).find(x => x.path === path)
      return { path, jury: d.jury ?? was?.jury ?? [], reason: d.reason ?? was?.reason ?? '', by: was?.by ?? by, at: was?.at ?? now }
    })
    const saved = this.store.projects.put({ ...project, protected_dirs: next })
    this.core.record('workspace/protection-set', by, { project_id: projectId, protected_dirs: next.map(d => d.path) }, { kind: 'project', id: projectId })
    return saved
  }

  /**
   * A persona asking to write into a `Protected folder`. The intent is the whole point, so the persona states it: the
   * guard cannot invent one, and an intent nobody stated is not one a jury can judge. The claim is a run of its own,
   * carrying the folder's jury, and an approval opens the folder for the rest of the claiming run.
   */
  claimWrite(input: { project_id: string; actor: string; run: ProcessRun; path: string; intent: string }): ProcessRun {
    const root = this.rootFor(input.project_id)
    const target = resolve(root, input.path)
    const dir = this.protectionFor(input.project_id, target)
    if (!dir) throw new ProcessError(`${input.path} is not inside a protected folder of ${input.project_id}; write it and carry on`, 'BAD_REQUEST')
    if (this.grantedDirs(input.project_id, input.run.id).includes(dir.path)) throw new ProcessError(`this run was already let into ${dir.path}/; the folder opens from your next step`, 'ALREADY_DECIDED')
    const earlier = this.claimsFor(input.project_id, input.run.id, dir.path)
    const open = earlier.find(r => !SETTLED_RUN_STATES.has(r.state))
    if (open) throw new ProcessError(`a claim for ${dir.path}/ is already being judged in this run (${open.id})`, 'ALREADY_WAITING')
    // A refusal survives the run that earned it: re-rolling the same claim until a jury happens to agree is how
    // unanimity is defeated by repetition. A claim that fell over on its way to a jury is not a refusal, though —
    // nobody judged it, so it may be asked again.
    // A jury that rejected leaves the run aborted; one that never settled leaves it interrupted by the grace. A run
    // that merely fell over — a model error, a spent budget — was judged by nobody and may be asked again.
    const refused = earlier.find(r => r.state === 'aborted' || r.state === 'interrupted')
    if (refused) throw new ProcessError(`${dir.path}/ was already judged in this run and not opened; ask again in another run, or ask a person to lift the protection`, 'ALREADY_DECIDED')
    const intent = input.intent.trim()
    if (intent.length < 20) throw new ProcessError('say what you intend to write there and why the work needs it; a jury cannot judge one line', 'BAD_REQUEST')
    const brief = [`# Write claim: \`${dir.path}/\` in ${input.project_id}`, '', `**Claimed by:** ${input.actor}`, `**Folder:** \`${dir.path}/\`${dir.reason ? ` — protected because ${dir.reason}` : ''}`, `**Path wanted:** \`${relative(root, target) || dir.path}\``, '',
      '## What the persona intends', intent, '', `It is working in run ${input.run.id} of ${input.run.process_id}.`, '',
      'Judge the intent, not the persona. Approving opens the whole folder for the rest of that run, from its next step onward.'].join('\n')
    const run = this.core.collaboration.engine.createRun({
      process_id: this.core.collaboration.engine.companyProcessId('write_claim'), initiator: input.actor, project_id: input.project_id,
      run_context: { topic: brief, claim_run_id: input.run.id, claim_dir: dir.path, claim_path: relative(root, target) || dir.path, claim_actor: input.actor, claim_intent: intent, gate_jury: dir.jury },
    })
    this.core.record('workspace/write-claimed', input.actor, { run_id: run.id, project_id: input.project_id, dir: dir.path, path: relative(root, target), claim_run_id: input.run.id, intent }, { kind: 'run', id: run.id })
    return run
  }

  /**
   * A persona suggesting that a folder become `Protected`, or that a Protected one stop being. Both are judged, and
   * neither may be settled by silence: a protection the company can lift by falling quiet is not one.
   */
  proposeProtection(input: { project_id: string; actor: string; path: string; action: 'protect' | 'release'; reason: string; jury?: string[] }): ProcessRun {
    const path = normalizeProtectedPath(input.path)
    const existing = this.protectedDirs(input.project_id).find(d => d.path === path)
    if (input.action === 'protect' && existing) throw new ProcessError(`${path}/ is already protected`, 'ALREADY_DECIDED')
    if (input.action === 'release' && !existing) throw new ProcessError(`${path}/ is not protected`, 'NOT_FOUND')
    const reason = input.reason.trim()
    if (reason.length < 20) throw new ProcessError('say why; a jury cannot judge one line', 'BAD_REQUEST')
    const brief = [`# ${input.action === 'protect' ? 'Protect' : 'Release'} \`${path}/\` in ${input.project_id}`, '', `**Proposed by:** ${input.actor}`, '', '## Why', reason, '',
      input.action === 'protect' ? `Proposed jury for entry to it: ${(input.jury ?? []).join(', ') || "the write-claim gate's own roster"}.` : `It has been protected since${existing ? '' : ''} and its jury is ${existing?.jury.join(', ') || "the write-claim gate's own roster"}.`,
      '', 'Approving changes what every persona in this project may write without asking.'].join('\n')
    const run = this.core.collaboration.engine.createRun({
      process_id: this.core.collaboration.engine.companyProcessId('directory_protection'), initiator: input.actor, project_id: input.project_id,
      // Releasing a folder is judged by the jury that guards it: whoever was trusted to decide who gets in is who
      // should decide that nobody needs to ask any more. Protecting one has no such jury yet, so the gate's own stands.
      run_context: { topic: brief, protection_action: input.action, protection_path: path, protection_reason: reason, protection_jury: input.jury ?? existing?.jury ?? [], ...(input.action === 'release' && existing?.jury.length ? { gate_jury: existing.jury } : {}) },
    })
    this.core.record('workspace/protection-proposed', input.actor, { run_id: run.id, project_id: input.project_id, path, action: input.action, reason }, { kind: 'run', id: run.id })
    return run
  }

  /** Gate effect: an approved `Protection proposal` changes the project's list. */
  protectionEffect = (run: ProcessRun, decidedBy: string): void => {
    const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
    const path = run.run_context.protection_path as string | undefined
    const action = run.run_context.protection_action as 'protect' | 'release' | undefined
    if (!projectId || !path || !action) return
    const current = this.protectedDirs(projectId).map(d => ({ path: d.path, jury: d.jury, reason: d.reason }))
    const next = action === 'protect'
      ? [...current.filter(d => d.path !== path), { path, jury: (run.run_context.protection_jury as string[] | undefined) ?? [], reason: String(run.run_context.protection_reason ?? '') }]
      : current.filter(d => d.path !== path)
    this.setProtectedDirs(projectId, next, decidedBy)
  }

  // -- the empty why -----------------------------------------------------------------------------
  /**
   * The context a persona is given to talk about one held write: its own system prompt, the tool call that tripped the
   * gate, and the brief of the step it was in. Without the brief it can say what it is writing and not why it needs to.
   */
  private explainContext(rec: WriteRequest): { system: string; situation: string } {
    const actor = this.core.specialists.resolveActor(rec.actor, rec.project_id)
    const engine = this.core.collaboration.engine
    const run = rec.run_id ? this.store.runs.get(rec.run_id) : undefined
    const stepRun = rec.step_run_id ? this.store.stepRuns.get(rec.step_run_id) : undefined
    const stageRun = stepRun ? this.store.stageRuns.get(stepRun.stage_run_id) : undefined
    let stageId: string | undefined = stageRun?.stage_id ?? run?.current_stage_id
    let stepLine = 'no step recorded'
    try {
      if (run) {
        const proc = engine.process(run.process_id, run.process_version)
        const stage = proc.stages.find(st => st.id === stageId)
        const step = stage?.steps.find(st => st.id === stepRun?.step_id)
        stageId = stage?.id ?? stageId
        if (step) stepLine = `${step.name}${step.description ? ` — ${step.description}` : ''}`
        else if (stage) stepLine = `stage ${stage.display_name}`
      }
    } catch { /* the process version may be gone; the rest of the context still stands */ }
    const system = this.core.specialists.prompt(actor, [], undefined, run ? { process_id: run.process_id, ...(stageId ? { stage_id: stageId } : {}) } : {})
    const brief = run ? String(run.run_context.topic ?? run.run_context.goal ?? '') : ''
    const situation = [
      `The write that was held: ${rec.tool} → ${rec.path}`,
      rec.arguments ? `The call you made: ${rec.arguments}` : 'The call you made was not recorded.',
      `The project folder it left: ${this.rootFor(rec.project_id)}`,
      run ? `You were in run ${run.id} of ${run.process_id}${stageId ? `, stage ${stageId}` : ''}.` : 'No run was recorded for this write.',
      `The step you were working on: ${stepLine}`,
      brief ? `What the run is about: ${brief}` : '',
    ].filter(Boolean).join('\n')
    return { system, situation }
  }

  /**
   * The persona's own two sentences about a held write: what it does, and why its step needed it. A detached call on
   * the utility route, never the parked persona's turn — resuming a persona to write two sentences risks it carrying
   * on with its actual work, and what it says here must not become part of what it carries into the rest of the step.
   */
  async explainWrite(id: string): Promise<WriteRequest> {
    const rec = this.store.writeRequests.require(id)
    if (rec.explanation) return rec
    const { system, situation } = this.explainContext(rec)
    const { value } = await this.core.llm.json('utility', `${system}\n\n${EXPLAIN_TASK}`, situation, v => {
      const o = (v ?? {}) as Record<string, unknown>
      // The two-sentence cap is what the task asks the persona for, not a contract the answer is cut down to: a
      // persona that writes three sentences has answered the question, and clipping it here loses the third.
      const what = String(o.what ?? '').trim(), why = String(o.why ?? '').trim()
      if (!what || !why) throw new Error('both "what" and "why" are required')
      return { what, why }
    }, { attribution: { project_id: rec.project_id, actor: rec.actor, ...(rec.run_id ? { run_id: rec.run_id } : {}), ...(rec.step_run_id ? { step_run_id: rec.step_run_id } : {}) } })
    const next = this.store.writeRequests.put({ ...this.store.writeRequests.require(id), explanation: { ...value, written_at: Date.now() }, updated_at: Date.now() })
    this.core.record('workspace/write-explained', rec.actor, { request_id: rec.id, project_id: rec.project_id, path: rec.path, what: value.what, why: value.why }, { kind: 'project', id: rec.project_id })
    return next
  }

  /**
   * Ask for the explanation, and return at once.
   *
   * Writing two sentences is a model call: a minute, sometimes, and never the browser's to hold. The asking is
   * recorded on the request before the job starts, so a person who asks and goes back to the inbox finds the question
   * still there when they return — and finds the error, in the persona's own words, when it did not arrive.
   */
  requestExplanation(id: string, askedBy: string): WriteRequest {
    const rec = this.store.writeRequests.require(id)
    if (rec.explanation || this.explaining(rec)) return rec
    const at = Date.now()
    const next = this.store.writeRequests.put({ ...rec, explanation_asks: [...rec.explanation_asks, { at }], updated_at: at })
    try {
      this.startExplanation(id, askedBy, rec, at)
    } catch (error) {
      // The ask is already on the record, and `explaining()` would report "asking…" for the whole stale window with
      // nothing behind it. Record why instead, so the person can ask again as soon as the company takes work.
      const message = error instanceof Error ? error.message : String(error)
      return this.store.writeRequests.put({ ...next, explanation_asks: [...rec.explanation_asks, { at, error: message }], updated_at: Date.now() })
    }
    return next
  }

  private startExplanation(id: string, askedBy: string, rec: WriteRequest, at: number): void {
    this.core.startJob(EXPLAIN_JOB, `why ${rec.actor} wrote outside the folder`, askedBy, { request_id: rec.id, project_id: rec.project_id }, async () => {
      try {
        await this.explainWrite(id)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        // The raw provider message, not a tidied one: it is the difference between a diagnosis and a guess. Stamped
        // on the ask this job was started for, found by its own `at`: a later ask is another job's to answer for,
        // and writing onto whichever ask is last would hand this failure to a call still running.
        const now = this.store.writeRequests.require(id)
        this.store.writeRequests.put({
          ...now,
          explanation_asks: now.explanation_asks.map(a => (a.at === at && !a.error ? { ...a, error: message } : a)),
          updated_at: Date.now(),
        })
        throw e
      }
    })
  }

  /**
   * Whether an explanation is being written for this request right now: a recent attempt that recorded no error yet.
   *
   * Recent, because a process that died mid-call leaves an attempt nothing will ever finish or fail, and a person
   * looking at "Asking…" forever has no way to ask again.
   */
  explaining(rec: WriteRequest): boolean {
    const last = rec.explanation_asks.at(-1)
    return Boolean(last && !last.error && !rec.explanation && Date.now() - last.at < EXPLAIN_STALE_MS)
  }

  /**
   * One exchange about a held write. The transcript lives on the request and nowhere else: the persona answers from
   * the same context the explanation was written from, and never reads this back into the step it is parked in.
   */
  async chatWrite(id: string, question: string): Promise<WriteRequest> {
    const rec = this.store.writeRequests.require(id)
    const asked = question.trim()
    if (!asked) throw new ProcessError('ask something', 'BAD_REQUEST')
    const { system, situation } = this.explainContext(rec)
    const history = [...rec.chat, { role: 'human' as const, text: asked, at: Date.now() }]
    // The whole transcript is kept on the request, but only the tail is re-sent: a long conversation would otherwise
    // grow every later answer's prompt without telling anyone why it costs more.
    const transcript = history.slice(-CHAT_CONTEXT_TURNS).map(t => `${t.role === 'human' ? 'The human' : 'You'}: ${t.text}`).join('\n')
    const user = [situation, rec.explanation ? `What you already said:\nwhat: ${rec.explanation.what}\nwhy: ${rec.explanation.why}` : '', `The conversation so far:\n${transcript}`, 'Answer the last message. Plain prose, a few sentences at most.'].filter(Boolean).join('\n\n')
    const { text } = await this.core.llm.text('utility', `${system}\n\n${CHAT_TASK}`, user, { maxTokens: CHAT_MAX_TOKENS, attribution: { project_id: rec.project_id, actor: rec.actor, ...(rec.run_id ? { run_id: rec.run_id } : {}) } })
    const answer = text.trim() || 'I have nothing to add.'
    const next = this.store.writeRequests.put({ ...rec, chat: [...history, { role: 'persona', text: answer, at: Date.now() }], updated_at: Date.now() })
    this.core.record('workspace/write-discussed', rec.actor, { request_id: rec.id, project_id: rec.project_id, path: rec.path, question: asked }, { kind: 'project', id: rec.project_id })
    return next
  }

  /**
   * The context for talking about a `Write claim`: the folder, the stated intent, and who is answering. A juror
   * answers as the persona that voted, which is usually the interesting question — "why did you block it" is not the
   * proposer's to answer.
   */
  private claimContext(run: ProcessRun, to: string): { system: string; situation: string } {
    const projectId = run.project_id ?? String(run.run_context.project_id ?? '')
    const actor = this.core.specialists.resolveActor(to, projectId)
    const proposer = String(run.run_context.claim_actor ?? '')
    const votes = this.store.proposals.list({ run_id: run.id }).flatMap(p => p.jury?.votes ?? [])
    const own = votes.find(v => (v.instance_id ?? v.role) === actor.actor || v.role === actor.role.role)
    const system = this.core.specialists.prompt(actor, [], undefined, { process_id: run.process_id })
    const situation = [
      `A write claim in ${projectId}: ${proposer} asked to write into \`${run.run_context.claim_dir}/\`.`,
      `The path wanted: \`${run.run_context.claim_path}\`.`,
      `The intent stated: ${run.run_context.claim_intent}`,
      actor.actor === proposer ? 'You are the persona that made the claim.' : own ? `You judged it: you voted ${own.vote}${own.rationale ? ` — ${own.rationale}` : ''}.` : 'You are on the jury for that folder.',
      `The claim is ${run.state === 'completed' ? 'approved' : run.state === 'aborted' ? 'rejected' : run.state === 'interrupted' ? 'blocked with nobody deciding it' : 'still being judged'}.`,
    ].join('\n')
    return { system, situation }
  }

  /** Who a human may ask about a claim: the persona that made it, and every juror that voted on it. */
  claimVoices(run: ProcessRun): string[] {
    const proposer = String(run.run_context.claim_actor ?? '')
    const jurors = this.store.proposals.list({ run_id: run.id }).flatMap(p => (p.jury?.votes ?? []).map(v => v.instance_id ?? v.role))
    return [...new Set([proposer, ...jurors].filter(Boolean))]
  }

  /** One exchange about a claim. Same shape as the chat about a held write, and just as detached from the work. */
  async chatClaim(runId: string, to: string, question: string): Promise<ProcessRun> {
    const run = this.store.runs.require(runId)
    if (run.process_id !== WRITE_CLAIM_PROCESS) throw new ProcessError(`${runId} is not a write claim`, 'BAD_REQUEST')
    const asked = question.trim()
    if (!asked) throw new ProcessError('ask something', 'BAD_REQUEST')
    if (!this.claimVoices(run).includes(to)) throw new ProcessError(`${to} did not make or judge this claim`, 'BAD_REQUEST')
    const { system, situation } = this.claimContext(run, to)
    const prior = (run.run_context.claim_chat as { role: string; actor?: string; text: string; at: number }[] | undefined) ?? []
    const history = [...prior, { role: 'human' as const, text: asked, at: Date.now() }]
    const mine = history.filter(t => t.role === 'human' || t.actor === to)
    const transcript = mine.slice(-CHAT_CONTEXT_TURNS).map(t => `${t.role === 'human' ? 'The human' : 'You'}: ${t.text}`).join('\n')
    const user = [situation, `The conversation so far:\n${transcript}`, 'Answer the last message. Plain prose, a few sentences at most.'].filter(Boolean).join('\n\n')
    const { text } = await this.core.llm.text('utility', `${system}\n\n${CHAT_TASK}`, user, { maxTokens: CHAT_MAX_TOKENS, attribution: { ...(run.project_id ? { project_id: run.project_id } : {}), actor: to, run_id: run.id } })
    const answer = text.trim() || 'I have nothing to add.'
    const next = this.store.runs.put({ ...run, run_context: { ...run.run_context, claim_chat: [...history, { role: 'persona', actor: to, text: answer, at: Date.now() }] }, updated_at: Date.now() })
    this.core.record('workspace/claim-discussed', to, { run_id: run.id, project_id: run.project_id ?? null, dir: run.run_context.claim_dir ?? null, question: asked }, { kind: 'run', id: run.id })
    return next
  }

  /** Harness tool guard for a step agent: write/edit outside the project folder are refused, and asked for separately. */
  guardFor(input: { project_id: string; actor: string; cwd: string; run_id?: string; step_run_id?: string }): ToolGuard {
    const root = this.rootFor(input.project_id)
    const self = this
    const targets = (name: string, args: unknown): string[] => {
      const a = (args ?? {}) as Record<string, unknown>
      if ((name === 'write' || name === 'edit') && typeof a.file_path === 'string') return [resolve(input.cwd, a.file_path)]
      // `str_replace_editor` writes through `path` and names its own command; only `view` reads.
      if (name === 'str_replace_editor' && typeof a.path === 'string' && a.command !== 'view') return [resolve(input.cwd, a.path)]
      if (name === 'bash' && typeof a.command === 'string') return bashWriteTargets(a.command).map(t => resolve(input.cwd, t))
      return []
    }
    return exec => {
      // The cwd the agent was actually given counts as inside, whatever it is. If the project folder could not be
      // created, cwd is the harness workspace, and holding what the sandbox allows would leave the persona with
      // nowhere to write — the deadlock this guard is not for.
      const wanted = targets(exec.name, exec.arguments)
      // Reads, searches and globs name no write target, and this guard runs on every tool call a persona makes: the
      // queries below read whole tables, so nothing may run before the call is known to write something.
      if (!wanted.length) return undefined
      // Inside the project but inside a Protected folder this run was not let into: refused, and the persona is told
      // which tool asks. The guard cannot invent the intent, and an intent nobody stated is not one a jury can judge.
      const protectedHere = self.protectedDirs(input.project_id)
      const granted = protectedHere.length ? new Set(self.grantedDirs(input.project_id, input.run_id)) : new Set<string>()
      const guarded = protectedHere.length ? wanted.map(t => ({ t, dir: protectedHere.find(d => self.isInside(d.abs, t)) })).filter(x => x.dir && !granted.has(x.dir.path)) : []
      if (guarded.length) {
        const names = [...new Set(guarded.map(x => x.dir!.path))]
        return `${exec.name} targets ${guarded.map(x => x.t).join(', ')}, inside the protected folder${names.length > 1 ? 's' : ''} ${names.map(n => `${n}/`).join(', ')}. This run has not been let in. Call companai_claim_write with the folder and what you intend to write there; a jury judges it, and an approved claim opens the folder from your next step onward. Carry on with other work meanwhile.`
      }
      const outside = wanted.filter(t => !self.isInside(root, t) && !self.isInside(input.cwd, t) && !self.isApproved(input.project_id, t))
      if (!outside.length) return undefined
      // A path a person has already refused is refused here, with what they said, rather than filed again: the
      // decision is an answer to carry into the work, and re-queueing it would put the same question back in their
      // inbox as though nobody had answered. Asking again is possible, once, and costs a statement of what changed.
      const refused = outside.map(path => ({ path, standing: self.standingRejection(input.project_id, input.actor, path) })).filter(x => x.standing)
      if (refused.length) {
        // Nothing else in this call is held: the call is refused whole, so filing requests for its other paths would
        // put a person's time behind a write that is not going to happen. They are named rather than swallowed.
        const undecided = outside.filter(p => !refused.some(x => x.path === p))
        return [
          ...refused.map(({ path, standing }) =>
            `${exec.name} targets ${path}, which ${standing!.decided_by || 'a person'} refused: ${standing!.decision_reason || 'no reason was given'}. Do not write it again. Work with what you have, or — only if something has genuinely changed since — call companai_appeal_write with that path and what changed.`),
          ...(undecided.length ? [`The rest of this call (${undecided.join(', ')}) was not judged and not held: the call did not run.`] : []),
        ].join('\n')
      }
      for (const path of outside) self.rememberRefusedCall(input.project_id, input.actor, path, { tool: exec.name, arguments: describeArguments(exec.arguments) })
      // Touching a path is not asking for it. The write is refused here and now — immediately, in this tool's own
      // result, so the persona can write somewhere else in the same breath — and nothing reaches a person's inbox
      // until the persona decides the path is worth asking for and says why. Filing on touch put every fumbled path
      // and every casual `/tmp` write in front of a human as though someone had meant it.
      // Each path is named for what it actually is. One line for the whole call told a persona that a path it had
      // already asked for was one nobody had been told about, and sent it to ask a second time.
      const waiting = outside.map(path => ({ path, pending: self.pendingFor(input.project_id, input.actor, path) })).filter(x => x.pending)
      const unasked = outside.filter(p => !waiting.some(w => w.path === p))
      return [
        `${exec.name} targets ${outside.length > 1 ? 'paths' : 'a path'} outside the project folder (${root}${sep}), and nothing was written.`,
        ...(waiting.length ? [`Already asked for and waiting on a person: ${waiting.map(w => `${w.path} (${w.pending!.id})`).join(', ')}. Work elsewhere until it is decided.`] : []),
        ...(unasked.length ? [`Not asked for — nobody has been told you want ${unasked.length > 1 ? 'them' : 'it'}: ${unasked.join(', ')}. Write inside the project folder instead, or — if the path is genuinely the right place — call companai_request_write with the path and why the work needs it, and carry on with something else while a person decides.`] : []),
      ].join('\n')
    }
  }

  /**
   * The `workspace` tool set: shaping the project folder, committing it, entering a protected part of it, and
   * deciding a held write. A step asks for this set by name — most steps are not about the workspace and used to
   * carry it anyway (ADR 0035). The tools that answer a refusal are not here; they are always on, see
   * `escalationTools`.
   */
  tools(run: ProcessRun, actor: string): ToolDefinition[] {
    const self = this
    const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
    const fmt = (c: WorkspaceCheck) => `root: ${c.root}\nlayout ${c.ok ? 'OK' : 'INCOMPLETE'} (guideline ${c.guideline ? `${c.guideline.id} v${c.guideline.version}` : 'built-in'}): present ${c.present.join(', ') || '-'}; missing ${c.missing.join(', ') || '-'}\ngit: ${c.git.initialised ? `${c.git.commits} commit(s)${c.git.head ? ` at ${c.git.head}` : ''}${c.git.dirty ? ', uncommitted changes' : ''}` : 'not initialised'}${c.git.error ? ` (${c.git.error})` : ''}`
    const list: ToolDefinition[] = [
      defineTool({
        name: 'companai_check_workspace',
        description: 'Check the project folder against the project-folder-structure guideline and report git status.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() { return projectId ? fmt(self.check(projectId)) : 'this run has no project' },
      }),
      defineTool({
        name: 'companai_commit',
        description: 'Commit everything in the project folder with a message (git add -A; commit).',
        parameters: { message: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) { if (!projectId) return 'this run has no project'; const g = self.commit(projectId, args.message, actor, run.id); return g.initialised ? `committed; ${g.commits} commit(s), head ${g.head ?? '-'}` : 'git is not initialised in the project folder' },
      }),
    ]
    if (projectId && this.protectedDirs(projectId).length) list.push(
      defineTool({
        name: 'companai_claim_write',
        description: 'Ask to write into a protected folder of this project. State what you intend to write there and why the work needs it; a jury judges the intent. An approved claim opens the folder for the rest of this run, from your next step onward — never this one, so file it and carry on with other work.',
        parameters: { path: { type: 'string', required: true, description: 'The folder or file you want to write, relative to the project folder.' }, intent: { type: 'string', required: true, description: 'What you intend to write there and why this step needs it.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          if (!projectId) return 'this run has no project'
          try { const claim = self.claimWrite({ project_id: projectId, actor, run, path: args.path, intent: args.intent }); return `claim ${claim.id} filed for the folder; a jury is judging it. Carry on with other work — this step will not be let in.` } catch (error) { return error instanceof Error ? error.message : String(error) }
        },
      }),
    )
    if (this.core.collaboration.engine.runHasRole(run, 'project_start') || this.core.collaboration.engine.runHasRole(run, 'leit_start')) list.push(defineTool({
      name: 'companai_init_workspace',
      description: 'Create the required project folder layout (per the project-folder-structure guideline), personal workspaces for the team, README/.gitignore templates, and initialise git with a first commit. Idempotent; adapt the result afterwards.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute() { return projectId ? fmt(self.init(projectId, actor, run.id)) : 'this run has no project' },
    }))
    if (this.core.specialists.hasCapability(actor, 'approve_writes')) list.push(defineTool({
      name: 'companai_decide_write',
      description: 'Approve or reject a held write outside the project folder (management only). Approval allows that exact path from now on; scope=subtree allows the folder it sits in and everything below.',
      parameters: { request_id: { type: 'string', required: true }, outcome: { type: 'string', enum: ['approved', 'rejected'], required: true }, reason: { type: 'string', required: true }, scope: { type: 'string', enum: ['path', 'subtree'] } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) { try { const r = self.decideWrite(args.request_id, args.outcome as 'approved' | 'rejected', actor, args.reason, args.scope === 'subtree' ? 'subtree' : 'path'); return `${r.id}: ${r.status} (${r.path}${r.scope === 'subtree' ? ` and everything in ${dirname(r.path)}` : ''})` } catch (error) { return error instanceof Error ? error.message : String(error) } },
    }))
    return list
  }


  /**
   * The three tools a write refusal names, on every step of a project run whatever it declared. The workspace guard
   * refuses a write by telling the persona to ask; a refusal pointing at a tool the persona cannot see is a dead end,
   * and being able to ask was the whole reason for refusing rather than silently filing the write elsewhere.
   */
  escalationTools(run: ProcessRun, actor: string, stepRunId?: string): ToolDefinition[] {
    const self = this
    const projectId = run.project_id ?? (run.run_context.project_id as string | undefined)
    const list: ToolDefinition[] = []
    if (!projectId) return list
    list.push(defineTool({
      name: 'companai_request_write',
      description: 'Ask a person for permission to write one path outside the project folder. Only for a path that is genuinely the right place for the work: the project folder is where your work belongs, and most writes that land outside it are mistakes about where you are. The answer takes as long as a person takes — file it and carry on with other work, never wait for it.',
      parameters: {
        path: { type: 'string', required: true, description: 'The exact path you want to write, absolute or relative to the project folder.' },
        why: { type: 'string', required: true, description: 'What you will write there and why the work needs it outside the project folder.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        if (!projectId) return 'this run has no project'
        try {
          const rec = self.askForWrite({ project_id: projectId, actor, path: args.path, why: args.why, run_id: run.id, ...(stepRunId ? { step_run_id: stepRunId } : {}) })
          return `${rec.id}: a person has been asked for ${rec.path}. Carry on with other work; retry the write once it is approved.`
        } catch (error) { return error instanceof Error ? error.message : String(error) }
      },
    }))
    list.push(defineTool({
      name: 'companai_appeal_write',
      description: 'Ask again about a write outside the project folder that a person refused, saying what has changed since. Only after a refusal, only once per refusal, and never to repeat the same argument — a refusal you cannot answer is an answer. The request goes back to a person; carry on with other work meanwhile.',
      parameters: {
        path: { type: 'string', required: true, description: 'The path that was refused, as you asked for it.' },
        what_changed: { type: 'string', required: true, description: 'What is different now from when it was refused: what you learned, what the refusal did not know, or what you will write instead.' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        if (!projectId) return 'this run has no project'
        try {
          const rec = self.appealWrite({ project_id: projectId, actor, path: args.path, reasoning: args.what_changed, run_id: run.id, ...(stepRunId ? { step_run_id: stepRunId } : {}) })
          return `${rec.id}: asked again, with what you say has changed. A person decides it; carry on with other work.`
        } catch (error) { return error instanceof Error ? error.message : String(error) }
      },
    }))
    list.push(defineTool({
      name: 'companai_propose_protection',
      description: 'Propose that a folder of this project become protected, or that a protected one be released. A jury judges it, and silence decides nothing.',
      parameters: { path: { type: 'string', required: true }, action: { type: 'string', enum: ['protect', 'release'], required: true }, reason: { type: 'string', required: true }, jury: { type: 'array', items: { type: 'string' }, description: 'Roles that should judge entry to the folder.' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        if (!projectId) return 'this run has no project'
        try { const r = self.proposeProtection({ project_id: projectId, actor, path: args.path, action: args.action as 'protect' | 'release', reason: args.reason, ...(Array.isArray(args.jury) ? { jury: args.jury as string[] } : {}) }); return `${r.id}: proposed; a jury decides it` } catch (error) { return error instanceof Error ? error.message : String(error) }
      },
    }))
    return list
  }

  /** Listing for the console: top-level entries of the project folder. */
  tree(projectId: string, depth = 2): { path: string; dir: boolean }[] {
    const root = this.rootFor(projectId)
    if (!existsSync(root)) return []
    const out: { path: string; dir: boolean }[] = []
    const walk = (dir: string, d: number) => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name === '.git') continue
        const rel = relative(root, join(dir, e.name))
        out.push({ path: rel + (e.isDirectory() ? '/' : ''), dir: e.isDirectory() })
        if (e.isDirectory() && d < depth) walk(join(dir, e.name), d + 1)
      }
    }
    walk(root, 1)
    return out
  }
}

const GITIGNORE = `# data and large outputs are not committed (see the version-control guideline)\nData/raw/\nData/derived/\nResults/**/*.mp4\nResults/**/*.zip\n*.log\n.DS_Store\nnode_modules/\n__pycache__/\n.venv/\n`

const WRITE_VERBS = new Set(['cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'tee', 'install', 'rsync', 'ln', 'chmod', 'chown', 'chgrp', 'truncate', 'dd', 'unzip', 'shred', 'mkfifo', 'mknod', 'patch'])
const IGNORED_PREFIXES = ['/dev/', '/proc/', '/sys/', '/tmp/', '/usr/', '/bin/', '/sbin/', '/lib/', '/etc/', '/opt/', '/var/tmp/', '/run/']

/** One lexed piece of a shell command: a word as the shell would pass it, or the operator that ended it. */
export type ShellToken = { kind: 'word'; value: string; tilde: boolean } | { kind: 'op'; op: string }

const SHELL_OPS = ['||', '&&', '>>', '<<', '|', '&', ';', '>', '<', '\n']
const SEGMENT_OPS = new Set(['||', '&&', '|', '&', ';', '\n'])
const ARGUMENTS_MAX = 2000
/** How many refused calls are remembered for an ask that may follow. Paths are persona-chosen, so this is a cache, not a record. */
const REFUSED_CALLS_KEPT = 200
/** The process a `Write claim` is a run of. Its gate is where the folder's jury judges the stated intent. */
export const WRITE_CLAIM_PROCESS = 'write-claim'
/** The process a `Protection proposal` is a run of: protecting a folder, and letting one go.  */
export const PROTECTION_PROCESS = 'directory-protection'
/** Run states in which a claim is over. Anything else means a jury still has it, whatever stage the run is in. */
const SETTLED_RUN_STATES = new Set(['completed', 'failed', 'blocked_budget', 'blocked_usage', 'interrupted', 'aborted'])
/** The job that writes one explanation, so pressing "Ask why" is a request to the company, not a wait on a socket. */
export const EXPLAIN_JOB = 'workspace/explain-write'
/**
 * After this long with no answer and no error, an ask is over whatever the process that started it believed.
 *
 * Longer than one explanation can possibly take, so it never offers "Ask again" over a call still running: two JSON
 * attempts, each walking up to three Candidates, each bounded by the 120 s direct-call timeout, is twelve minutes.
 * Shorter than forever, because a process that died mid-call leaves an ask nothing will ever finish or fail.
 */
const EXPLAIN_STALE_MS = 15 * 60_000
const CHAT_MAX_TOKENS = 600
const CHAT_CONTEXT_TURNS = 20

const EXPLAIN_TASK = `A write you made is held outside the project folder and waits for a person, and you gave no reason for it. Write two things about it, each at most two sentences.
"what": what this write does, from the file's side — which path, what lands there, what changes as a result. Someone who knows nothing about your step must be able to read it.
"why": what in the work you are doing right now made that necessary, from the step's side.
Do not name your step in "what" and do not describe the file in "why": if both sentences say the same thing, you have answered only one of them.`

const CHAT_TASK = `A person is asking you about a write, or about a claim to write into a guarded folder. Answer plainly and briefly, from what you know of the work. If you do not know something, say so rather than inventing it. This conversation is not part of your step: nothing you say here continues the work.`

/**
 * Split a shell command into words and the operators between them, honouring single quotes, double quotes and
 * backslash escapes. A quoted space stays inside its word. Splitting on whitespace first and stripping quotes after
 * is what read a project folder with a space in its name as two paths, held the first of them — the folder's own
 * parent — and then handed that parent out as an approved prefix.
 */
export function lexShell(command: string): ShellToken[] {
  const out: ShellToken[] = []
  let buf = '', started = false, tilde = false
  const flush = () => { if (started) out.push({ kind: 'word', value: buf, tilde }); buf = ''; started = false; tilde = false }
  const add = (text: string) => { started = true; buf += text }
  let i = 0
  while (i < command.length) {
    const c = command[i]!
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      add(end < 0 ? command.slice(i + 1) : command.slice(i + 1, end))
      i = end < 0 ? command.length : end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1, text = ''
      while (j < command.length && command[j] !== '"') {
        if (command[j] === '\\' && j + 1 < command.length && ['"', '\\', '$', '`'].includes(command[j + 1]!)) { text += command[j + 1]; j += 2; continue }
        text += command[j]; j++
      }
      add(text); i = j + 1
      continue
    }
    if (c === '\\') { const n = command[i + 1]; if (n === undefined) { add('\\'); i++ } else { add(n); i += 2 } continue }
    if (c === ' ' || c === '\t' || c === '\r') { flush(); i++; continue }
    const op = SHELL_OPS.find(o => command.startsWith(o, i))
    if (op) { flush(); out.push({ kind: 'op', op }); i += op.length; continue }
    if (!started && c === '~') tilde = true
    add(c); i++
  }
  flush()
  return out
}

/** `~` and `~/x` become the home folder, and only unquoted, as the shell does it. `$VAR` and globs are left alone. */
function expandTilde(t: Extract<ShellToken, { kind: 'word' }>): string {
  if (!t.tilde) return t.value
  if (t.value === '~') return homedir()
  return t.value.startsWith('~/') ? homedir() + t.value.slice(1) : t.value
}

/**
 * Paths a shell command may write to. Reads are free everywhere (that is the design; the process sandbox stops stray writes
 * anyway), so only write intent is extracted: redirections (`>`, `>>`), `tee`, file-changing verbs (cp, mv, rm, mkdir, touch, …)
 * with their absolute-path arguments, in-place editors (`sed -i`, `perl -i`), `tar -x … -C dir`, `git clone/init dir`.
 * Tokens that merely start with a slash but are regexes or awk programs (`/^-`, `/{f=0}`) are not paths and are ignored.
 * What a language runtime does with a file is out of reach here: the sandbox is the stop, this is the explanation.
 */
export function bashWriteTargets(command: string): string[] {
  const out = new Set<string>()
  const pathLike = (tok: string) => /^\/[\w.~@%+-][\w.~@%+\/ -]*$/.test(tok) && !IGNORED_PREFIXES.some(p => tok.startsWith(p))
  // Where the position already says "this is what gets written" — a redirection target, an argument of a
  // file-changing verb — a relative path counts too. Personas work from the project root and write `Data/raw/x.csv`,
  // not its absolute spelling, so absolute-only extraction saw none of it. Guessing wrong here is cheap: a token that
  // is not really a path resolves to somewhere inside the project, which is allowed anyway.
  const targetLike = (tok: string) => pathLike(tok) || (!tok.startsWith('-') && !tok.includes('://') && !/[*?]/.test(tok) && !tok.startsWith('/') && /^[\w.~][\w.~@%+\/ -]*$/.test(tok))
  const toks = lexShell(command).map(t => t.kind === 'word' ? { kind: 'word' as const, value: expandTilde(t), tilde: t.tilde } : t)
  // Redirections anywhere in the command: `> file`, `>> file`, and `>&` forms whose target is a descriptor, not a path.
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!
    if (t.kind !== 'op' || (t.op !== '>' && t.op !== '>>')) continue
    let j = i + 1
    while (toks[j]?.kind === 'op' && (toks[j] as { op: string }).op === '&') j++
    const target = toks[j]
    if (target?.kind === 'word' && targetLike(target.value)) out.add(target.value)
  }
  // Per pipeline segment: the verb decides whether its path arguments are write targets.
  const segments: string[][] = [[]]
  for (const t of toks) {
    if (t.kind === 'op') { if (SEGMENT_OPS.has(t.op)) segments.push([]) ; continue }
    segments.at(-1)!.push(t.value)
  }
  for (const toksSeg of segments) {
    // skip leading env assignments and sudo/nice/time wrappers
    let i = 0
    while (i < toksSeg.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toksSeg[i]!) || ['sudo', 'nice', 'time', 'nohup', 'env', 'xargs'].includes(toksSeg[i]!))) i++
    const verb = (toksSeg[i] ?? '').replace(/^.*\//, '')
    const args = toksSeg.slice(i + 1)
    const paths = args.filter(pathLike)
    if (WRITE_VERBS.has(verb)) for (const p of args.filter(targetLike)) out.add(p)
    // `sed -i` keeps the absolute-only rule for its arguments because its script (`s/a/b/`) reads as a relative path;
    // the file it edits is whatever comes last, and that one is taken relatively too.
    else if ((verb === 'sed' || verb === 'perl') && args.some(x => /^-[a-zA-Z]*i/.test(x))) { for (const p of paths) out.add(p); const last = args.at(-1); if (last && !paths.length && targetLike(last)) out.add(last) }
    else if (verb === 'tar' && args.some(x => /^-?[a-zA-Z]*x/.test(x))) { const c = args.findIndex(x => x === '-C' || x === '--directory'); const dir = c >= 0 ? args[c + 1] : undefined; if (dir && targetLike(dir)) out.add(dir); else out.add('.') }
    else if (verb === 'git' && ['clone', 'init', 'worktree'].includes(args[0] ?? '')) for (const p of args.slice(1).filter(targetLike)) out.add(p)
    else if (verb === 'python' || verb === 'python3' || verb === 'node') { /* scripts may write anywhere; the sandbox is the stop, not this guard */ }
  }
  out.delete('.')
  return [...out]
}

/** The tool call as it was made, bounded: what a persona is asked to explain, and what a human reads before deciding. */
export function describeArguments(args: unknown): string {
  if (args === undefined || args === null) return ''
  try {
    const a = args as Record<string, unknown>
    if (typeof a.command === 'string' && typeof a.path !== 'string') return a.command.slice(0, ARGUMENTS_MAX)
    return JSON.stringify(a, (_k, v) => typeof v === 'string' && v.length > ARGUMENTS_MAX ? `${v.slice(0, ARGUMENTS_MAX)}…` : v).slice(0, ARGUMENTS_MAX)
  } catch { return '' }
}
