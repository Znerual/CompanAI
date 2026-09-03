/**
 * CompanAI harness bridge — host side.
 *
 * Mounts as a Cordis plugin inside DSH. Provides:
 *  - `ctx.companai` service (process chain, artefacts, persona instances)
 *  - 6 model-facing tools that delegate to the Python backend (companai.console.api)
 *    so DSH agents can drive process gates without leaving the harness session log.
 *  - Web route hint for the React chain UI (served from Python at /ui, iframe-ready for harness client).
 *
 * The Python backend remains the source of truth for process runs (FastAPI at
 * `COMPANAI_API_BASE`, default http://localhost:8000). The harness session log
 * stays the canonical replay (D-002), and this bridge adds companai events into
 * that log via `session.append('companai/...')`.
 *
 * Future: when DSH session persistence moves to SQLite, this bridge will call
 * `ctx.sessions` directly instead of HTTP, and the client counterpart
 * `packages/client/ui-companai` will mount the React chain visualizer natively
 * beside Trajectory (Q5). For now the React dist at `CompanAI/frontend/dist`
 * is served by FastAPI at /ui and can be iframed.
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'

export const name = '@companai/dsh-bridge'

declare module '@deepseek-ai/cordis' {
  interface Context {
    companai: CompanaiService
  }
  interface Events {
    'companai/process:created'(payload: any): void
    'companai/process:waiting_gate'(payload: any): void
    'companai/decision:approved'(payload: any): void
    'companai/artefact:published'(payload: any): void
  }
}

type BridgeConfig = {
  /** Python backend base URL. Default http://localhost:8000 */
  apiBase?: string
  /** Timeout ms for backend calls */
  timeoutMs?: number
}

export class CompanaiService extends Service {
  static inject = ['tools', 'sessions'] as const
  private apiBase: string
  private timeoutMs: number

  constructor(ctx: Context, config: BridgeConfig = {}) {
    super(ctx, 'companai')
    this.apiBase = (config.apiBase ?? process.env.COMPANAI_API_BASE ?? 'http://localhost:8000').replace(/\/$/, '')
    this.timeoutMs = config.timeoutMs ?? 15000
  }

  /** Low-level fetch to Python backend */
  private async call(path: string, init: RequestInit = {}): Promise<any> {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs)
    try {
      const res = await fetch(`${this.apiBase}${path}`, { ...init, signal: ctrl.signal, headers: { 'Content-Type': 'application/json', ...(init.headers as any) } })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`CompanAI backend ${res.status} ${path}: ${text.slice(0, 800)}`)
      }
      const ct = res.headers.get('content-type') || ''
      return ct.includes('application/json') ? res.json() : res.text()
    } finally { clearTimeout(t) }
  }

  // ---- High-level wrappers — each is exposed as a tool below ----

  listProcesses() { return this.call('/api/processes') }
  getProcess(id: string) { return this.call(`/api/processes/${encodeURIComponent(id)}`) }
  createRun(processId: string, opts: any = {}) {
    return this.call(`/api/processes/${encodeURIComponent(processId)}/runs`, { method: 'POST', body: JSON.stringify(opts) })
  }
  executeSteps(runId: string) { return this.call(`/api/runs/${encodeURIComponent(runId)}/steps/execute`, { method: 'POST', body: '{}' }) }
  proposeGate(runId: string, confidence = 0.9) {
    return this.call(`/api/runs/${encodeURIComponent(runId)}/gate/propose`, { method: 'POST', body: JSON.stringify({ confidence }) })
  }
  approveGate(proposalId: string, reason: string, decidedBy = 'chairman') {
    return this.call(`/api/approvals/${encodeURIComponent(proposalId)}/approve`, { method: 'POST', body: JSON.stringify({ decided_by: decidedBy, reason }) })
  }
  rejectGate(proposalId: string, reason: string, decidedBy = 'chairman') {
    return this.call(`/api/approvals/${encodeURIComponent(proposalId)}/reject`, { method: 'POST', body: JSON.stringify({ decided_by: decidedBy, reason }) })
  }
  juryAsk(proposalId: string, question: string, toRole?: string) {
    return this.call(`/api/approvals/${encodeURIComponent(proposalId)}/jury/ask`, { method: 'POST', body: JSON.stringify({ question, to_role: toRole }) })
  }
  listArtefacts(query: any = {}) {
    const q = new URLSearchParams(query as any).toString()
    return this.call(`/api/artefacts${q ? `?${q}` : ''}`)
  }
}

export function apply(ctx: Context, config: BridgeConfig = {}) {
  ctx.plugin(CompanaiService, config)

  // Register model-facing tools via ctx.tools once service is ready
  ctx.inject(['tools', 'companai'], (toolsCtx) => {
    const t = (toolsCtx as any).tools
    const companai: CompanaiService = (toolsCtx as any).companai
    if (!t || !companai) return

    // Import here to avoid top-level cycle with dsh-tools types
    // Use dynamic defineTool shape — harness tool registry is tolerant
    const def = (opts: any) => {
      try { return (t as any).defineTool ? (t as any).defineTool(opts) : opts } catch { return opts }
    }

    const tools = [
      def({
        name: 'companai_list_processes',
        description: 'List all CompanAI processes (id, version, stages, project link)',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => JSON.stringify(await companai.listProcesses()),
      }),
      def({
        name: 'companai_create_run',
        description: 'Start a new ProcessRun for a process — returns run id, session id, current stage. Supports projectId via run_context.',
        parameters: { type: 'object', properties: { process_id: { type: 'string' }, project_id: { type: 'string' } }, required: ['process_id'] },
        execute: async (args: any) => JSON.stringify(await companai.createRun(args.process_id, { run_context: args.project_id ? { project_id: args.project_id } : undefined })),
      }),
      def({
        name: 'companai_execute_stage',
        description: 'Execute all steps of the current stage (budget preflight, artefact publishing). Returns artefact ids.',
        parameters: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] },
        execute: async (args: any) => JSON.stringify(await companai.executeSteps(args.run_id)),
      }),
      def({
        name: 'companai_propose_gate',
        description: 'Propose gate at stage boundary — assembles management card + artefact pack + checks gate.requires (blocking/abort).',
        parameters: { type: 'object', properties: { run_id: { type: 'string' }, confidence: { type: 'number' } }, required: ['run_id'] },
        execute: async (args: any) => JSON.stringify(await companai.proposeGate(args.run_id, args.confidence ?? 0.9)),
      }),
      def({
        name: 'companai_jury_ask',
        description: 'Ask a one-point jury question (short answer, Q4). Optionally spawns visual worker. Use for interactive gate deliberation.',
        parameters: { type: 'object', properties: { proposal_id: { type: 'string' }, question: { type: 'string' }, to_role: { type: 'string' } }, required: ['proposal_id', 'question'] },
        execute: async (args: any) => JSON.stringify(await companai.juryAsk(args.proposal_id, args.question, args.to_role)),
      }),
      def({
        name: 'companai_gate_inspect',
        description: 'Fetch gate inspector payload: management card + artefact pack + jury votes + DecisionRecord + budget per stage.',
        parameters: { type: 'object', properties: { proposal_id: { type: 'string' } }, required: ['proposal_id'] },
        execute: async (args: any) => {
          // Call Python gate inspector endpoint
          const r = await (companai as any).call(`/api/approvals/${encodeURIComponent(args.proposal_id)}`)
          return JSON.stringify(r).slice(0, 12000)
        },
      }),
    ]

    for (const tool of tools) {
      try { (toolsCtx as any).tools.register(tool) } catch (e) { console.warn('[companai-bridge] tool register failed', e) }
    }

    // Horizon: client UI counterpart mounts React chain visualizer at /ui.
    // Harness client reads `ctx.companai` via host→client remote projection (Typert).
    // The React dist at CompanAI/frontend/dist is already served by FastAPI at /ui and
    // is ready to be copied to deepseek-harness/packages/client/ui-companai for native mount.
  })
}
