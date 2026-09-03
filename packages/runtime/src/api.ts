/**
 * HTTP surface for the CompanAI console, mounted on the harness web server behind its auth fence:
 *   POST/GET /companai/api/<op>   JSON ops (body = params)      → { ok, value } | { ok:false, error }
 *   GET      /companai/api/events SSE stream of CompanAI events (?since=<seq> replays durable audit events)
 *   GET      /companai/…          the built React console (SPA fallback to index.html)
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { NotFoundError } from '@companai/store'
import type { Companai } from './core.ts'
import type { DecisionChain } from './decisions.ts'
import { ProcessError, type ProcessEngine } from './engine.ts'
import type { MeetingEngine } from './meetings.ts'

type Params = Record<string, unknown>
type Op = (params: Params) => unknown | Promise<unknown>

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.map': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff' }

export class CompanaiApi {
  readonly ops = new Map<string, Op>()

  constructor(private readonly ctx: Context, private readonly core: Companai, engine: ProcessEngine, decisions: DecisionChain, meetings: MeetingEngine) {
    const s = (v: unknown, name: string): string => { if (typeof v !== 'string' || !v) throw new ProcessError(`${name} required`, 'BAD_REQUEST'); return v }
    const opt = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
    const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : undefined)
    const o = (name: string, fn: Op) => this.ops.set(name, fn)

    o('state', () => core.snapshot())
    o('processes.list', () => engine.listProcesses())
    o('processes.get', p => engine.process(s(p.id, 'id'), opt(p.version)))
    o('processes.versions', p => core.store.processes.versions(s(p.id, 'id')))
    o('processes.reload', () => engine.loadProcessDir())
    o('processes.register', p => engine.registerProcess(s(p.yaml, 'yaml'), opt(p.source) ?? 'api', opt(p.actor) ?? 'human'))
    o('runs.list', p => engine.listRuns({ ...(opt(p.process_id) ? { process_id: opt(p.process_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.state) ? { state: opt(p.state)! } : {}) }))
    o('runs.create', p => engine.createRun({ process_id: s(p.process_id, 'process_id'), ...(opt(p.initiator) ? { initiator: opt(p.initiator)! } : { initiator: 'human' }), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), run_context: (p.run_context as Params | undefined) ?? (opt(p.brief) ? { topic: opt(p.brief) } : {}), ...(num(p.budget_cap_usd) !== undefined ? { budget_cap_usd: num(p.budget_cap_usd)! } : {}) }))
    o('runs.get', p => engine.runDetail(s(p.id, 'id')))
    o('runs.execute', p => { const { job } = engine.executeStage(s(p.id, 'id'), opt(p.actor) ?? 'human'); return { job } })
    o('runs.propose', async p => ({ proposal: await engine.proposeGate(s(p.id, 'id'), { ...(num(p.confidence) !== undefined ? { confidence: num(p.confidence)! } : {}), ...(opt(p.notes) ? { notes: opt(p.notes)! } : {}) }), run: engine.run(s(p.id, 'id')) }))
    o('runs.steer', p => engine.steer(s(p.id, 'id'), s(p.instruction, 'instruction'), opt(p.actor) ?? 'human'))
    o('runs.interrupt', p => engine.interrupt(s(p.id, 'id'), opt(p.reason) ?? 'human interrupt', opt(p.actor) ?? 'human'))
    o('runs.resume', p => engine.resume(s(p.id, 'id'), opt(p.actor) ?? 'human'))
    o('runs.tick_requirement', p => engine.tickRequirement(s(p.id, 'id'), s(p.requirement_id, 'requirement_id'), (opt(p.kind) ?? 'checklist') as never, opt(p.actor) ?? 'human', p.done !== false))
    o('runs.set_budget', p => engine.setBudgetCap(s(p.id, 'id'), num(p.cap_usd) ?? core.config.budget.defaultRunCapUsd, opt(p.actor) ?? 'human'))
    o('proposals.pending', () => decisions.pending())
    o('proposals.get', p => decisions.proposal(s(p.id, 'id')))
    o('proposals.list', p => core.store.proposals.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}) }, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 100 }))
    o('proposals.decide', p => decisions.decide(s(p.id, 'id'), s(p.outcome, 'outcome') as never, opt(p.decided_by) ?? 'chairman', opt(p.reason) ?? '', p.amended_payload as Params | undefined))
    o('proposals.jury', p => decisions.runJury(s(p.id, 'id'), Array.isArray(p.actors) ? (p.actors as string[]) : undefined, opt(p.actor) ?? 'human'))
    o('proposals.ask', p => decisions.ask(s(p.id, 'id'), s(p.question, 'question'), opt(p.to) ?? 'management', { from: opt(p.from) ?? 'human', ...(opt(p.spawn_worker) ? { spawnWorker: opt(p.spawn_worker) as never } : {}) }))
    o('proposals.withdraw', p => decisions.withdraw(s(p.id, 'id'), opt(p.actor) ?? 'human', opt(p.reason) ?? ''))
    o('proposals.tick', () => decisions.tick())
    o('decisions.list', p => core.store.decisions.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}) }, num(p.limit) ?? 200))
    o('decisions.verify', () => core.store.decisions.verify())
    o('decisions.metrics', () => decisions.metrics())
    o('artefacts.list', p => core.store.artefacts.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(opt(p.process_id) ? { process_id: opt(p.process_id)! } : {}), ...(opt(p.stage_id) ? { stage_id: opt(p.stage_id)! } : {}), ...(opt(p.meeting_id) ? { meeting_id: opt(p.meeting_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 100 }).map(a => ({ ...a, content: p.full ? a.content : a.content.slice(0, 400) })))
    o('artefacts.get', p => core.store.artefacts.require(s(p.id, 'id')))
    o('knowledge.search', async p => core.store.knowledge.search(await core.embeddings.embed(s(p.query, 'query')), { ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, num(p.top_k) ?? 8))
    o('knowledge.list', p => core.store.knowledge.list({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, num(p.limit) ?? 100))
    o('projects.list', () => core.store.projects.list())
    o('projects.create', p => core.specialists.createProject({ id: s(p.id, 'id'), display_name: opt(p.display_name) ?? s(p.id, 'id'), ...(opt(p.description) ? { description: opt(p.description)! } : {}), process_ids: Array.isArray(p.process_ids) ? (p.process_ids as string[]) : [] }))
    o('roles.list', () => core.specialists.listRoles())
    o('roles.reload', () => core.specialists.reload())
    o('personas.list', p => core.specialists.listInstances({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.role) ? { role: opt(p.role)! } : {}) }))
    o('personas.create', p => core.specialists.createInstance({ role: s(p.role, 'role'), project_id: s(p.project_id, 'project_id'), character_id: s(p.character_id, 'character_id'), ...(opt(p.display_name) ? { display_name: opt(p.display_name)! } : {}), ...(num(p.seniority) !== undefined ? { seniority: num(p.seniority)! } : {}), ...(opt(p.character_md) ? { character_md: opt(p.character_md)! } : {}), ...(opt(p.provider) ? { provider: opt(p.provider)! } : {}), ...(opt(p.model) ? { model: opt(p.model)! } : {}) }))
    o('personas.get', p => core.store.personas.require(s(p.id, 'id')))
    o('personas.peers', p => core.specialists.peers(s(p.id, 'id')))
    o('personas.recall', p => core.specialists.recall(s(p.id, 'id'), s(p.query, 'query'), num(p.top_k) ?? 5))
    o('personas.remember', p => core.specialists.remember(s(p.id, 'id'), { title: s(p.title, 'title'), content: s(p.content, 'content'), ...(opt(p.kind) ? { kind: opt(p.kind)! } : {}), tags: Array.isArray(p.tags) ? (p.tags as string[]) : [] }))
    o('personas.promote', p => core.specialists.promote(s(p.knowledge_id, 'knowledge_id'), opt(p.actor) ?? 'management'))
    o('meetings.list', p => meetings.list({ ...(opt(p.status) ? { status: opt(p.status)! } : {}) }))
    o('meetings.get', p => ({ meeting: meetings.meeting(s(p.id, 'id')), turns: meetings.turns(s(p.id, 'id')), deltas: meetings.deltas(s(p.id, 'id')), artefacts: core.store.artefacts.list({ meeting_id: s(p.id, 'id') }, { orderBy: 'created_at ASC' }).map(a => ({ ...a, content: a.content.slice(0, 20000) })), jobs: core.store.jobs.list({}, { orderBy: 'created_at DESC', limit: 100 }).filter(j => j.ref.meeting_id === s(p.id, 'id')) }))
    o('meetings.schedule', p => meetings.schedule({ agenda_md: s(p.agenda_md, 'agenda_md'), participants: Array.isArray(p.participants) ? (p.participants as string[]) : s(p.participants, 'participants').split(','), ...(opt(p.title) ? { title: opt(p.title)! } : {}), created_by: opt(p.created_by) ?? 'human', ...(opt(p.linked_run_id) ? { linked_run_id: opt(p.linked_run_id)! } : {}), ...(opt(p.linked_proposal_id) ? { linked_proposal_id: opt(p.linked_proposal_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(p.settings ? { settings: p.settings as never } : {}), ...(p.prepare === false ? { prepare: false } : {}) }))
    o('meetings.prepare', p => { const { job } = meetings.prepare(s(p.id, 'id'), opt(p.actor) ?? 'human'); return { job } })
    o('meetings.start', p => meetings.start(s(p.id, 'id'), opt(p.actor) ?? 'human'))
    o('meetings.say', p => { const { turn, round } = meetings.say(s(p.id, 'id'), s(p.text, 'text'), opt(p.speaker) ?? 'human'); return { turn, round } })
    o('meetings.turns', p => meetings.turns(s(p.id, 'id'), num(p.since_seq) ?? 0))
    o('meetings.close', p => meetings.close(s(p.id, 'id'), opt(p.actor) ?? 'human'))
    o('meetings.cancel', p => meetings.cancel(s(p.id, 'id'), opt(p.actor) ?? 'human', opt(p.reason) ?? ''))
    o('deltas.apply', p => meetings.applyDelta(s(p.id, 'id'), opt(p.actor) ?? 'human'))
    o('deltas.reject', p => meetings.rejectDelta(s(p.id, 'id'), opt(p.actor) ?? 'human'))
    o('deltas.list', p => core.store.deltas.list({ ...(opt(p.status) ? { status: opt(p.status)! } : {}) }, { orderBy: 'created_at DESC', limit: 200 }))
    o('jobs.list', p => core.store.jobs.list({ ...(opt(p.status) ? { status: opt(p.status)! } : {}) }, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 100 }))
    o('jobs.get', p => core.store.jobs.require(s(p.id, 'id')))
    o('audit.list', p => core.store.audit.list({ ...(num(p.since_seq) !== undefined ? { since_seq: num(p.since_seq)! } : {}), ...(opt(p.type) ? { type: opt(p.type)! } : {}), ...(opt(p.ref_id) ? { ref_id: opt(p.ref_id)! } : {}), limit: num(p.limit) ?? 500 }))
    o('audit.verify', () => core.store.audit.verify())
    o('budget.summary', () => ({ total_usd: core.store.ledger.total(), default_run_cap_usd: core.config.budget.defaultRunCapUsd, global_cap_usd: core.config.budget.globalCapUsd ?? null, pricing: core.pricing, providers: core.providerHealth(), models: core.models }))
    o('budget.ledger', p => core.store.ledger.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(opt(p.meeting_id) ? { meeting_id: opt(p.meeting_id)! } : {}) }, num(p.limit) ?? 500))
  }

  mount(): void {
    const ctx = this.ctx
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/companai', handler: (req, res) => this.handle(req, res) }), 'companai: http')
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x')
    const path = url.pathname
    if (path === '/companai/api/events') return this.sse(req, res)
    if (path.startsWith('/companai/api/')) return this.rpc(req, res, path.slice('/companai/api/'.length), url)
    return this.serveUi(req, res, path)
  }

  private async rpc(req: IncomingMessage, res: ServerResponse, op: string, url: URL): Promise<void> {
    const rejection = this.ctx.connection.requestRejection(req)
    if (rejection !== undefined) return json(res, rejection, { ok: false, error: { code: rejection === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN', message: 'open the console through the harness URL first' } })
    const fn = this.ops.get(op)
    if (!fn) return json(res, 404, { ok: false, error: { code: 'UNKNOWN_OP', message: `unknown op ${op}`, ops: [...this.ops.keys()] } })
    try {
      const params: Params = req.method === 'POST' ? await readJson(req) : Object.fromEntries(url.searchParams.entries())
      const value = await fn(params)
      return json(res, 200, { ok: true, value: value ?? null })
    } catch (error) {
      const status = error instanceof NotFoundError ? 404 : error instanceof ProcessError ? (error.code === 'BAD_REQUEST' ? 400 : 409) : 500
      const code = error instanceof ProcessError ? error.code : error instanceof NotFoundError ? 'NOT_FOUND' : 'INTERNAL'
      if (status === 500) this.ctx.logger.warn('companai api %s failed: %o', op, error)
      return json(res, status, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } })
    }
  }

  private sse(req: IncomingMessage, res: ServerResponse): void {
    if (this.ctx.connection.requestRejection(req) !== undefined) { res.writeHead(401); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write(`retry: 2000\n\n`)
    const since = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('since') ?? '')
    if (Number.isFinite(since)) for (const ev of this.core.store.audit.list({ since_seq: since, limit: 500 })) res.write(`event: companai\ndata: ${JSON.stringify({ ...ev, replay: true })}\n\n`)
    const off = this.core.hub.subscribe(ev => { res.write(`event: companai\ndata: ${JSON.stringify(ev)}\n\n`) })
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
    req.on('close', () => { off(); clearInterval(ping) })
  }

  private serveUi(req: IncomingMessage, res: ServerResponse, path: string): void {
    const dist = this.core.paths.uiDist
    const index = join(dist, 'index.html')
    if (!existsSync(index)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><meta charset="utf-8"><title>CompanAI</title><body style="font:15px system-ui;max-width:640px;margin:3rem auto"><h1>CompanAI console not built</h1><p>Run <code>pnpm build:ui</code> in the CompanAI repo, then reload. API is live at <code>/companai/api/state</code>.</p></body>`)
      return
    }
    const rel = normalize(decodeURIComponent(path.replace(/^\/companai\/?/, ''))).replace(/^(\.\.[/\\])+/, '')
    const file = rel && rel !== '.' ? join(dist, rel) : index
    if (rel && rel !== '.' && existsSync(file) && statSync(file).isFile()) {
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': extname(file) === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable' })
      res.end(readFileSync(file))
      return
    }
    // SPA index — goes through the connection's index authorization (token exchange → cookie).
    if (!this.ctx.connection.authorizeIndex(req, res)) return
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(readFileSync(index, 'utf8').replace(/<head(?:\s[^>]*)?>/i, open => `${open}<base href="/companai/">`))
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readJson(req: IncomingMessage): Promise<Params> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8').trim(); if (!raw) return resolve({}); try { resolve(JSON.parse(raw) as Params) } catch (e) { reject(new ProcessError(`invalid JSON body: ${String(e)}`, 'BAD_REQUEST')) } })
    req.on('error', reject)
  })
}
