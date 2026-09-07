/**
 * Catalogue — what the company already has: repositories, publications, documents, datasets, notes.
 *
 * Two halves. The scanner is deterministic code: it walks the roots a Leitprojekt's charter allows, recognises repos
 * (`.git`), publications (PDF), documents (md/tex/docx/pptx/…), datasets (directories full of data files) and notes,
 * records facts (git remote, last commit, languages, pdf title, page count, first page / first lines as excerpt) and a
 * change hash, and never descends into build output, caches or huge data trees. The librarian persona does the part that
 * needs judgement: summaries, tags, related projects — with `companai_catalogue_annotate` — and renders the human index.
 * Every persona and meeting participant can ask the catalogue (`companai_catalogue_search`) before starting from scratch.
 *
 * Reads only. The one write is `Library/INDEX.md` inside the Leitprojekt folder. Sensitive folders (contracts, invoices,
 * staff, recovery codes, licences) are catalogued by name only: no excerpt is extracted from them.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, type Dirent } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ProcessRun, Project, Step } from '@companai/domain'
import type { CatalogueEntry, CatalogueKind } from '@companai/store'
import type { Companai } from './core.ts'
import { ProcessError } from './engine.ts'

export interface ScanOptions {
  /** How deep below a root the walker looks for things (a repo found at depth 2 is not descended into). Default 4. */
  maxDepth?: number
  /** Directories with more direct children than this are recorded as one dataset entry and not descended into. Default 1500 (a year of daily notes is walked; a cache of thousands is not). */
  wideDirLimit?: number
  /** Stop after this many entries. Default 5000. */
  maxEntries?: number
  /** Directory names never descended into (build output, caches, package folders). */
  skipDirs?: string[]
  /** Path fragments (case-insensitive) whose contents are catalogued by name only, without excerpt. */
  noExcerpt?: string[]
  /** Wall-clock budget in ms. Default 240 s. */
  timeBudgetMs?: number
}

export interface ScanReport {
  roots: string[]
  started_at: number
  duration_ms: number
  visited_dirs: number
  entries: number
  created: number
  changed: number
  unchanged: number
  removed: number
  by_kind: Record<string, number>
  /** root → kind → count, so a report can say what lives where without guessing. */
  by_root: Record<string, Record<string, number>>
  skipped_wide: string[]
  truncated: boolean
  errors: string[]
}

const DEFAULT_SKIP = ['.git', 'node_modules', '.venv', 'venv', 'env', '__pycache__', '.cache', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', 'dist', 'build', 'target', 'out', 'site-packages', '.idea', '.vscode', '.ipynb_checkpoints', 'mlruns', 'wandb', 'checkpoints', 'ckpt', '.Trash', '.stfolder', '.stversions', 'lost+found', 'dsh_home', '.pnpm-store', 'Recovery']
/**
 * Path fragments (lower-case) that mark an entry as sensitive: contracts, invoices, staff, licences, recovery codes, career,
 * private life, taxes, insurance, health, applications. Sensitive entries are catalogued by name and folder only — no
 * excerpt is extracted, the librarian's summary stays inside the librarian's tools, search and the index show name and
 * path only. Judged at read time from the path, so it also covers entries scanned before a fragment was added.
 */
const DEFAULT_NO_EXCERPT = ['verträge', 'vertraege', 'vertrag', 'contracts', 'rechnungen', 'invoices', 'mitarbeiter', 'staff', '/hr/', 'lizenzen', 'licenses', 'licences', 'recovery', 'karriere', 'career', '/cv/', 'lebenslauf', 'bewerbung', 'zeugnis', 'gehalt', 'salary', 'password', 'passwort', 'kdbx', 'privat', 'private', 'persönlich', 'persoenlich', 'personal/', 'steuer', 'taxes', 'finanzamt', 'versicherung', 'insurance', 'bank', 'konto', 'arzt', 'medical', 'gesundheit', 'health', 'ausweis', 'passport', 'reisepass']
const SENSITIVE_HINT = 'contracts, invoices, staff, licences, recovery, career, private, taxes, insurance, health'
/** Is this entry sensitive by the built-in rules? Code repositories are judged by their README, not by the folder they sit in. */
export function sensitivePath(path: string, kind?: CatalogueKind, extra: string[] = []): boolean {
  if (kind === 'repo') return false
  const p = path.toLowerCase()
  return [...DEFAULT_NO_EXCERPT, ...extra.map(s => s.toLowerCase())].some(n => p.includes(n))
}
const PUBLICATION_EXT = new Set(['.pdf'])
const DOCUMENT_EXT = new Set(['.md', '.tex', '.txt', '.rst', '.docx', '.doc', '.odt', '.pptx', '.ppt', '.odp', '.xlsx', '.ods', '.ipynb', '.bib', '.org'])
const DATA_EXT = new Set(['.csv', '.tsv', '.parquet', '.npz', '.npy', '.h5', '.hdf5', '.pkl', '.pickle', '.pt', '.pth', '.onnx', '.safetensors', '.ckpt', '.bin', '.tfrecord', '.arrow', '.feather', '.zarr', '.nc', '.mat', '.wav', '.mp4', '.mkv', '.avi', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.bmp', '.exr', '.dcm', '.nii', '.gz', '.zip', '.tar', '.7z', '.json', '.jsonl', '.xml', '.yaml', '.yml'])
const CODE_EXT: Record<string, string> = { '.py': 'Python', '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.mjs': 'JavaScript', '.jsx': 'JavaScript', '.rs': 'Rust', '.go': 'Go', '.c': 'C', '.h': 'C', '.cc': 'C++', '.cpp': 'C++', '.hpp': 'C++', '.cu': 'CUDA', '.java': 'Java', '.kt': 'Kotlin', '.swift': 'Swift', '.m': 'MATLAB/ObjC', '.jl': 'Julia', '.r': 'R', '.R': 'R', '.sh': 'Shell', '.bash': 'Shell', '.sql': 'SQL', '.scala': 'Scala', '.lua': 'Lua', '.rb': 'Ruby', '.php': 'PHP', '.cs': 'C#', '.dart': 'Dart', '.zig': 'Zig', '.html': 'HTML', '.css': 'CSS', '.scss': 'CSS', '.vue': 'Vue', '.svelte': 'Svelte', '.tex': 'LaTeX', '.ipynb': 'Notebook', '.yaml': 'YAML', '.yml': 'YAML', '.toml': 'TOML', '.dockerfile': 'Docker' }

export class Catalogue {
  constructor(private readonly core: Companai) {}
  private get store() { return this.core.store }

  /** Charter roots of a Leitprojekt, resolved; a scan may only touch these. */
  rootsFor(projectId: string): string[] {
    const p = this.store.projects.get(projectId)
    if (!p) throw new ProcessError(`project ${projectId} not found`, 'NOT_FOUND')
    if (p.kind !== 'leit') throw new ProcessError(`project ${projectId} is not a Leitprojekt; only a Leitprojekt charter names roots to survey`, 'BAD_STATE')
    return (p.charter?.roots ?? []).map(r => resolve(expandHome(r)))
  }

  /**
   * Walk the requested roots (all charter roots when none given; anything outside the charter is refused), upsert what is
   * found, drop entries under the scanned roots that are gone from disk. Synchronous on purpose: it is bounded by depth,
   * width and time, and runs in a worker step or an API call, not on the event loop of a live conversation.
   */
  scan(projectId: string, actor: string, roots?: string[], opts: ScanOptions = {}): ScanReport {
    const allowed = this.rootsFor(projectId)
    const wanted = roots?.length ? roots.map(r => resolve(expandHome(r))) : allowed
    for (const r of wanted) if (!allowed.some(a => r === a || r.startsWith(a + sep))) throw new ProcessError(`${r} is outside the charter roots of ${projectId} (${allowed.join(', ') || 'none'}); ask the human to extend the charter`, 'FORBIDDEN')
    const maxDepth = opts.maxDepth ?? 4
    const wideLimit = opts.wideDirLimit ?? 1500
    const maxEntries = opts.maxEntries ?? 5000
    const skip = new Set([...DEFAULT_SKIP, ...(opts.skipDirs ?? [])])
    const noExcerpt = opts.noExcerpt ?? []
    const deadline = Date.now() + (opts.timeBudgetMs ?? 240_000)
    const report: ScanReport = { roots: wanted, started_at: Date.now(), duration_ms: 0, visited_dirs: 0, entries: 0, created: 0, changed: 0, unchanged: 0, removed: 0, by_kind: {}, by_root: {}, skipped_wide: [], truncated: false, errors: [] }
    const seenPaths = new Set<string>()
    const put = (e: Omit<CatalogueEntry, 'id' | 'indexed_at'>) => {
      if (report.entries >= maxEntries) { report.truncated = true; return }
      const r = this.store.catalogue.upsert(e)
      seenPaths.add(e.path)
      report.entries++
      report.by_kind[e.kind] = (report.by_kind[e.kind] ?? 0) + 1
      const br = (report.by_root[e.root ?? ''] ??= {})
      br[e.kind] = (br[e.kind] ?? 0) + 1
      if (r.created) report.created++; else if (r.changed) report.changed++; else report.unchanged++
    }
    const excerptAllowed = (p: string, kind?: CatalogueKind) => !sensitivePath(p, kind, noExcerpt)

    const walk = (dir: string, root: string, depth: number) => {
      if (Date.now() > deadline) { report.truncated = true; return }
      if (report.entries >= maxEntries) { report.truncated = true; return }
      let children: Dirent[]
      try { children = readdirSync(dir, { withFileTypes: true }) } catch (e) { report.errors.push(`${dir}: ${(e as Error).message}`); return }
      report.visited_dirs++
      if (children.length > wideLimit) { report.skipped_wide.push(dir); put(this.datasetEntry(dir, root, children, projectId)); return }
      const files = children.filter(c => c.isFile())
      const dirs = children.filter(c => c.isDirectory() && !c.isSymbolicLink())
      // A directory whose files are mostly data is a dataset, not a pile of documents.
      const dataFiles = files.filter(f => DATA_EXT.has(extname(f.name).toLowerCase()))
      if (files.length >= 12 && dataFiles.length / files.length >= 0.7 && !children.some(c => c.name === '.git')) { put(this.datasetEntry(dir, root, children, projectId)); return }
      for (const f of files) {
        const ext = extname(f.name).toLowerCase()
        const full = join(dir, f.name)
        if (f.name.startsWith('.')) continue
        if (PUBLICATION_EXT.has(ext)) put(this.publicationEntry(full, root, projectId, excerptAllowed(full)))
        else if (DOCUMENT_EXT.has(ext) && !(depth === 0 && f.name.toLowerCase() === 'readme.md')) put(this.documentEntry(full, root, projectId, excerptAllowed(full)))
      }
      for (const d of dirs) {
        const full = join(dir, d.name)
        if (skip.has(d.name) || d.name.startsWith('.')) continue
        if (existsSync(join(full, '.git'))) { put(this.repoEntry(full, root, projectId, excerptAllowed(full, 'repo'))); continue }
        if (depth + 1 < maxDepth) walk(full, root, depth + 1)
      }
    }
    for (const root of wanted) {
      if (!existsSync(root)) { report.errors.push(`${root}: does not exist`); continue }
      if (existsSync(join(root, '.git'))) { put(this.repoEntry(root, root, projectId, excerptAllowed(root, 'repo'))); continue }
      walk(root, root, 0)
    }
    // Entries under the scanned roots that a complete scan did not produce again: gone from disk, or classified differently
    // now (a folder that was one dataset entry and is walked file by file today). A truncated scan removes nothing.
    if (!report.truncated) for (const root of wanted) for (const e of this.store.catalogue.stale(root, report.started_at)) if (!seenPaths.has(e.path)) { this.store.catalogue.remove(e.id); report.removed++ }
    report.duration_ms = Date.now() - report.started_at
    this.core.record('catalogue/scanned', actor, { project_id: projectId, ...report, skipped_wide: report.skipped_wide.slice(0, 50), errors: report.errors.slice(0, 50) }, { kind: 'project', id: projectId })
    return report
  }

  private repoEntry(dir: string, root: string, projectId: string, excerpt: boolean): Omit<CatalogueEntry, 'id' | 'indexed_at'> {
    const git = (args: string[]) => { try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' } }
    const head = git(['rev-parse', 'HEAD'])
    const last = git(['log', '-1', '--format=%ct|%an|%s'])
    const [ct, author, subject] = last.split('|')
    const remote = git(['remote', 'get-url', 'origin'])
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
    const commits = Number(git(['rev-list', '--count', 'HEAD']) || 0)
    const langs = this.languages(dir)
    const readme = readdirSafe(dir).find(n => /^readme(\.(md|rst|txt))?$/i.test(n))
    const readmeText = readme ? readHead(join(dir, readme), 3000) : ''
    const title = readmeText.match(/^#\s+(.+)$/m)?.[1]?.trim() || basename(dir)
    const st = statSafe(dir)
    return {
      path: dir, kind: 'repo', project_id: projectId, root, title, summary: '', tags: [], related_projects: [],
      meta: { remote, branch, head, commits, last_commit_at: ct ? Number(ct) * 1000 : null, last_author: author ?? '', last_subject: subject ?? '', languages: langs, readme: readme ?? null },
      excerpt: excerpt ? readmeText : '', hash: head || `${st?.mtimeMs ?? 0}`, size_bytes: 0, mtime: st?.mtimeMs ?? 0,
    }
  }

  private publicationEntry(file: string, root: string, projectId: string, excerpt: boolean): Omit<CatalogueEntry, 'id' | 'indexed_at'> {
    const st = statSafe(file)
    const meta: Record<string, unknown> = {}
    let text = ''
    if (excerpt) {
      try {
        const info = execFileSync('pdfinfo', [file], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] })
        for (const line of info.split('\n')) { const m = line.match(/^(Title|Author|Pages|CreationDate|Subject):\s*(.+)$/); if (m) meta[m[1]!.toLowerCase()] = m[2]!.trim() }
      } catch { /* not a readable pdf or pdfinfo missing */ }
      try { text = execFileSync('pdftotext', ['-l', '1', '-layout', file, '-'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\s+\n/g, '\n').trim().slice(0, 2500) } catch { /* no text layer */ }
    }
    const pdfTitle = typeof meta.title === 'string' && meta.title.length > 3 && !/^(untitled|microsoft word|document)/i.test(meta.title) ? meta.title : ''
    const title = pdfTitle || basename(file, extname(file)).replace(/[_]+/g, ' ')
    // A PDF is a publication when its first page reads like a paper or it sits in a publications folder; invoices, certificates,
    // contracts and slide decks are documents. Sensitive folders (no excerpt) never become publications.
    const paperish = /\b(abstract|references|doi:|doi\.org|arxiv|proceedings|journal|conference|ieee|acm|springer|elsevier|keywords|et al\.)\b/i.test(text)
    const folderish = /(publication|papers?|preprint|proceedings|journal|conference|review|submission|camera[- ]ready)/i.test(file)
    const kind: CatalogueKind = excerpt && (paperish || folderish) ? 'publication' : 'document'
    return { path: file, kind, project_id: projectId, root, title, summary: '', tags: [], related_projects: [], meta: { ...meta, ext: '.pdf', folder: basename(dirname(file)) }, excerpt: text, hash: `${st?.size ?? 0}:${Math.floor(st?.mtimeMs ?? 0)}`, size_bytes: st?.size ?? 0, mtime: st?.mtimeMs ?? 0 }
  }

  private documentEntry(file: string, root: string, projectId: string, excerpt: boolean): Omit<CatalogueEntry, 'id' | 'indexed_at'> {
    const st = statSafe(file)
    const ext = extname(file).toLowerCase()
    const textual = ['.md', '.tex', '.txt', '.rst', '.bib', '.org'].includes(ext)
    const text = excerpt && textual ? readHead(file, 2000) : ''
    const heading = text.match(/^#\s+(.+)$/m)?.[1] ?? text.match(/\\title\{([^}]+)\}/)?.[1]
    const isNote = /\/Notizen\//.test(file) || /^\d{8}[a-z]?\.md$/.test(basename(file))
    return { path: file, kind: isNote ? 'note' : 'document', project_id: projectId, root, title: heading?.trim() || basename(file, ext).replace(/[_]+/g, ' '), summary: '', tags: [], related_projects: [], meta: { ext, folder: basename(dirname(file)) }, excerpt: text, hash: `${st?.size ?? 0}:${Math.floor(st?.mtimeMs ?? 0)}`, size_bytes: st?.size ?? 0, mtime: st?.mtimeMs ?? 0 }
  }

  private datasetEntry(dir: string, root: string, children: Dirent[], projectId: string): Omit<CatalogueEntry, 'id' | 'indexed_at'> {
    const exts: Record<string, number> = {}
    let files = 0
    for (const c of children) if (c.isFile()) { files++; const e = extname(c.name).toLowerCase() || '(none)'; exts[e] = (exts[e] ?? 0) + 1 }
    const top = Object.entries(exts).sort((a, b) => b[1] - a[1]).slice(0, 6)
    const st = statSafe(dir)
    const readme = children.find(c => c.isFile() && /^readme/i.test(c.name))
    return { path: dir, kind: 'dataset', project_id: projectId, root, title: basename(dir), summary: '', tags: [], related_projects: [], meta: { files, subdirs: children.length - files, extensions: Object.fromEntries(top) }, excerpt: readme ? readHead(join(dir, readme.name), 1500) : '', hash: `${children.length}:${Math.floor(st?.mtimeMs ?? 0)}`, size_bytes: 0, mtime: st?.mtimeMs ?? 0 }
  }

  /** Language mix of a repo from a shallow file count (depth 3, skips the usual build folders). */
  private languages(dir: string): Record<string, number> {
    const counts: Record<string, number> = {}
    let budget = 4000
    const walk = (d: string, depth: number) => {
      if (depth > 3 || budget <= 0) return
      for (const c of readdirSafe(d, true)) {
        if (budget-- <= 0) return
        if (c.isDirectory()) { if (!DEFAULT_SKIP.includes(c.name) && !c.name.startsWith('.')) walk(join(d, c.name), depth + 1) }
        else { const lang = CODE_EXT[extname(c.name).toLowerCase()]; if (lang) counts[lang] = (counts[lang] ?? 0) + 1 }
      }
    }
    walk(dir, 0)
    return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6))
  }

  /** The human-readable index: grouped by kind, annotated entries first, written to `Library/INDEX.md` of the Leitprojekt. */
  renderIndex(projectId: string): string {
    // Entries from sensitive folders (contracts, invoices, staff, licences, recovery, career) stay in the catalogue but are
    // not listed in the human-readable index; the index says how many were left out.
    const all = this.store.catalogue.list({ project_id: projectId }, 100_000)
    const entries = all.filter(e => !sensitivePath(e.path, e.kind))
    const leftOut = all.length - entries.length
    const stats = this.store.catalogue.stats()
    const groups: Record<CatalogueKind, CatalogueEntry[]> = { repo: [], publication: [], dataset: [], document: [], note: [], other: [] }
    for (const e of entries) groups[e.kind].push(e)
    const label: Record<CatalogueKind, string> = { repo: 'Code repositories', publication: 'Publications', dataset: 'Datasets and result folders', document: 'Documents', note: 'Notes', other: 'Other' }
    const lines = [`# Library index`, '', `${entries.length} entries, ${entries.filter(e => e.annotated_at).length} annotated. Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} from the catalogue of Leitprojekt \`${projectId}\`; the searchable version is the catalogue itself (console: Library).${leftOut ? ` ${leftOut} entries from sensitive folders (${SENSITIVE_HINT}) are catalogued by name only and not listed here.` : ''}`, '']
    for (const kind of Object.keys(groups) as CatalogueKind[]) {
      const list = groups[kind]
      if (!list.length) continue
      lines.push(`## ${label[kind]} (${list.length})`, '')
      const sorted = [...list].sort((a, b) => Number(Boolean(b.annotated_at)) - Number(Boolean(a.annotated_at)) || a.title.localeCompare(b.title))
      if (kind === 'note' || (kind === 'document' && list.length > 150)) {
        // Notes and big document piles: folder-level roll-up plus the annotated ones.
        const byFolder = new Map<string, number>()
        for (const e of list) { const f = dirname(e.path); byFolder.set(f, (byFolder.get(f) ?? 0) + 1) }
        lines.push(...[...byFolder.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([f, n]) => `- \`${f}\`: ${n} files`), '')
        const ann = sorted.filter(e => e.annotated_at)
        if (ann.length) { lines.push(`Annotated:`, '', ...ann.map(e => entryLine(e)), '') }
        continue
      }
      lines.push(...sorted.map(e => entryLine(e)), '')
    }
    lines.push('---', '', `Roots: ${Object.entries(stats.by_root).map(([r, n]) => `\`${r}\` (${n})`).join(', ')}.`)
    return lines.join('\n')
  }

  writeIndex(projectId: string, actor: string): { path: string; bytes: number } {
    const root = this.core.workspace.rootFor(projectId)
    if (!existsSync(join(root, '.git'))) this.core.workspace.init(projectId, actor)
    const dir = join(root, 'Library')
    mkdirSync(dir, { recursive: true })
    const md = this.renderIndex(projectId)
    const path = join(dir, 'INDEX.md')
    writeFileSync(path, md)
    this.core.record('catalogue/index-written', actor, { project_id: projectId, path, bytes: md.length }, { kind: 'project', id: projectId })
    return { path, bytes: md.length }
  }

  /**
   * Step check for the engine: a step whose description asks for annotation is not done while repositories, publications or
   * datasets of the Leitprojekt lack a summary (documents and notes are rolled up by folder and may stay unannotated).
   */
  unfinished(run: ProcessRun, step: Step): string | undefined {
    if (!run.project_id || !/companai_catalogue_annotate/.test(step.description ?? '')) return undefined
    const kinds = (['repo', 'publication', 'dataset'] as CatalogueKind[]).filter(k => new RegExp(`kind=${k}`).test(step.description ?? '') || !/kind=/.test(step.description ?? ''))
    const left = kinds.map(k => ({ k, n: this.store.catalogue.count({ project_id: run.project_id!, kind: k, annotated: false }) })).filter(x => x.n > 0)
    if (!left.length) return undefined
    return `${left.map(x => `${x.n} ${x.k === 'repo' ? 'repositories' : x.k === 'publication' ? 'publications' : 'datasets'}`).join(', ')} still lack a summary. Call companai_catalogue_list with annotated=false and kind=${left[0]!.k} (limit 20), annotate them with companai_catalogue_annotate, repeat until the tool reports none left.`
  }

  async search(query: string, filter: { kind?: CatalogueKind; project_id?: string } = {}, topK = 10) {
    const emb = await this.core.embeddings.embed(query).catch(() => undefined)
    return this.store.catalogue.search(query, emb, filter, topK)
  }

  // -- tools -------------------------------------------------------------------------------------------------------
  /** Read-only lookup, given to every step agent and meeting participant. */
  searchTool(): ToolDefinition {
    const self = this
    return defineTool({
      name: 'companai_catalogue_search',
      description: 'Search the company library: code repositories, publications, documents, datasets and notes we already have (paths, summaries, tags). Ask it before building or writing something that may exist already. Returns up to 10 hits with path and summary.',
      parameters: { query: { type: 'string', required: true, description: 'Topic, method, dataset, venue, file name or author.' }, kind: { type: 'string', enum: ['repo', 'publication', 'document', 'dataset', 'note'], description: 'Restrict to one kind.' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const hits = await self.search(args.query, args.kind ? { kind: args.kind as CatalogueKind } : {})
        if (!hits.length) return self.store.catalogue.count() ? `No catalogue entry matches "${args.query}".` : 'The catalogue is empty; no Leitprojekt has surveyed anything yet.'
        return hits.map(h => sensitivePath(h.entry.path, h.entry.kind)
          ? `- [${h.entry.kind}] ${h.entry.title} — \`${h.entry.path}\`\n  (sensitive folder: catalogued by name only)`
          : `- [${h.entry.kind}] ${h.entry.title} — \`${h.entry.path}\`${h.entry.summary ? `\n  ${h.entry.summary.slice(0, 300)}` : h.entry.excerpt ? `\n  (not yet annotated) ${h.entry.excerpt.replace(/\s+/g, ' ').slice(0, 200)}` : ''}${h.entry.tags.length ? `\n  tags: ${h.entry.tags.join(', ')}` : ''}`).join('\n')
      },
    })
  }

  /** The Leitprojekte that carry a catalogue, biggest first. */
  libraries(): { project: Project; entries: number; annotated: number }[] {
    return this.store.projects.list().filter(p => p.kind === 'leit').map(project => ({ project, entries: this.store.catalogue.count({ project_id: project.id }), annotated: this.store.catalogue.count({ project_id: project.id, annotated: true }) })).filter(x => x.entries > 0).sort((a, b) => b.entries - a.entries)
  }

  /** The rendered library index of a Leitprojekt, for anyone told to "look at the index"; read-only. */
  indexTool(): ToolDefinition {
    const self = this
    return defineTool({
      name: 'companai_library_index',
      description: 'Read the library index of a Leitprojekt: what code, publications, documents, datasets and notes the company has, grouped by kind with one-line summaries (the same INDEX.md the librarian writes). Default: the largest library. Use it when someone refers to "the index" or "what we have"; use companai_catalogue_search for a specific topic.',
      parameters: { project_id: { type: 'string', description: 'Leitprojekt id; omit for the largest library.' }, kind: { type: 'string', enum: ['repo', 'publication', 'document', 'dataset', 'note'], description: 'Only this section.' } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const libs = self.libraries()
        if (!libs.length) return 'No Leitprojekt has surveyed anything yet; the library is empty.'
        const lib = args.project_id ? libs.find(l => l.project.id === args.project_id) : libs[0]
        if (!lib) return `Leitprojekt ${args.project_id} has no catalogue. Libraries: ${libs.map(l => `${l.project.id} (${l.entries} entries)`).join(', ')}.`
        const md = self.renderIndex(lib.project.id)
        const others = libs.filter(l => l !== lib)
        const body = args.kind ? sectionOf(md, args.kind as CatalogueKind) : md
        return `${body}${others.length ? `\n\nOther libraries: ${others.map(l => `${l.project.id} (${l.entries} entries)`).join(', ')}.` : ''}`
      },
    })
  }

  /** The librarian's working set for a Leitprojekt run (tool set `catalogue`). */
  tools(run: ProcessRun, actor: string, onPublished?: (artefactId: string) => void): ToolDefinition[] {
    const self = this
    const projectId = run.project_id
    if (!projectId) return [this.searchTool()]
    return [
      this.searchTool(),
      defineTool({
        name: 'companai_catalogue_scan',
        description: 'Survey the charter roots of this Leitprojekt (or a subset of them) and register everything found in the catalogue: repos, publications, documents, datasets, notes with their facts and an excerpt. Deterministic and bounded (depth 4, wide folders recorded as one dataset). Unchanged entries keep their annotation. Returns the scan report. Run it once per stage, not per folder.',
        parameters: { roots: { type: 'array', items: { type: 'string' }, description: 'Absolute paths inside the charter roots; omit for all charter roots.' }, max_depth: { type: 'number', description: 'Default 4.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          try {
            const r = self.scan(projectId, actor, args.roots, args.max_depth ? { maxDepth: args.max_depth } : {})
            return [`Scanned ${r.roots.join(', ')} in ${(r.duration_ms / 1000).toFixed(1)} s: ${r.entries} entries (${r.created} new, ${r.changed} changed, ${r.unchanged} unchanged, ${r.removed} removed), ${r.visited_dirs} directories visited${r.truncated ? ' — TRUNCATED by the size or time budget' : ''}.`,
              `By kind: ${Object.entries(r.by_kind).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing'}.`,
              `Per root (use these numbers, do not estimate):\n${Object.entries(r.by_root).map(([root, kinds]) => `- ${root}: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}`).join('\n') || '- nothing found'}`,
              r.skipped_wide.length ? `Recorded as single dataset entries because they are wide: ${r.skipped_wide.slice(0, 15).join(', ')}${r.skipped_wide.length > 15 ? ` (+${r.skipped_wide.length - 15})` : ''}.` : '',
              r.errors.length ? `Errors: ${r.errors.slice(0, 10).join('; ')}` : '',
              `Catalogue now: ${JSON.stringify(self.store.catalogue.stats())}. Next: companai_catalogue_list annotated=false to see what needs a summary.`].filter(Boolean).join('\n')
          } catch (e) { return e instanceof Error ? e.message : String(e) }
        },
      }),
      defineTool({
        name: 'companai_catalogue_list',
        description: 'List catalogue entries (id, kind, title, path, facts, excerpt) for annotation or review. Filter by kind, annotated (false = still to summarise), path_prefix; page with limit/offset (default 20).',
        parameters: { kind: { type: 'string', enum: ['repo', 'publication', 'document', 'dataset', 'note', 'other'] }, annotated: { type: 'boolean' }, path_prefix: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' }, with_excerpt: { type: 'boolean', description: 'Include the excerpt (first page / README head); default true.' } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const filter = { project_id: projectId, ...(args.kind ? { kind: args.kind as CatalogueKind } : {}), ...(args.annotated !== undefined ? { annotated: args.annotated } : {}), ...(args.path_prefix ? { path_prefix: expandHome(args.path_prefix) } : {}) }
          const total = self.store.catalogue.count(filter)
          const limit = Math.min(Math.max(1, args.limit ?? 20), 60)
          const list = self.store.catalogue.list(filter, limit, args.offset ?? 0)
          if (!list.length) return `No entries match (${total} total for this filter).`
          const withExcerpt = args.with_excerpt !== false
          return [`${total} entries match; showing ${args.offset ?? 0 + 1}–${(args.offset ?? 0) + list.length}.`, ...list.map(e => {
            const facts = Object.entries(e.meta).filter(([, v]) => v !== null && v !== '' && v !== undefined).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v).slice(0, 80)}`).join(' ')
            return `\n### ${e.id} [${e.kind}] ${e.title}\npath: ${e.path}\n${facts ? `facts: ${facts}\n` : ''}${e.summary ? `summary: ${e.summary}\ntags: ${e.tags.join(', ')}\n` : 'summary: (none yet)\n'}${withExcerpt && e.excerpt ? `excerpt: ${e.excerpt.replace(/\s+/g, ' ').slice(0, 900)}\n` : ''}`
          })].join('\n')
        },
      }),
      defineTool({
        name: 'companai_catalogue_annotate',
        description: 'Write the librarian\'s annotation for catalogue entries: a two-sentence summary of what it is and what it is good for, 3–6 tags (topic, method, venue, year, status), related project ids, optionally a better title. Annotate several entries per call (up to 25).',
        parameters: {
          entries: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, title: { type: 'string' }, summary: { type: 'string', required: true }, tags: { type: 'array', items: { type: 'string' }, required: true }, related_projects: { type: 'array', items: { type: 'string' } } } } },
        },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const items = (args.entries as { id: string; title?: string; summary: string; tags: string[]; related_projects?: string[] }[]).slice(0, 25)
          const done: string[] = []
          const failed: string[] = []
          for (const it of items) {
            try {
              const prev = self.store.catalogue.get(it.id)
              if (!prev) { failed.push(`${it.id}: not found`); continue }
              const emb = await self.core.embeddings.embed(`${it.title ?? prev.title}\n${it.summary}\n${(it.tags ?? []).join(' ')}`).catch(() => undefined)
              const e = self.store.catalogue.annotate(it.id, { ...(it.title ? { title: it.title } : {}), summary: String(it.summary).slice(0, 1200), tags: (it.tags ?? []).map(t => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 10), related_projects: it.related_projects ?? [], by: actor }, emb)
              done.push(e.id)
            } catch (e) { failed.push(`${it.id}: ${e instanceof Error ? e.message : String(e)}`) }
          }
          self.core.record('catalogue/annotated', actor, { project_id: projectId, run_id: run.id, ids: done, failed }, { kind: 'run', id: run.id })
          const left = self.store.catalogue.count({ project_id: projectId, annotated: false })
          return `Annotated ${done.length}${failed.length ? `; failed ${failed.length}: ${failed.join('; ')}` : ''}. ${left} entries in this Leitprojekt still lack a summary.`
        },
      }),
      defineTool({
        name: 'companai_catalogue_write_index',
        description: 'Render the human-readable library index from the catalogue, write it to Library/INDEX.md in the Leitprojekt folder and publish it as the artefact "Library index" (an exact copy, so you do not need to publish it yourself). Returns the path, the artefact id and the first part of the index.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(_args, exec) {
          const w = self.writeIndex(projectId, actor)
          const md = `${self.renderIndex(projectId)}\n\n---\nWritten by \`companai_catalogue_write_index\` to \`${w.path}\` (${w.bytes} bytes) and published as this artefact; the file and the artefact are the same text.`
          const art = self.core.publishArtefact({ tags: ['catalogue:index'], process_id: run.process_id, process_version: run.process_version, stage_id: run.current_stage_id ?? 'index', step_id: 'write-index', run_id: run.id, kind: 'markdown', title: 'Library index', content: md, created_by: actor, participants: [], lineage: [], project_id: projectId, ...(exec.agent ? { agent_session_id: String(exec.agent.id) } : {}) })
          onPublished?.(art.id)
          return `Wrote ${w.path} (${w.bytes} bytes) and published it as artefact ${art.id} ("Library index"). Do not publish the index again.\n\n${md.slice(0, 6000)}`
        },
      }),
    ]
  }
}

function entryLine(e: CatalogueEntry): string {
  const facts: string[] = []
  if (e.kind === 'repo') { const m = e.meta as { languages?: Record<string, number>; last_commit_at?: number | null; commits?: number; remote?: string }; if (m.languages) facts.push(Object.keys(m.languages).slice(0, 3).join('/')); if (m.last_commit_at) facts.push(`last commit ${new Date(m.last_commit_at).toISOString().slice(0, 10)}`); if (m.commits) facts.push(`${m.commits} commits`) }
  if (e.kind === 'publication') { const m = e.meta as { pages?: string; folder?: string }; if (m.folder) facts.push(m.folder); if (m.pages) facts.push(`${m.pages} pages`) }
  if (e.kind === 'dataset') { const m = e.meta as { files?: number; extensions?: Record<string, number> }; if (m.files) facts.push(`${m.files} files`); if (m.extensions) facts.push(Object.keys(m.extensions).slice(0, 3).join(' ')) }
  return `- **${e.title}** — \`${e.path}\`${facts.length ? ` (${facts.join(', ')})` : ''}${e.summary ? `\n  ${e.summary}` : ''}${e.tags.length ? `\n  _${e.tags.join(', ')}_` : ''}`
}

function expandHome(p: string): string { return p.startsWith('~') ? join(process.env.HOME ?? '', p.slice(1)) : p }
function statSafe(p: string) { try { return statSync(p) } catch { return undefined } }
function readdirSafe(d: string): string[]
function readdirSafe(d: string, types: true): Dirent[]
function readdirSafe(d: string, types?: true): string[] | Dirent[] { try { return types ? readdirSync(d, { withFileTypes: true }) : readdirSync(d) } catch { return [] } }
function readHead(file: string, chars: number): string { try { return readFileSync(file, 'utf8').slice(0, chars) } catch { return '' } }

/** One `## <kind>` section of a rendered index (the section labels of renderIndex). */
function sectionOf(md: string, kind: CatalogueKind): string {
  const label: Record<CatalogueKind, string> = { repo: 'Code repositories', publication: 'Publications', dataset: 'Datasets and result folders', document: 'Documents', note: 'Notes', other: 'Other' }
  const parts = md.split(/\n(?=## )/)
  const hit = parts.find(p => p.startsWith(`## ${label[kind]}`))
  return hit ?? `${parts[0]}\n\n(no ${label[kind].toLowerCase()} section)`
}
