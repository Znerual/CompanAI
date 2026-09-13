/**
 * Workspace — the project folder (`<projectsDir>/<project-id>--<slug>/`), its layout per the
 * `project-folder-structure` guideline, version control, the artefact mirror, and the write gate.
 *
 * Step agents get the harness file tools with the project root as cwd (their personal workspace is a folder in it). A write outside the project folder is
 * not refused outright: it is held as a `WriteRequest` (audited), management approves or rejects it (tool or console),
 * and an approved path prefix is allowed from then on.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition, type ToolGuard } from '@deepseek-ai/dsh-tools'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { newId, type Artefact, type ProcessRun } from '@companai/domain'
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
    // sandbox or held for management, and the stage could only work through the plugin tools.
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

  requestWrite(input: { project_id: string; actor: string; tool: string; path: string; reason?: string; arguments?: string; run_id?: string; step_run_id?: string }): WriteRequest {
    const existing = this.store.writeRequests.list({ project_id: input.project_id, status: 'pending', actor: input.actor }).find(r => r.path === input.path)
    if (existing) return existing
    const now = Date.now()
    const rec = this.store.writeRequests.put({ id: newId('job').replace('job_', 'wrq_'), project_id: input.project_id, actor: input.actor, tool: input.tool, path: input.path, reason: input.reason ?? '', scope: 'path', arguments: (input.arguments ?? '').slice(0, ARGUMENTS_MAX), chat: [], status: 'pending', created_at: now, updated_at: now, ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}) })
    this.core.record('workspace/write-held', input.actor, { request_id: rec.id, project_id: rec.project_id, tool: rec.tool, path: rec.path, reason: rec.reason, run_id: rec.run_id ?? null, step_run_id: rec.step_run_id ?? null }, { kind: 'project', id: rec.project_id })
    return rec
  }
  decideWrite(id: string, outcome: 'approved' | 'rejected', by: string, reason: string, scope: 'path' | 'subtree' = 'path'): WriteRequest {
    const rec = this.store.writeRequests.require(id)
    if (rec.status !== 'pending') throw new ProcessError(`write request ${id} is ${rec.status}`, 'ALREADY_DECIDED')
    const role = by.split(':')[0]!
    if (role !== 'human' && !this.core.specialists.hasCapability(role, 'approve_writes')) throw new ProcessError(`${by} may not approve writes outside the project; ${this.core.specialists.rolesWith('approve_writes').join('/') || 'nobody'} decides`, 'NOT_AUTHORIZED')
    const next = this.store.writeRequests.put({ ...rec, status: outcome, scope, decided_by: by, decision_reason: reason, updated_at: Date.now() })
    this.core.record(outcome === 'approved' ? 'workspace/write-approved' : 'workspace/write-rejected', by, { request_id: rec.id, project_id: rec.project_id, path: rec.path, scope, actor: rec.actor, reason }, { kind: 'project', id: rec.project_id })
    return next
  }

  /** Harness tool guard for a step agent: write/edit outside the project folder are held for management. */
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
      const outside = targets(exec.name, exec.arguments).filter(t => !self.isInside(root, t) && !self.isInside(input.cwd, t) && !self.isApproved(input.project_id, t))
      if (!outside.length) return undefined
      const args = describeArguments(exec.arguments)
      const reqs = outside.map(path => self.requestWrite({ project_id: input.project_id, actor: input.actor, tool: exec.name, path, arguments: args, ...(input.run_id ? { run_id: input.run_id } : {}), ...(input.step_run_id ? { step_run_id: input.step_run_id } : {}) }))
      return `${exec.name} targets a path outside the project folder (${root}${sep}): ${outside.join(', ')}. Held for management approval (${reqs.map(r => r.id).join(', ')}); keep working inside the project and retry later if approved.`
    }
  }

  /** Tools for stages that shape the workspace (project-start) and for management to decide held writes. */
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
  const toks = lexShell(command).map(t => t.kind === 'word' ? { kind: 'word' as const, value: expandTilde(t), tilde: t.tilde } : t)
  // Redirections anywhere in the command: `> file`, `>> file`, and `>&` forms whose target is a descriptor, not a path.
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!
    if (t.kind !== 'op' || (t.op !== '>' && t.op !== '>>')) continue
    let j = i + 1
    while (toks[j]?.kind === 'op' && (toks[j] as { op: string }).op === '&') j++
    const target = toks[j]
    if (target?.kind === 'word' && pathLike(target.value)) out.add(target.value)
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
    if (WRITE_VERBS.has(verb)) for (const p of paths) out.add(p)
    else if ((verb === 'sed' || verb === 'perl') && args.some(x => /^-[a-zA-Z]*i/.test(x))) for (const p of paths) out.add(p)
    else if (verb === 'tar' && args.some(x => /^-?[a-zA-Z]*x/.test(x))) { const c = args.findIndex(x => x === '-C' || x === '--directory'); const dir = c >= 0 ? args[c + 1] : undefined; if (dir && pathLike(dir)) out.add(dir); else out.add('.') }
    else if (verb === 'git' && ['clone', 'init', 'worktree'].includes(args[0] ?? '')) for (const p of paths) out.add(p)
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
