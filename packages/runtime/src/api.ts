/**
 * HTTP surface for the CompanAI console, mounted on the harness web server behind its auth fence:
 *   POST/GET /companai/api/<op>   JSON ops (body = params)      → { ok, value } | { ok:false, error }
 *   GET      /companai/api/events SSE stream of CompanAI events (?since=<seq> replays durable audit events)
 *   GET      /companai/…          the built React console (SPA fallback to index.html)
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { gzipSync } from 'node:zlib'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { NotFoundError } from '@companai/store'
import { artefactTitleKey, compareSemver, describeTimetableEntry, parseDuration, resolveLocalDateTime, STEERABLE_STATES, gateHeadline, Priority, voteCrashed, voteFinding, type Artefact, type Project, type Proposal, type ProcessRun, replayDefects, channelsFor } from '@companai/domain'
import type { ImportedSearch } from './search.ts'
import { Companai } from './core.ts'
import { embeddingMode } from './config.ts'
import { diskUsage } from './disk.ts'
import { TraceExport, pruneTraces } from './dataset.ts'
import { LLM_NS } from './backends.ts'
import { BOOT_ONLY_FIELDS, checkCompanaiWrite, COMPANAI_NS, RESTART_FIELDS } from './settings.ts'
import { LLM_KINDS, sessions as llmSessions, session as llmSession, transcript as llmTranscript } from './llmlog.ts'
import { MAX_JURY_RETRIES, type DecisionChain } from './decisions.ts'
import { LIST_RUNS_LIMIT, ProcessError, type ProcessEngine, type RequirementEvaluation } from './engine.ts'
import * as read from './readmodels.ts'
import { SKIPS_BEFORE_INBOX } from './timetables.ts'
import * as runctx from './runcontext.ts'
import type { MeetingEngine } from './meetings.ts'
import type { Autonomy } from './autonomy.ts'

type Params = Record<string, unknown>
type Op = (params: Params) => unknown | Promise<unknown>

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.map': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff' }

export class CompanaiApi {
  readonly ops = new Map<string, Op>()

  constructor(private readonly ctx: Context, private readonly core: Companai, engine: ProcessEngine, decisions: DecisionChain, meetings: MeetingEngine, autonomy: Autonomy) {
    const s = (v: unknown, name: string): string => { if (typeof v !== 'string' || !v) throw new ProcessError(`${name} required`, 'BAD_REQUEST'); return v }
    const opt = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
    const num = (v: unknown): number | undefined => { const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : undefined; return n !== undefined && Number.isFinite(n) ? n : undefined }
    const o = (name: string, fn: Op) => this.ops.set(name, fn)
    // The console is a person's seat. Who is in it comes from the request being served (ADR 0017); with identity
    // off there is one unnamed seat and this is the bare legacy actor.
    const actor = () => core.operators.actor()

    o('state', () => core.snapshot())
    // The library and the "start a run" pickers: a process's name, what it is for, and the shape of its stages — not
    // the stage definitions, which are `processes.get`. On the box the full list was 101 KB, 86 KB of it stages.
    o('processes.list', () => engine.listProcesses().map(({ stages, global_context, ...p }) => ({ ...p, stages: stages.map(st => ({ id: st.id, display_name: st.display_name, owner: st.owner, gate: { type: st.gate.type } })) })))
    o('processes.get', p => engine.process(s(p.id, 'id'), opt(p.version)))
    o('processes.versions', p => core.store.processes.versions(s(p.id, 'id')).map(v => ({ id: v.id, process_id: v.process_id, version: v.version, current: v.current, loaded_at: v.loaded_at, source_path: v.source_path ?? null })))
    o('processes.yaml', p => { const v = core.store.processes.versions(s(p.id, 'id')).find(x => x.version === (opt(p.version) ?? core.store.processes.require(s(p.id, 'id')).version)); if (!v) throw new ProcessError('version not found', 'BAD_REQUEST'); return { version: v.version, yaml: v.yaml } })
    o('processes.diff', p => {
      const id = s(p.id, 'id')
      const versions = core.store.processes.versions(id).sort((a, b) => compareSemver(a.version, b.version))
      const to = opt(p.to) ?? versions[versions.length - 1]?.version
      const toIdx = versions.findIndex(v => v.version === to)
      const fromV = opt(p.from) ?? versions[toIdx - 1]?.version
      const a = versions.find(v => v.version === fromV), b = versions.find(v => v.version === to)
      if (!b) throw new ProcessError(`version ${to} of ${id} not found`, 'BAD_REQUEST')
      return { from: a?.version ?? null, to: b.version, lines: lineDiff((a?.yaml ?? '').split('\n'), b.yaml.split('\n')) }
    })
    o('processes.reload', () => engine.loadProcessDir())
    o('processes.register', p => engine.registerProcess(s(p.yaml, 'yaml'), opt(p.source) ?? 'api', opt(p.actor) ?? actor()))
    // `limit` used to be accepted and dropped, so every call built every run the company had ever started.
    // `housekeeping: false` leaves reflections and triages out before the limit: nine of ten runs on the box were
    // housekeeping, and Home wanted the other tenth. `brief: true` keeps only what names a run in a group or a menu.
    o('runs.list', p => {
      const filter = { ...(opt(p.process_id) ? { process_id: opt(p.process_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.state) ? { state: opt(p.state)! } : {}) }
      const rows = p.housekeeping === false ? engine.listRuns(filter).filter(r => !r.housekeeping).slice(0, num(p.limit) ?? LIST_RUNS_LIMIT).map(({ run_context: _ctx, ...r }) => r) : engine.listRunSummaries(filter, num(p.limit))
      return p.brief === true ? rows.map(r => ({ id: r.id, process_id: r.process_id, project_id: r.project_id ?? null, state: r.state, current_stage_id: r.current_stage_id ?? null, housekeeping: r.housekeeping, finished: r.finished, active: r.active, created_at: r.created_at, updated_at: r.updated_at, ...(r.parent_run_id ? { parent_run_id: r.parent_run_id } : {}) })) : rows
    })
    o('runs.create', p => { const proc = engine.listProcesses().find(x => x.id === s(p.process_id, 'process_id')); if (proc && proc.human_start === false && !opt(p.initiator)) throw new ProcessError(`${proc.id} is started by the company itself (${proc.kind} process, human_start: false), not from the console`, 'NOT_ALLOWED'); return engine.createRun({ process_id: s(p.process_id, 'process_id'), ...(opt(p.initiator) ? { initiator: opt(p.initiator)! } : { initiator: 'human' }), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), run_context: (p.run_context as Params | undefined) ?? (opt(p.brief) ? { topic: opt(p.brief) } : {}), ...(num(p.budget_cap_usd) !== undefined ? { budget_cap_usd: num(p.budget_cap_usd)! } : {}) }) })
    // What a run page paints first, and nothing that sits behind a click. Measured on the box: the full detail of one
    // run was 8 MB and the page asks for it again on every company event. Artefact bodies come with `artefacts.get`
    // when a row is opened; a proposal's payload (the whole gate pack) with `proposals.get` for the gate on screen;
    // step summaries, gate feedback and the abstract of a stage with `runs.stage` when its panes open; jury votes
    // with `runs.decisions`; answered questions with `runs.questions`. What stays is what the graph, the header
    // and every pane's heading need — the count where the heading shows a count.
    o('runs.get', p => {
      const t0 = performance.now()
      const d = engine.runDetail(s(p.id, 'id'), { timing: p.timing === true })
      const { open_questions, gate_feedback, abstracts, ...ctx } = d.run.run_context as Record<string, unknown> & { open_questions?: unknown; gate_feedback?: Record<string, unknown[]>; abstracts?: Record<string, string> }
      const run = { ...d.run, run_context: { ...ctx, gate_feedback_rounds: Object.fromEntries(Object.entries(gate_feedback ?? {}).map(([k, v]) => [k, v.length])), abstract_stages: Object.keys(abstracts ?? {}) } }
      return {
        ...d, run,
        artefacts: d.artefacts.map(a => artefactRow(a)),
        proposals: (d.proposals as Proposal[]).map(p => { const { payload, jury, ...v } = viewProposal(core, p, d.proposals as Proposal[]); return { ...v, payload_chars: payloadChars(payload), ...(jury ? { jury_votes: jury.votes.length } : {}) } }),
        decisions: d.decisions.map(({ jury, ...x }) => ({ ...x, jury_votes: Array.isArray((jury as { votes?: unknown[] } | undefined)?.votes) ? (jury as { votes: unknown[] }).votes.length : 0 })),
        step_runs: d.step_runs.map(({ summary, ...st }) => ({ ...st, summary_chars: summary?.length ?? 0 })),
        questions: { ...d.questions, done: [], done_count: d.questions.done.length },
        // What the Inbox says about this run, so the page opens on the same words the row was clicked for.
        attention: inbox(core, engine, decisions, meetings).filter(it => it.ref_id === d.run.id || (it.ref_kind === 'proposal' && d.proposals.some(pp => pp.id === it.ref_id)) || (it.ref_kind === 'run' && it.parent_run_id === d.run.id)),
        ...(p.timing === true ? { timing: { ...(d as { timing?: Record<string, number> }).timing, total: Math.round(performance.now() - t0) } } : {}),
      }
    })
    // The rest of one stage, read when its panes are opened: step summaries, the gate feedback its reworks were
    // given, the abstract it handed on, and the verdicts with their jury votes.
    o('runs.stage', p => {
      const run = engine.run(s(p.id, 'id'))
      const stageId = s(p.stage_id, 'stage_id')
      const stageRunIds = new Set(core.store.stageRuns.list({ run_id: run.id }).filter(sr => sr.stage_id === stageId).map(sr => sr.id))
      const ctx = runctx.view(run)
      return {
        step_runs: core.store.stepRuns.list({ run_id: run.id }).filter(sr => stageRunIds.has(sr.stage_run_id)),
        gate_feedback: ((ctx.gate_feedback as Record<string, unknown[]> | undefined) ?? {})[stageId] ?? [],
        abstract: ((ctx.abstracts as Record<string, string> | undefined) ?? {})[stageId] ?? null,
        decisions: core.store.decisions.list({ run_id: run.id }).filter(x => x.stage_id === stageId),
      }
    })
    // Every verdict on a run with its jury's votes: the "Decisions on this run" pane, which opens closed.
    o('runs.decisions', p => { const run = engine.run(s(p.id, 'id')); return { decisions: core.store.decisions.list({ run_id: run.id }), proposals: core.store.proposals.list({ run_id: run.id }, { orderBy: 'created_at ASC' }).map(pp => ({ id: pp.id, stage_id: pp.stage_id, status: pp.status, ...(pp.jury ? { jury: { ...pp.jury, votes: pp.jury.votes.map(v => ({ ...v, crashed: voteCrashed(v), finding_text: voteFindingSafe(v) })) } } : {}) })) } })
    // The questions already answered on a run — the "answered (n)" fold, which opens closed. On the box this was 220 KB of a run view.
    o('runs.questions', p => { const run = engine.run(s(p.id, 'id')); return read.questionBuckets(runctx.questions(run)).done })
    o('runs.execute', p => { const { job } = engine.executeStage(s(p.id, 'id'), opt(p.actor) ?? actor()); return { job } })
    o('runs.propose', async p => ({ proposal: await engine.proposeGate(s(p.id, 'id'), { ...(num(p.confidence) !== undefined ? { confidence: num(p.confidence)! } : {}), ...(opt(p.notes) ? { notes: opt(p.notes)! } : {}) }), run: engine.run(s(p.id, 'id')) }))
    o('runs.answer_question', p => engine.answerQuestion(s(p.id, 'id'), s(p.question_id, 'question_id'), s(p.answer, 'answer'), opt(p.actor) ?? actor()))
    o('runs.dismiss_question', p => engine.dismissQuestion(s(p.id, 'id'), s(p.question_id, 'question_id'), opt(p.reason) ?? '', opt(p.actor) ?? actor()))
    // Repair: escalate again what completed triages marked for the human since `since` (ms); `dry_run` lists it only.
    o('questions.reescalate', p => engine.reescalateMarked(num(p.since) ?? 0, p.dry_run === true, actor()))
    o('runs.forward_question', p => engine.forwardQuestion(s(p.id, 'id'), s(p.question_id, 'question_id'), s(p.to, 'to'), opt(p.note) ?? '', opt(p.actor) ?? actor()))
    o('runs.steer', p => engine.steer(s(p.id, 'id'), s(p.instruction, 'instruction'), opt(p.actor) ?? actor()))
    // Parking is not interrupting: the next boot puts a parked run back to work, and leaves an interrupted one alone.
    o('runs.park_for_deploy', p => engine.parkForDeploy(s(p.id, 'id'), opt(p.note) ?? ''))
    o('runs.interrupt', p => engine.interrupt(s(p.id, 'id'), opt(p.reason) ?? 'human interrupt', opt(p.actor) ?? actor()))
    o('runs.release_hold', p => engine.releaseHold(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('runs.resume', p => engine.resume(s(p.id, 'id'), opt(p.actor) ?? actor(), { ...(p.rejudge === true ? { rejudge: true } : {}) }))
    o('runs.supply_artefact', p => engine.supplyArtefact(s(p.id, 'id'), { artefact_type: s(p.artefact_type, 'artefact_type'), title: s(p.title, 'title'), content: s(p.content, 'content'), ...(opt(p.kind) ? { kind: opt(p.kind)! as never } : {}), ...(opt(p.actor) ? { actor: opt(p.actor)! } : {}) }))
    // Removing a run or a meeting takes the debugging leftovers out of the inbox and the calendar. The id is typed
    // back as `confirm`, as with a project: the rows go for good, and only the audit, the decisions and the ledger stay.
    o('runs.remove', p => { const id = s(p.id, 'id'); if (p.confirm !== id) throw new ProcessError(`type the run id "${id}" as confirm to remove it`, 'BAD_REQUEST'); return engine.removeRun(id, actor(), opt(p.reason) ?? '') })
    // Closing is the keep-everything way out of the inbox: the run ends as aborted, its artefacts stay citable.
    o('runs.close', p => engine.closeRun(s(p.id, 'id'), actor(), opt(p.reason) ?? ''))
    o('runs.set_priority', p => {
      const raw = opt(p.priority)
      const v = raw === undefined ? undefined : Priority.safeParse(raw)
      if (v && !v.success) throw new ProcessError(`priority must be foreground or background, not "${raw}"`, 'BAD_REQUEST')
      return engine.setPriority(s(p.id, 'id'), v?.data, opt(p.actor) ?? actor())
    })
    o('runs.set_usage_cap', p => engine.setUsageCap(s(p.id, 'id'), num(p.cap_tokens) ?? core.config.budget.defaultRunUsageTokens, opt(p.actor) ?? actor()))
    o('runs.set_stage_usage_cap', p => engine.setStageUsageCap(s(p.id, 'id'), s(p.stage_id, 'stage_id'), p.cap_tokens === null ? undefined : num(p.cap_tokens), opt(p.actor) ?? actor()))
    o('runs.set_budget', p => engine.setBudgetCap(s(p.id, 'id'), num(p.cap_usd) ?? core.config.budget.defaultRunCapUsd, opt(p.actor) ?? actor()))
    // `brief: true` is what a list wants: no pack, no votes. The full view stays for the gate page.
    o('proposals.pending', p => p.brief === true ? decisions.pending().map(x => briefProposal(core, x)) : decisions.pending().map(x => viewProposal(core, x)))
    // The gate view renders the pack only under its "Full pack" tab and the answered questions and step summaries not
    // at all — they are for the personas the pack is sent to. Measured on the box: 430 KB of a 445 KB proposal.
    // `full: true` is that tab asking for it.
    o('proposals.get', p => { const v = viewProposal(core, decisions.proposal(s(p.id, 'id'))); if (p.full === true) return v; const { artefact_pack, answered_questions, step_summaries, ...payload } = v.payload as Record<string, unknown>; return { ...v, payload: { ...payload, artefact_pack_chars: String(artefact_pack ?? '').length, answered_questions_count: Array.isArray(answered_questions) ? answered_questions.length : 0, step_summaries_count: Array.isArray(step_summaries) ? step_summaries.length : 0 } } })
    o('proposals.list', p => core.store.proposals.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}) }, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 100 }))
    // The console is the human's seat: a decision with no `decided_by` is the human's own, not a role's. Deciding as
    // `roles.humanDecidesAs` (chairman) made the human indistinguishable from the chairman persona, and author≠reviewer
    // then refused the click on every gate that persona had proposed.
    o('proposals.decide', p => decisions.decide(s(p.id, 'id'), s(p.outcome, 'outcome') as never, opt(p.decided_by) ?? actor(), opt(p.reason) ?? '', p.amended_payload as Params | undefined))
    // Without actors: the gate's own jury votes and the verdict is applied (same path as the automatic jury). With actors: an ad hoc poll that only records votes.
    o('proposals.jury', async p => { const id = s(p.id, 'id'); if (Array.isArray(p.actors) && p.actors.length) return decisions.runJury(id, p.actors as string[], opt(p.actor) ?? actor()); await decisions.juryDecide(id); return viewProposal(core, decisions.proposal(id)) })
    o('proposals.ask', p => decisions.ask(s(p.id, 'id'), s(p.question, 'question'), opt(p.to) ?? core.config.roles.defaultAddressee, { from: opt(p.from) ?? 'human', ...(opt(p.spawn_worker) ? { spawnWorker: opt(p.spawn_worker) as never } : {}) }))
    o('proposals.withdraw', p => decisions.withdraw(s(p.id, 'id'), opt(p.actor) ?? actor(), opt(p.reason) ?? ''))
    o('proposals.tick', () => decisions.tick())
    // -- inspecting a gate: what happened in the stage, the actual turn of a step, what changed between artefact versions --
    o('runs.stage_timeline', p => stageTimeline(core, engine, s(p.run_id, 'run_id'), s(p.stage_id, 'stage_id')))
    o('sessions.transcript', p => llmTranscript(this.ctx, s(p.session_id, 'session_id'), num(p.max_chars) ?? 4000))
    // LLM traffic: the index of model sessions (ours), one session's messages (the harness's own log via sessionQuery).
    o('llm.kinds', () => LLM_KINDS)
    o('llm.sessions', p => llmSessions(core, {
      ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}),
      ...(opt(p.meeting_id) ? { meeting_id: opt(p.meeting_id)! } : {}), ...(opt(p.actor) ? { actor: opt(p.actor)! } : {}),
      ...(num(p.limit) !== undefined ? { limit: num(p.limit)! } : {}),
    }))
    o('llm.session', p => llmSession(this.ctx, core, s(p.session_id, 'session_id'), {
      ...(Array.isArray(p.kinds) ? { kinds: (p.kinds as unknown[]).map(String) } : {}),
      ...(num(p.max_chars) !== undefined ? { max_chars: num(p.max_chars)! } : {}),
      ...(num(p.limit) !== undefined ? { limit: num(p.limit)! } : {}),
    }))
    o('artefacts.diff', p => { const a = core.store.artefacts.require(s(p.a, 'a')); const b = core.store.artefacts.require(s(p.b, 'b')); return { a: { id: a.id, title: a.title, created_at: a.created_at }, b: { id: b.id, title: b.title, created_at: b.created_at }, lines: lineDiff(a.content.split('\n'), b.content.split('\n')) } })
    o('decisions.list', p => core.store.decisions.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}) }, num(p.limit) ?? 200))
    o('decisions.verify', () => core.store.decisions.verify())
    o('decisions.metrics', () => decisions.metrics())
    o('artefacts.list', p => core.store.artefacts.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(opt(p.process_id) ? { process_id: opt(p.process_id)! } : {}), ...(opt(p.stage_id) ? { stage_id: opt(p.stage_id)! } : {}), ...(opt(p.meeting_id) ? { meeting_id: opt(p.meeting_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 100 }).map(a => ({ ...a, content: p.full ? a.content : a.content.slice(0, 400) })))
    o('artefacts.get', p => artefactWithHeader(core, engine, s(p.id, 'id')))
    // The console is the human's seat: a rating with no `rated_by` is the human's own (the rule `proposals.decide` follows).
    o('artefacts.rate', p => core.rate({ preferred_id: s(p.preferred_id, 'preferred_id'), ...(opt(p.rejected_id) ? { rejected_id: opt(p.rejected_id)! } : {}), ...(opt(p.reason) ? { reason: opt(p.reason)! } : {}), ...(opt(p.rated_by) ? { rated_by: opt(p.rated_by)! } : {}) }))
    o('artefacts.ratings', p => {
      const id = opt(p.artefact_id)
      if (!id) return core.store.ratings.list({}, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 200 })
      return [...core.store.ratings.list({ preferred_id: id }), ...core.store.ratings.list({ rejected_id: id })].sort((a, b) => b.created_at - a.created_at)
    })
    o('traces.list', p => core.store.traces?.list({ ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(opt(p.step_run_id) ? { step_run_id: opt(p.step_run_id)! } : {}), ...(opt(p.meeting_id) ? { meeting_id: opt(p.meeting_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), limit: num(p.limit) ?? 200 }) ?? [])
    // Whether capture is alive at all, and what it has lost. A read, because a console polls it.
    // -- searches -------------------------------------------------------------------------------
    // The entry point a training run uses. A detector sweep is not an agent and holds no tool set, so it records
    // its candidates over the same API the console speaks: open once, propose the configurations it is choosing
    // between, signal each epoch with what that epoch had cost, settle each one. `search.import` is the same
    // thing for a sweep that already finished, read back out of its logs.
    o('search.list', p => core.dream.harvest(num(p.since)).map(t => {
      const nodes = core.store.searchNodes.list({ tree_id: t.id })
      return { ...t, nodes: nodes.length, defects: replayDefects(nodes).map(d => d.kind) }
    }))
    o('search.get', p => {
      const tree = core.store.searchTrees.get(s(p.id, 'id'))
      if (!tree) throw new ProcessError(`search ${p.id} not found`, 'NOT_FOUND')
      return { ...core.search.summary(tree.id), candidates: core.search.nodes(tree.id) }
    })
    o('search.open', p => core.search.open({
      question: s(p.question, 'question'), metric: s(p.metric, 'metric'),
      direction: (() => { const d = s(p.direction, 'direction'); if (d !== 'min' && d !== 'max') throw new ProcessError(`direction must be 'min' or 'max', not '${d}'`, 'BAD_REQUEST'); return d })(),
      ...(num(p.floor) === undefined ? {} : { floor: num(p.floor)! }),
      ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}),
      ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}),
    }))
    o('search.propose', p => core.search.propose(
      s(p.search_id, 'search_id'), opt(p.parent_id),
      (Array.isArray(p.candidates) ? p.candidates : []).map(c => {
        const row = c as { move?: string; config?: Record<string, unknown> }
        if (!row.move) throw new ProcessError('every candidate needs a move', 'BAD_REQUEST')
        return { move: row.move, ...(row.config ? { config: row.config } : {}) }
      }),
      { actor: actor() },
    ))
    o('search.signal', p => core.search.signal(s(p.candidate_id, 'candidate_id'), {
      kind: s(p.kind, 'kind') as 'progress' | 'error' | 'diagnostic',
      ...(opt(p.at_step) ? { at_step: opt(p.at_step)! } : {}),
      ...(num(p.value) === undefined ? {} : { value: num(p.value)! }),
      text: opt(p.text) ?? '',
      ...(num(p.spent_gpu_ms) === undefined && num(p.spent_wall_ms) === undefined && num(p.spent_tokens) === undefined ? {} : {
        cost_so_far: {
          ...(num(p.spent_gpu_ms) === undefined ? {} : { gpu_ms: num(p.spent_gpu_ms)! }),
          ...(num(p.spent_wall_ms) === undefined ? {} : { wall_ms: num(p.spent_wall_ms)! }),
          ...(num(p.spent_tokens) === undefined ? {} : { tokens: num(p.spent_tokens)! }),
        },
      }),
    }))
    o('search.settle', p => core.search.settle(s(p.candidate_id, 'candidate_id'), s(p.outcome, 'outcome') as 'scored' | 'abandoned' | 'failed', {
      ...(num(p.score) === undefined ? {} : { score: num(p.score)! }),
      ...(opt(p.reason) ? { reason: opt(p.reason)! } : {}),
      cost: {
        ...(num(p.gpu_ms) === undefined ? {} : { gpu_ms: num(p.gpu_ms)! }),
        ...(num(p.wall_ms) === undefined ? {} : { wall_ms: num(p.wall_ms)! }),
        ...(num(p.evaluations) === undefined ? {} : { evaluations: num(p.evaluations)! }),
      },
      actor: actor(),
    }))
    o('search.import', p => {
      const imported = core.search.import_({ ...(p as unknown as ImportedSearch), imported_by: actor() })
      return { tree: imported.tree, candidates: imported.nodes.length, defects: replayDefects(imported.nodes) }
    })
    o('search.close', p => core.search.close(s(p.id, 'id'), opt(p.reason) ?? 'closed from the console'))

    o('traces.health', () => core.traces.health())
    o('traces.get', p => {
      const traces = core.store.traces
      if (!traces) throw new ProcessError('this company keeps no traces', 'NOT_FOUND')
      const full = traces.hydrate(s(p.id, 'id'))
      if (!full) throw new ProcessError(`trace ${s(p.id, 'id')} not found`, 'NOT_FOUND')
      return { ...full, score: traces.score(full.trace.id) ?? null }
    })
    // Export is the redaction boundary (ADR 0014): it is a write because it puts data somewhere new, and it is
    // audited for the same reason.
    o('traces.export', p => new TraceExport(core).run(s(p.dir, 'dir'), {
      ...(num(p.since) !== undefined ? { since: num(p.since)! } : {}),
      ...(num(p.until) !== undefined ? { until: num(p.until)! } : {}),
      ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}),
      ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}),
      ...(opt(p.guidelines_version) ? { guidelines_version: opt(p.guidelines_version)! } : {}),
      ...(p.answered_only ? { answered_only: true } : {}),
      ...(p.exclude_background ? { exclude_background: true } : {}),
      ...(p.exclude_unpinned ? { exclude_unpinned: true } : {}),
      ...(num(p.limit) !== undefined ? { limit: num(p.limit)! } : {}),
    }))
    // Rebuilding pointer rows from shard bytes is a repair, not a read: it writes rows, and an Admin asks for it
    // deliberately. Migration `0006` did it once for the loss we found; this is how it is done the next time,
    // rather than a rewrite that runs on every open and hides the fact that something went wrong.
    // Draining is how a deploy stops costing work. It is a write, it is deliberate, and it is an Admin's to call.
    o('system.drain', p => core.drain({
      ...(num(p.timeout_ms) !== undefined ? { timeoutMs: num(p.timeout_ms)! } : {}),
      park: id => { engine.parkForDeploy(id, 'still running when the drain timed out') },
    }))
    o('system.undrain', () => { core.undrain(); return { draining: core.draining } })
    // What a drain would cut off, for the person deciding whether to deploy now. A read: anyone at the console may ask.
    o('system.inflight', () => ({ draining: core.draining, stages: engine.inflight() }))
    o('traces.adopt', () => {
      const traces = core.store.traces
      if (!traces) throw new ProcessError('this company keeps no traces', 'NOT_FOUND')
      return traces.adoptOrphans()
    })
    o('traces.prune', p => pruneTraces(core, {
      // No default window: a prune with no argument must not delete anything (ADR on retention).
      ...(num(p.keep_unjudged_days) !== undefined ? { keepUnjudgedDays: num(p.keep_unjudged_days)! } : {}),
      ...(num(p.keep_background_days) !== undefined ? { keepBackgroundDays: num(p.keep_background_days)! } : {}),
    }))
    o('knowledge.search', async p => core.store.knowledge.search(await core.embeddings.embed(s(p.query, 'query')), { ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, num(p.top_k) ?? 8))
    o('knowledge.list', p => core.store.knowledge.list({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, num(p.limit) ?? 100))
    o('projects.watching', () => core.operators.current()?.watching ?? [])
    // The run counts come with the project, counted over every run: the console used to count them from `runs.list`,
    // which stops at the newest 200 — and on the box there were 282. `work` is what a person calls in progress; the
    // reflections and question triages a run spawns are `housekeeping`, counted apart so the project page can show
    // the same two numbers.
    o('projects.list', () => {
      const spend = new Map(core.store.ledger.byProject().map(r => [r.project_id, r.cost_usd])); const month = new Map(core.store.ledger.byProject(Companai.monthStart()).map(r => [r.project_id, r.cost_usd]))
      const byProject = new Map<string, read.RunRow[]>()
      for (const r of engine.listRuns()) if (r.project_id) byProject.set(r.project_id, [...(byProject.get(r.project_id) ?? []), r])
      return core.store.projects.list().map(p => {
        const rs = byProject.get(p.id) ?? []
        const work = rs.filter(r => !r.housekeeping)
        return { ...p, spent_usd: spend.get(p.id) ?? 0, month_spent_usd: month.get(p.id) ?? 0,
          runs: { total: rs.length, work: work.length, active: work.filter(r => !r.finished).length, housekeeping_active: rs.filter(r => r.housekeeping && !r.finished).length, housekeeping_by_process: countBy(rs.filter(r => r.housekeeping), r => r.process_id), stages: work.filter(r => !r.finished).map(r => r.current_stage_id).filter((x): x is string => Boolean(x)) } }
      })
    })
    o('projects.remove', p => { const id = s(p.id, 'id'); if (p.confirm !== id) throw new ProcessError(`type the project id "${id}" as confirm to remove it`, 'BAD_REQUEST'); return engine.removeProject(id, actor(), opt(p.reason) ?? '') })
    o('projects.create', p => core.specialists.createProject({ id: s(p.id, 'id'), created_by: opt(p.actor) ?? actor(), display_name: opt(p.display_name) ?? s(p.id, 'id'), ...(opt(p.description) ? { description: opt(p.description)! } : {}), process_ids: Array.isArray(p.process_ids) ? (p.process_ids as string[]) : [], ...(Array.isArray(p.protected_dirs) ? { protected_dirs: p.protected_dirs as { path: string; jury?: string[]; reason?: string }[] } : {}),
      ...(opt(p.kind) ? { kind: opt(p.kind) as 'delivery' | 'leit' } : {}), ...(p.charter ? { charter: charterParam(p.charter) } : {}), ...(num(p.monthly_cap_usd) !== undefined ? { monthly_cap_usd: num(p.monthly_cap_usd)! } : {}), ...(p.default_booking !== undefined ? { default_booking: Boolean(p.default_booking) } : {}) }))
    o('projects.update', p => core.specialists.updateProject(s(p.id, 'id'), { ...(opt(p.display_name) ? { display_name: opt(p.display_name)! } : {}), ...(typeof p.description === 'string' ? { description: p.description } : {}), ...(p.charter ? { charter: charterParam(p.charter) } : {}), ...(p.monthly_cap_usd === null ? { monthly_cap_usd: null } : num(p.monthly_cap_usd) !== undefined ? { monthly_cap_usd: num(p.monthly_cap_usd)! } : {}), ...(p.default_booking !== undefined ? { default_booking: Boolean(p.default_booking) } : {}), ...(p.goal === null ? { goal: null } : typeof p.goal === 'string' ? { goal: p.goal } : {}), ...(p.autonomy === null ? { autonomy: null } : typeof p.autonomy === 'boolean' ? { autonomy: p.autonomy } : {}) }, opt(p.actor) ?? actor()))
    // -- catalogue (the company library, maintained by Leitprojekte) ----------------------------------------------------
    o('catalogue.search', p => core.catalogue.search(s(p.query, 'query'), { ...(opt(p.kind) ? { kind: opt(p.kind) as never } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }, num(p.top_k) ?? 20))
    o('catalogue.list', p => ({ total: core.store.catalogue.count({ ...(opt(p.kind) ? { kind: opt(p.kind) as never } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(typeof p.annotated === 'boolean' ? { annotated: p.annotated } : {}), ...(opt(p.path_prefix) ? { path_prefix: opt(p.path_prefix)! } : {}) }), entries: core.store.catalogue.list({ ...(opt(p.kind) ? { kind: opt(p.kind) as never } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(typeof p.annotated === 'boolean' ? { annotated: p.annotated } : {}), ...(opt(p.path_prefix) ? { path_prefix: opt(p.path_prefix)! } : {}) }, num(p.limit) ?? 100, num(p.offset) ?? 0) }))
    o('catalogue.get', p => { const e = core.store.catalogue.get(s(p.id, 'id')); if (!e) throw new ProcessError(`catalogue entry ${p.id} not found`, 'NOT_FOUND'); return e })
    o('catalogue.stats', () => core.store.catalogue.stats())
    o('catalogue.scan', p => core.catalogue.scan(s(p.project_id, 'project_id'), opt(p.actor) ?? actor(), Array.isArray(p.roots) ? (p.roots as string[]) : undefined, num(p.max_depth) !== undefined ? { maxDepth: num(p.max_depth)! } : {}))
    o('catalogue.write_index', p => core.catalogue.writeIndex(s(p.project_id, 'project_id'), opt(p.actor) ?? actor()))
    o('roles.list', () => core.specialists.listRoles())
    o('roles.reload', () => core.specialists.reload())
    o('roles.get', p => { const r = core.specialists.role(s(p.role, 'role')); return { ...r, prompt: core.specialists.rolePrompt(r.role), guideline_hash: core.specialists.guidelineHash(), instances: core.specialists.listInstances({ role: r.role }).map(i => ({ id: i.id, display_name: i.display_name, project_id: i.project_id, tier: i.tier ?? null })) } })
    o('personas.prompt', p => ({ id: s(p.id, 'id'), prompt: core.specialists.personaPrompt(s(p.id, 'id')) }))
    o('personas.list', p => core.specialists.listInstances({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.role) ? { role: opt(p.role)! } : {}) }))
    o('personas.create', p => core.specialists.createInstance({ created_by: opt(p.actor) ?? actor(), role: s(p.role, 'role'), project_id: s(p.project_id, 'project_id'), character_id: s(p.character_id, 'character_id'), ...(opt(p.display_name) ? { display_name: opt(p.display_name)! } : {}), ...(num(p.seniority) !== undefined ? { seniority: num(p.seniority)! } : {}), ...(opt(p.character_md) ? { character_md: opt(p.character_md)! } : {}), ...(opt(p.provider) ? { provider: opt(p.provider)! } : {}), ...(opt(p.model) ? { model: opt(p.model)! } : {}) }))
    o('personas.get', p => core.store.personas.require(s(p.id, 'id')))
    o('personas.peers', p => core.specialists.peers(s(p.id, 'id')))
    o('personas.recall', p => core.specialists.recall(s(p.id, 'id'), s(p.query, 'query'), num(p.top_k) ?? 5))
    o('personas.remember', p => core.specialists.remember(s(p.id, 'id'), { title: s(p.title, 'title'), content: s(p.content, 'content'), ...(opt(p.kind) ? { kind: opt(p.kind)! } : {}), tags: Array.isArray(p.tags) ? (p.tags as string[]) : [] }))
    o('collab.topology', p => { const pid = s(p.project_id, 'project_id'); return { topology: core.collaboration.ensureTopology(pid) ?? null, versions: core.collaboration.versions(pid).map(v => ({ id: v.id, version: v.version, source: v.source, created_by: v.created_by, created_at: v.created_at, active: v.active, rationale: v.rationale, channels: v.channels, run_id: v.run_id ?? null })), runs: [...core.store.runs.list({ process_id: engine.companyProcessId('project_start'), project_id: pid }), ...core.store.runs.list({ process_id: engine.companyProcessId('topology_change'), project_id: pid })].sort((a, b) => b.created_at - a.created_at) } })
    o('collab.start_project', p => engine.ensureProjectStart(s(p.project_id, 'project_id')))
    o('collab.set', p => core.collaboration.set(s(p.project_id, 'project_id'), p.channels as never, opt(p.actor) ?? actor(), opt(p.rationale) ?? 'set by the human'))
    o('collab.messages', p => core.collaboration.messages(s(p.project_id, 'project_id'), { ...(opt(p.channel_id) ? { channel_id: opt(p.channel_id)! } : {}), ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(num(p.limit) !== undefined ? { limit: num(p.limit)! } : {}) }))
    o('collab.send', p => core.collaboration.send({ project_id: s(p.project_id, 'project_id'), from: opt(p.from) ?? 'human', text: s(p.text, 'text'), kind: (opt(p.kind) as never) ?? 'info', ...(opt(p.to) ? { to: opt(p.to)! } : {}), ...(opt(p.channel_id) ? { channel_id: opt(p.channel_id)! } : {}), ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(opt(p.in_reply_to) ? { in_reply_to: opt(p.in_reply_to)! } : {}) }))
    // One message with the thread it sits in: what a page about a single message needs, without reading a project's whole log.
    o('collab.message', p => {
      const msg = core.store.messages.get(s(p.id, 'id'))
      if (!msg) throw new ProcessError(`message ${p.id} not found`, 'NOT_FOUND')
      const parents: typeof msg[] = []
      for (let cur = msg.in_reply_to ? core.store.messages.get(msg.in_reply_to) : undefined, n = 0; cur && n < 10; n++) { parents.unshift(cur); cur = cur.in_reply_to ? core.store.messages.get(cur.in_reply_to) : undefined }
      const replies = core.store.messages.list({ in_reply_to: msg.id }, { orderBy: 'created_at ASC' })
      // `topology`, not `ensureTopology`: this op is polled, and a read must not mint a default topology as a side effect.
      const topology = core.collaboration.topology(msg.project_id)
      const channel = topology?.channels.find(c => c.id === msg.channel_id)
      const name = (ref: string) => core.operators.displayName(ref) ?? core.specialists.getInstance(ref)?.display_name ?? ref
      const people = [...new Set([msg.from, ...(msg.to ? [msg.to] : []), ...parents.flatMap(m => [m.from, ...(m.to ? [m.to] : [])]), ...replies.flatMap(m => [m.from, ...(m.to ? [m.to] : [])]), ...(channel?.members ?? [])])]
      return {
        message: msg, parents, replies,
        project_id: msg.project_id, project_name: core.store.projects.get(msg.project_id)?.display_name ?? msg.project_id,
        channel: channel ? { id: channel.id, name: channel.name, kind: channel.kind, members: channel.members } : null,
        names: Object.fromEntries(people.map(a => [a, name(a)])),
        artefacts: msg.artefact_ids.map(id => core.store.artefacts.get(id)).filter(Boolean).map(a => ({ id: a!.id, title: a!.title, kind: a!.kind })),
        // A reply the company failed to write is why this page is usually opened: say so here rather than only in the inbox.
        // Scoped to the project rather than to the newest failures, so an old failure is still named on its own message.
        failures: core.store.jobs.list({ status: 'failed', project_id: msg.project_id }, { orderBy: 'created_at DESC' }).filter(j => j.ref.message_id === msg.id).map(j => ({ id: j.id, title: j.title, error: j.error ?? '', at: j.updated_at })),
        // Whether anybody is actually going to answer, in the scheduler's own terms: it answers a `request` or a `handoff`
        // addressed to a persona, and only with auto-reply on. A reply that already failed is not scheduled again.
        awaits_reply: core.scheduler.needsReply(msg) && replies.length === 0 && core.config.collaboration.autoReply,
        // Whether the human may write here at all: a reply is routed through a channel both actors are in, and the human is
        // not in every channel. Saying so here keeps the console from offering a button that can only fail.
        human_can_reach: msg.from === 'human' || core.collaboration.contacts(msg.project_id, 'human').some(c => c.actor === msg.from),
      }
    })
    o('collab.request_change', p => core.collaboration.requestChange({ project_id: s(p.project_id, 'project_id'), requested_by: opt(p.actor) ?? actor(), rationale: s(p.rationale, 'rationale'), channels: p.channels as never }))
    // `text_chars` cuts each text to that many characters (`text_cut: true` says so); a graph of a thousand messages
    // wants who wrote to whom and when, and reads one text at a time through `collab.message`. On the box the
    // uncut thousand were 3.1 MB.
    // `actor` keeps the messages one persona sent or received, before the limit cuts: on the box one project writes
    // 90% of the traffic, and the newest thousand held nothing of a quieter project's personas who spoke four days ago.
    // It widens the window rather than removing it — every row of `messages` is parsed and schema-checked on this
    // thread, uncut, and the whole table is not something a screen may ask for.
    // A channel message has no `to`, and a persona that only listens on a group is reached by it all the same, so
    // the actor's channels are resolved from the active topologies and counted as theirs.
    o('collab.messages_all', p => {
      const stage = opt(p.stage_id); const cut = num(p.text_chars); const who = opt(p.actor); const limit = num(p.limit) ?? 500
      const mine = who ? new Set(core.store.topologies.list({ active: 1 }).flatMap(t => channelsFor(t, who).map(c => `${t.project_id}/${c.id}`))) : undefined
      const touches = (m: { from: string; to?: string | undefined; project_id?: string | undefined; channel_id?: string | undefined }): boolean =>
        !who || m.from === who || m.to === who || (!m.to && mine!.has(`${m.project_id}/${m.channel_id}`))
      const list = core.store.messages.list({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}) }, { orderBy: 'created_at DESC', limit: who ? Math.min(limit * 40, ACTOR_SCAN_LIMIT) : limit * 4 })
        .filter(m => touches(m) && (p.all === true || opt(p.project_id) || core.operators.reaches(m.project_id))).slice(0, limit).reverse()
      const scoped = stage ? list.filter(m => m.stage_id === stage) : list
      return cut ? scoped.map(m => m.text.length > cut ? { ...m, text: m.text.slice(0, cut), text_cut: true } : m) : scoped
    })
    o('collab.topologies_all', () => { for (const pr of core.store.projects.list()) core.collaboration.ensureTopology(pr.id); return core.store.topologies.list({ active: 1 }) })
    o('collab.workers', p => core.collaboration.workers(s(p.run_id, 'run_id')))
    o('guidelines.list', () => core.guidelines.listAll().map(g => ({ ...g, body_md: undefined, references: core.guidelines.references(g.guideline_id) })))
    o('guidelines.get', p => { if (opt(p.hash) && !opt(p.id)) { const snap = core.specialists.guidelineSnapshot(opt(p.hash)); if (!snap) throw new ProcessError(`no guideline snapshot for hash ${opt(p.hash)}`, 'NOT_FOUND'); return snap } const g = core.guidelines.get(s(p.id, 'id'), opt(p.version)); if (!g) throw new ProcessError(`guideline ${p.id} not found`, 'NOT_FOUND'); return { ...g, versions: core.guidelines.versions(g.guideline_id).map(v => ({ version: v.version, current: v.current, status: v.status, created_at: v.created_at, created_by: v.created_by, change_summary: v.change_summary, source: v.source, run_id: v.run_id ?? null })), references: core.guidelines.references(g.guideline_id) } })
    o('guidelines.diff', p => { const a = core.guidelines.get(s(p.id, 'id'), s(p.from, 'from')); const b = core.guidelines.get(s(p.id, 'id'), s(p.to, 'to')); if (!a || !b) throw new ProcessError('version not found', 'NOT_FOUND'); return { from: a.version, to: b.version, lines: lineDiff(a.body_md.split('\n'), b.body_md.split('\n')), applies_from: a.applies_to, applies_to: b.applies_to } })
    o('guidelines.request_change', p => core.guidelines.requestChange({ requested_by: opt(p.actor) ?? actor(), rationale: s(p.rationale, 'rationale'), change: s(p.change, 'change'), ...(opt(p.guideline_id) ? { guideline_id: opt(p.guideline_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }))
    o('guidelines.retire', p => core.guidelines.requestRetire({ guideline_id: s(p.guideline_id, 'guideline_id'), requested_by: opt(p.actor) ?? actor(), reason: s(p.reason, 'reason') }))
    o('guidelines.set', p => core.guidelines.put({ guideline_id: s(p.guideline_id, 'guideline_id'), version: s(p.version, 'version'), title: s(p.title, 'title'), body_md: s(p.body_md, 'body_md'), applies_to: (p.applies_to as never) ?? { roles: [], processes: [], stages: [] }, ...(p.on_demand !== undefined ? { on_demand: Boolean(p.on_demand) } : {}), ...(Array.isArray(p.tags) ? { tags: p.tags as string[] } : {}), source: 'human', created_by: opt(p.actor) ?? actor(), change_summary: opt(p.change_summary) ?? 'edited by the human' }))
    o('templates.set', p => core.templates.put({ template_id: s(p.template_id, 'template_id'), version: s(p.version, 'version'), title: s(p.title, 'title'), body_md: s(p.body_md, 'body_md'), applies_to: (p.applies_to as never) ?? { artefact_kinds: [], processes: [], stages: [], steps: [] }, ...(opt(p.kind) ? { kind: opt(p.kind)! } : {}), ...(opt(p.purpose) !== undefined ? { purpose: String(p.purpose) } : {}), scope: opt(p.project_id) ? 'project' : 'company', ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), source: 'human', created_by: opt(p.actor) ?? actor(), change_summary: opt(p.change_summary) ?? 'edited by the human' }))
    o('templates.list', p => (opt(p.project_id) ? core.templates.resolved(opt(p.project_id)!) : core.templates.listAll()).map(t => ({ ...t, body_md: undefined })))
    o('templates.get', p => { const t = opt(p.version) ? core.store.templates.get(`${s(p.id, 'id')}@${opt(p.project_id) ?? 'company'}@${opt(p.version)}`) : core.templates.current(s(p.id, 'id'), opt(p.project_id), Boolean(opt(p.strict))); if (!t) throw new ProcessError(`template ${p.id} not found`, 'NOT_FOUND'); return { ...t, versions: core.templates.versions(t.template_id, t.scope === 'project' ? t.project_id : undefined).map(v => ({ version: v.version, current: v.current, status: v.status, created_at: v.created_at, created_by: v.created_by, change_summary: v.change_summary, source: v.source, run_id: v.run_id ?? null })), company: t.scope === 'project' ? core.templates.current(t.template_id) ?? null : null, adaptations: core.store.templates.list({ template_id: t.template_id, current: 1, status: 'active' }).filter(x => x.scope === 'project').map(x => ({ project_id: x.project_id, version: x.version })) } })
    o('templates.diff', p => { const a = core.store.templates.get(s(p.from, 'from')); const b = core.store.templates.get(s(p.to, 'to')); if (!a || !b) throw new ProcessError('template version not found', 'NOT_FOUND'); return { from: a.id, to: b.id, lines: lineDiff(a.body_md.split('\n'), b.body_md.split('\n')) } })
    o('templates.request_change', p => core.templates.requestChange({ requested_by: opt(p.actor) ?? actor(), rationale: s(p.rationale, 'rationale'), change: s(p.change, 'change'), ...(opt(p.template_id) ? { template_id: opt(p.template_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }))
    o('workspace.check', p => ({ ...core.workspace.check(s(p.project_id, 'project_id')), tree: core.workspace.tree(s(p.project_id, 'project_id')), requests: core.workspace.requests(s(p.project_id, 'project_id')) }))
    o('workspace.init', p => core.workspace.init(s(p.project_id, 'project_id'), opt(p.actor) ?? actor()))
    o('workspace.commit', p => core.workspace.commit(s(p.project_id, 'project_id'), opt(p.message) ?? 'manual commit from the console', opt(p.actor) ?? actor()))
    // One held write, with the project folder it wants to leave and the run that asked: what the decision needs, on its own page.
    o('workspace.request', p => {
      const rec = core.store.writeRequests.get(s(p.id, 'id'))
      if (!rec) throw new ProcessError(`write request ${p.id} not found`, 'NOT_FOUND')
      const project = core.store.projects.get(rec.project_id)
      // The refusal this one asks again about travels with it: deciding an appeal means reading what was refused and
      // what the persona says has changed, on one page, without hunting for the older request.
      const refused = rec.supersedes ? core.store.writeRequests.get(rec.supersedes) : undefined
      return {
        ...rec, project_name: project?.display_name ?? rec.project_id, root: core.workspace.check(rec.project_id).root, explaining: core.workspace.explaining(rec),
        ...(refused ? { refused: { id: refused.id, decided_by: refused.decided_by ?? '', decision_reason: refused.decision_reason ?? '', at: refused.updated_at } } : {}),
      }
    })
    // The `why` is empty on every held write, because nothing ever asked for one. These two ask, detached from the
    // persona's own step: what it says here never returns to the work it is parked in.
    // Unprotecting is a person's alone from here; the company changes the list through a `Protection proposal`.
    o('workspace.protected_dirs', p => core.workspace.protectedDirs(s(p.project_id, 'project_id')).map(d => ({ path: d.path, jury: d.jury, reason: d.reason })))
    o('workspace.set_protected_dirs', p => core.workspace.setProtectedDirs(s(p.project_id, 'project_id'), (Array.isArray(p.dirs) ? p.dirs : []) as { path: string; jury?: string[]; reason?: string }[], opt(p.actor) ?? actor()).protected_dirs)
    // A claim carries a stated intent, so it needs no "ask why" — but a person may still want to ask, and a blocked
    // claim's interesting question belongs to whoever blocked it.
    o('workspace.claim', p => {
      const run = core.store.runs.require(s(p.id, 'id'))
      if (run.process_id !== 'write-claim') throw new ProcessError(`${p.id} is not a write claim`, 'NOT_FOUND')
      return { id: run.id, state: run.state, project_id: run.project_id ?? null, dir: run.run_context.claim_dir ?? null, path: run.run_context.claim_path ?? null, intent: run.run_context.claim_intent ?? '', actor: run.run_context.claim_actor ?? '', chat: run.run_context.claim_chat ?? [], voices: core.workspace.claimVoices(run), created_at: run.created_at }
    })
    o('workspace.chat_claim', p => core.workspace.chatClaim(s(p.id, 'id'), s(p.to, 'to'), s(p.text, 'text')))
    o('workspace.explain_write', p => core.workspace.requestExplanation(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('workspace.chat_write', p => core.workspace.chatWrite(s(p.id, 'id'), s(p.text, 'text')))
    o('workspace.decide_write', p => core.workspace.decideWrite(s(p.id, 'id'), s(p.outcome, 'outcome') as 'approved' | 'rejected', opt(p.actor) ?? actor(), opt(p.reason) ?? '', opt(p.scope) === 'subtree' ? 'subtree' : 'path'))
    o('memory.list', p => core.memory.list({ ...(opt(p.owner) ? { owner: opt(p.owner)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.scope) ? { scope: opt(p.scope) as never } : {}), ...(opt(p.status) ? { status: opt(p.status) as never } : {}), ...(opt(p.created_by) ? { created_by: opt(p.created_by)! } : {}), ...(opt(p.persona) ? { persona: opt(p.persona)! } : {}) }, num(p.limit) ?? 200))
    o('memory.cohort', p => core.memory.cohortMemories(s(p.project_id, 'project_id')))
    o('memory.act', p => core.memory.act(opt(p.actor) ?? actor(), { action: s(p.action, 'action') as never, reason: opt(p.reason) ?? 'from the console', ...(opt(p.memory_id) ? { memory_id: opt(p.memory_id)! } : {}), ...(Array.isArray(p.memory_ids) ? { memory_ids: p.memory_ids as string[] } : {}), ...(opt(p.title) ? { title: opt(p.title)! } : {}), ...(opt(p.content) ? { content: opt(p.content)! } : {}), ...(opt(p.scope) ? { scope: opt(p.scope) as never } : {}), ...(num(p.significance) !== undefined ? { significance: num(p.significance)! } : {}) }))
    o('memory.promote', p => { const m = core.store.knowledge.get(s(p.id, 'id')); if (!m) throw new ProcessError(`memory ${p.id} not found`, 'NOT_FOUND'); const next = core.store.knowledge.save({ ...m, scope: 'global', owner: undefined as never, specificity: 'general', stage_id: undefined as never, process_id: undefined as never, significance: Math.max(0.9, num(p.significance) ?? m.significance), source: 'promotion', tags: m.tags.filter(t => t !== 'global_candidate'), origin: { ...m.origin, promoted_by: opt(p.actor) ?? actor(), promoted_from: m.scope } }); core.record('memory/promoted-global', opt(p.actor) ?? actor(), { memory_id: m.id, title: m.title, from_scope: m.scope, significance: next.significance, reason: opt(p.reason) ?? '' }, { kind: 'persona', id: m.owner ?? m.created_by }); return next })
    o('memory.review', p => core.memory.startReview(s(p.project_id, 'project_id'), opt(p.actor) ?? actor(), [opt(p.reason) ?? 'requested by the human']))
    o('memory.due', () => core.memory.due())
    o('processes.request_change', p => core.memory.proposeProcessChange({ process_id: s(p.process_id, 'process_id'), requested_by: opt(p.actor) ?? actor(), rationale: s(p.rationale, 'rationale'), change: s(p.change, 'change'), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}) }))
    o('models.tiers', () => ({ tiers: core.models.tiers, primary: core.models.primary, fallback: core.models.fallback ?? null, utility: core.models.utility ?? null, pending: core.staffing.pending() }))
    // -- settings ------------------------------------------------------------------------
    // The console's write surface. Endpoint fields live in the harness `llm-pi-ai` section and credential values in
    // `ctx.credentials`; CompanAI stores only policy (docs/adr/0001-settings-ownership-split.md). Every write is a
    // human act and is audited — never with a credential value in the payload.
    o('settings.describe', async () => {
      const rows = core.backends.describe().map(d => ({ ns: d.ns, schema: d.schema, value: d.value, base: d.base ?? null, user: d.user ?? null, applies: d.applies, revision: d.revision }))
      const profiles = core.backends.profiles()
      const endpoints = await Promise.all(core.endpoints.list().map(async e => ({
        route: e.route,
        policy: e.policy,
        health: { down: e.down, since: e.since, failures: e.failures, last_error: e.lastError ?? null },
        allowance: e.allowance,
        profile: profiles[e.route] ?? null,
        credential: profiles[e.route]?.apiKeyEnv ? await core.backends.credentialState(profiles[e.route]!.apiKeyEnv!) : null,
      })))
      return {
        namespaces: rows,
        endpoints,
        tiers: core.models.tiers,
        default_tier: core.models.defaultTier.name,
        utility_tier: core.models.utilityTier.name,
        boot_only: BOOT_ONLY_FIELDS,
        restart_fields: RESTART_FIELDS,
        embedding_mode: embeddingMode(core.config.embeddings),
        available: core.backends.available,
      }
    })
    // What the company has written, measured when the screen asks. `dbstat` scans the database, so this is never
    // on the page-wide tick — a read the console polls would sweep the volume every few seconds.
    o('settings.disk', () => diskUsage(core.paths, core.store.db))
    o('settings.mutate', async p => {
      const ns = s(p.ns, 'ns')
      const ops = Array.isArray(p.ops) ? p.ops as { op: 'set' | 'unset'; path: string[]; value?: unknown }[] : []
      if (!ops.length) throw new ProcessError('ops required', 'BAD_REQUEST')
      for (const op of ops) {
        if (!Array.isArray(op.path) || !op.path.length || op.path.some(part => typeof part !== 'string')) throw new ProcessError('each op needs a non-empty path of strings', 'BAD_REQUEST')
        if (op.op !== 'set' && op.op !== 'unset') throw new ProcessError(`unknown op ${String(op.op)}`, 'BAD_REQUEST')
        if (ns === COMPANAI_NS && (BOOT_ONLY_FIELDS as readonly string[]).includes(op.path[0]!)) throw new ProcessError(`${op.path[0]} is resolved at boot and cannot be changed from the console`, 'NOT_ALLOWED')
      }
      // The cross-field rules, checked against what the write would produce. A tier left with no enabled endpoint
      // is a company that cannot staff a stage, and the schema cannot say so on its own.
      if (ns === COMPANAI_NS) checkCompanaiWrite(core.config, ops)
      await core.backends.mutate(ns, ops.map(op => (op.op === 'set' ? { op: 'set', path: op.path, value: op.value } : { op: 'unset', path: op.path })), num(p.revision))
      core.record('settings/changed', opt(p.actor) ?? actor(), { ns, paths: ops.map(op => `${op.op} ${op.path.join('.')}`) })
      return { ok: true }
    })
    o('endpoints.list', () => ({ endpoints: core.endpoints.list(), profiles: core.backends.profiles() }))
    o('endpoints.save', async p => {
      const route = s(p.route, 'route')
      if (!/^[a-z][a-z0-9-]*$/.test(route)) throw new ProcessError('an endpoint route is a lowercase slug (letters, digits, hyphens); it is the endpoint\'s identity and is never renamed', 'BAD_REQUEST')
      const profile = p.profile && typeof p.profile === 'object' ? p.profile as Record<string, unknown> : undefined
      if (!profile) throw new ProcessError('profile required', 'BAD_REQUEST')
      await core.backends.writeProfile(route, profile, num(p.revision))
      core.record('settings/changed', opt(p.actor) ?? actor(), { ns: LLM_NS, paths: [`set providers.${route}`], fields: Object.keys(profile) })
      return { ok: true }
    })
    o('endpoints.delete', async p => {
      const route = s(p.route, 'route')
      for (const tier of core.models.tiers) if (tier.candidates.some(c => c.provider === route)) throw new ProcessError(`endpoint ${route} is still a candidate of tier ${tier.name}`, 'NOT_ALLOWED')
      await core.backends.writeProfile(route, undefined, num(p.revision))
      core.record('settings/changed', opt(p.actor) ?? actor(), { ns: LLM_NS, paths: [`unset providers.${route}`] })
      return { ok: true }
    })
    // Either an endpoint that already has a profile (`route`), or the fields typed into the console before the
    // first save (`base_url`, with `api_key_env` or a key typed in the form) — the console's "ask the endpoint for
    // its models" button runs before there is a `providers.<route>` row to read. A key in the payload is used for
    // the one call and is neither stored nor audited.
    o('endpoints.test', async p => {
      const timeoutMs = num(p.timeout_ms) ?? core.config.health.probeTimeoutMs
      const baseURL = opt(p.base_url)
      if (baseURL) {
        const profile = { baseURL, models: [], ...(opt(p.api_key_env) ? { apiKeyEnv: opt(p.api_key_env)! } : {}) }
        const result = await core.backends.probeProfile(profile, timeoutMs, opt(p.api_key))
        const route = opt(p.route)
        if (result.ok && route && core.backends.profile(route)) core.endpoints.markSuccess(route)
        return result
      }
      const route = s(p.route, 'route')
      const result = await core.backends.probe(route, timeoutMs)
      if (result.ok) core.endpoints.markSuccess(route)
      return result
    })
    o('credentials.describe', async p => {
      const refs = Array.isArray(p.refs) ? (p.refs as string[]) : [s(p.ref, 'ref')]
      return { credentials: await Promise.all(refs.map(ref => core.backends.credentialState(ref))) }
    })
    o('credentials.set', async p => {
      const ref = s(p.ref, 'ref')
      await core.backends.setCredential(ref, s(p.value, 'value'))
      core.record('credentials/changed', opt(p.actor) ?? actor(), { ref, action: 'set' })
      return core.backends.credentialState(ref)
    })
    o('credentials.unset', async p => {
      const ref = s(p.ref, 'ref')
      await core.backends.unsetCredential(ref)
      core.record('credentials/changed', opt(p.actor) ?? actor(), { ref, action: 'unset' })
      return core.backends.credentialState(ref)
    })
    o('models.set_tier', p => core.staffing.set(s(p.id, 'id'), s(p.tier, 'tier'), opt(p.actor) ?? actor(), opt(p.reason) ?? ''))
    o('models.request', p => core.staffing.request(s(p.id, 'id'), s(p.direction, 'direction') as 'up' | 'down', opt(p.reason) ?? '', opt(p.actor) ?? actor(), opt(p.run_id)))
    o('models.decide', p => core.staffing.decide(s(p.id, 'id'), s(p.outcome, 'outcome') as 'approved' | 'rejected', opt(p.decided_by) ?? actor(), opt(p.reason) ?? ''))
    o('models.requests', p => core.store.modelRequests.list({ ...(opt(p.instance_id) ? { instance_id: opt(p.instance_id)! } : {}), ...(opt(p.status) ? { status: opt(p.status)! } : {}) }, { orderBy: 'created_at DESC', limit: 100 }))
    o('personas.promote', p => core.specialists.promote(s(p.knowledge_id, 'knowledge_id'), opt(p.actor) ?? core.config.roles.defaultAddressee))
    o('meetings.list', p => meetings.list({ ...(opt(p.status) ? { status: opt(p.status)! } : {}) }))
    o('meetings.get', p => ({ meeting: meetings.meeting(s(p.id, 'id')), turns: meetings.turns(s(p.id, 'id')), working: meetings.workingOn(s(p.id, 'id')), deltas: meetings.deltas(s(p.id, 'id')), artefacts: core.store.artefacts.list({ meeting_id: s(p.id, 'id') }, { orderBy: 'created_at ASC' }).map(({ content, ...a }) => ({ ...a, chars: content.length })), jobs: core.store.jobs.list({ meeting_id: s(p.id, 'id') }, { orderBy: 'created_at DESC' }) }))
    o('meetings.meet_now', p => meetings.meetNow({ agenda_md: s(p.agenda_md, 'agenda_md'), participants: Array.isArray(p.participants) ? (p.participants as string[]) : s(p.participants, 'participants').split(','), ...(opt(p.title) ? { title: opt(p.title)! } : {}), created_by: opt(p.created_by) ?? actor(), ...(opt(p.linked_run_id) ? { linked_run_id: opt(p.linked_run_id)! } : {}), ...(opt(p.linked_proposal_id) ? { linked_proposal_id: opt(p.linked_proposal_id)! } : {}), ...(opt(p.linked_process_id) ? { linked_process_id: opt(p.linked_process_id)! } : {}), ...(opt(p.linked_guideline_id) ? { linked_guideline_id: opt(p.linked_guideline_id)! } : {}), ...(opt(p.linked_template_id) ? { linked_template_id: opt(p.linked_template_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.purpose) ? { purpose: opt(p.purpose) as never } : {}) }))
    o('meetings.schedule', p => meetings.schedule({ agenda_md: s(p.agenda_md, 'agenda_md'), participants: Array.isArray(p.participants) ? (p.participants as string[]) : s(p.participants, 'participants').split(','), ...(p.contributors ? { contributors: Array.isArray(p.contributors) ? (p.contributors as string[]) : String(p.contributors).split(',') } : {}), ...(opt(p.title) ? { title: opt(p.title)! } : {}), created_by: opt(p.created_by) ?? actor(), ...(opt(p.linked_run_id) ? { linked_run_id: opt(p.linked_run_id)! } : {}), ...(opt(p.linked_proposal_id) ? { linked_proposal_id: opt(p.linked_proposal_id)! } : {}), ...(opt(p.linked_process_id) ? { linked_process_id: opt(p.linked_process_id)! } : {}), ...(opt(p.linked_guideline_id) ? { linked_guideline_id: opt(p.linked_guideline_id)! } : {}), ...(opt(p.linked_template_id) ? { linked_template_id: opt(p.linked_template_id)! } : {}), ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.purpose) ? { purpose: opt(p.purpose) as never } : {}), ...(num(p.scheduled_at) !== undefined ? { scheduled_at: num(p.scheduled_at)! } : {}), ...(p.settings ? { settings: p.settings as never } : {}), ...(p.prepare === false ? { prepare: false } : {}) }))
    o('meetings.prepare', p => { const { job } = meetings.prepare(s(p.id, 'id'), opt(p.actor) ?? actor()); return { job } })
    o('meetings.prep_round', p => { const { job } = meetings.runRound(s(p.id, 'id'), opt(p.actor) ?? actor()); return { job } })
    o('meetings.start', p => meetings.start(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('meetings.invite', p => meetings.invite(s(p.id, 'id'), s(p.participant, 'participant'), opt(p.actor) ?? actor()))
    o('meetings.remove', p => meetings.remove(s(p.id, 'id'), s(p.participant, 'participant'), opt(p.actor) ?? actor()))
    o('meetings.dm', p => { const { turn } = meetings.dm(s(p.id, 'id'), s(p.to, 'to'), s(p.text, 'text'), opt(p.speaker) ?? 'human'); return { turn } })
    o('meetings.people', p => meetings.people(s(p.id, 'id')))
    o('meetings.say', p => { const { turn, round } = meetings.say(s(p.id, 'id'), s(p.text, 'text'), opt(p.speaker) ?? 'human'); return { turn, round } })
    o('meetings.turns', p => meetings.turns(s(p.id, 'id'), num(p.since_seq) ?? 0))
    o('meetings.derive_goal', p => meetings.deriveGoal(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('meetings.close', p => meetings.close(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('meetings.delete', p => { const id = s(p.id, 'id'); if (p.confirm !== id) throw new ProcessError(`type the meeting id "${id}" as confirm to remove it`, 'BAD_REQUEST'); return engine.removeMeeting(id, actor(), opt(p.reason) ?? '') })
    o('meetings.reopen', p => meetings.reopen(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('meetings.cancel', p => meetings.cancel(s(p.id, 'id'), opt(p.actor) ?? actor(), opt(p.reason) ?? ''))
    o('deltas.reject', p => meetings.rejectDelta(s(p.id, 'id'), opt(p.actor) ?? actor()))
    o('deltas.list', p => core.store.deltas.list({ ...(opt(p.status) ? { status: opt(p.status)! } : {}) }, { orderBy: 'created_at DESC', limit: 200 }))
    o('jobs.list', p => core.store.jobs.list({ ...(opt(p.status) ? { status: opt(p.status)! } : {}) }, { orderBy: 'created_at DESC', limit: num(p.limit) ?? 100 }))
    o('jobs.get', p => core.store.jobs.require(s(p.id, 'id')))
    // A failed job's Inbox row has no other way out: a reply that failed for a reason now fixed would sit there for
    // good, since nothing later succeeds in its place. Dismissing keeps the job, its error and its trace.
    o('jobs.dismiss', p => {
      const job = core.store.jobs.require(s(p.id, 'id'))
      if (job.status !== 'failed') throw new ProcessError(`job ${job.id} is ${job.status}; only a failed job can be dismissed`, 'BAD_STATE')
      const by = actor(), reason = opt(p.reason) ?? ''
      const updated = core.store.jobs.put({ ...job, dismissed: { by, at: Date.now(), reason } })
      core.record('job/dismissed', by, { job_id: job.id, kind: job.kind, title: job.title, error: job.error ?? null, reason }, { kind: 'job', id: job.id })
      return updated
    })
    o('audit.list', p => core.store.audit.list({ ...(num(p.since_seq) !== undefined ? { since_seq: num(p.since_seq)! } : {}), ...(num(p.before_seq) !== undefined ? { before_seq: num(p.before_seq)! } : {}), ...(opt(p.type) ? { type: opt(p.type)! } : {}), ...(opt(p.ref_id) ? { ref_id: opt(p.ref_id)! } : {}), limit: num(p.limit) ?? 500, ...(p.desc ? { desc: true } : {}) }))
    o('audit.verify', () => core.store.audit.verify())
    o('processes.tool_sets', () => engine.listToolSets())
    o('processes.company_roles', () => engine.listCompanyRoles())
    o('roles.capabilities', () => core.specialists.listCapabilities())
    o('gates.types', () => ({ types: core.gateTypes, default_jury: core.config.defaultJury, human: core.config.roles }))
    o('meetings.purposes', () => meetings.purposes())
    o('jobs.trace', p => core.jobTrace(s(p.id, 'id')))
    // Harness tools the personas can be given (role front matter `tools:`); names not in this list are dropped silently.
    o('tools.available', () => ({ tools: this.ctx.tools.schemas().map(t => t.name).sort(), roles: core.specialists.listRoles().map(r => ({ role: r.role, tools: r.tools, missing: r.tools.filter(t => !this.ctx.tools.get(t)) })) }))
    o('store.doctor', () => ({ ...core.store.doctor(), pools: core.runner.poolStats(), activity: Object.fromEntries(core.scheduler.activity) }))
    // -- console composites ------------------------------------------------------------------
    o('operators.me', () => { const me = core.operators.current(); return { operator: me ?? null, identity_enabled: core.config.identity.enabled, logout_url: core.operators.logoutUrl(), ...(me?.level === 'admin' ? { admin_group: core.config.identity.adminGroup } : {}) } })
    // The roster is everyone's; the sign-in name behind it is not, so a member sees names and levels only.
    o('operators.list', () => { const me = core.operators.current(); return core.operators.list().map(op => op.id === me?.id || me?.level === 'admin' ? op : { ...op, external_name: undefined, watching: undefined }) })
    const self = () => { const op = core.operators.current(); if (!op) throw new ProcessError('watching is an Operator\'s own; identity is off', 'BAD_REQUEST'); return op.id }
    o('operators.watch', p => core.operators.watch(self(), s(p.project_id, 'project_id')))
    o('operators.unwatch', p => core.operators.unwatch(self(), s(p.project_id, 'project_id')))
    o('operators.rebind', p => core.operators.rebind(s(p.id, 'id'), s(p.external_name, 'external_name')))
    o('operators.set_disabled', p => core.operators.setDisabled(s(p.id, 'id'), Boolean(p.disabled)))
    o('inbox.list', p => inbox(core, engine, decisions, meetings).filter(i => p.all === true || core.operators.reaches(i.project_id)))
    // -- timetables (ADR 0042): where a process starts itself, and the one-offs somebody booked --------------------
    o('timetables.list', p => {
      const rows = core.timetables.list({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.process_id) ? { process_id: opt(p.process_id)! } : {}) })
      return rows.map(row => { const proc = core.store.processes.get(row.process_id); return { ...row, display_name: proc?.display_name ?? row.process_id, kind: proc?.kind ?? 'project', timetable: (proc?.timetable ?? []).map(e => ({ ...e, what: describeTimetableEntry(e), next_due: row.entries[e.id]?.next_due ?? null })) } })
    })
    o('timetables.upcoming', p => core.timetables.upcoming({ ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(num(p.until) !== undefined ? { until: num(p.until)! } : {}) }))
    o('timetables.arm', p => core.timetables.arm(s(p.process_id, 'process_id'), opt(p.project_id), opt(p.actor) ?? actor()))
    o('timetables.pause', p => core.timetables.pause(s(p.process_id, 'process_id'), opt(p.project_id), opt(p.actor) ?? actor()))
    o('timetables.book', p => {
      // `in` (a duration such as 4h) or `due` (epoch ms or a date-time in the Company time zone).
      const now = Date.now()
      const due = opt(p.in) ? now + parseDuration(opt(p.in)!) : num(p.due) ?? (opt(p.due) ? resolveLocalDateTime(opt(p.due)!, core.config.companyTimeZone) : undefined)
      if (due === undefined) throw new ProcessError('in or due required', 'BAD_REQUEST')
      return core.timetables.book(s(p.process_id, 'process_id'), opt(p.project_id), due, opt(p.actor) ?? actor(), { ...(opt(p.brief) ? { brief: opt(p.brief)! } : {}) }, now)
    })
    o('timetables.cancel', p => core.timetables.cancelBooking(s(p.process_id, 'process_id'), opt(p.project_id), s(p.booking_id, 'booking_id'), opt(p.actor) ?? actor()))
    o('timetables.acknowledge', p => core.timetables.acknowledge(s(p.process_id, 'process_id'), opt(p.project_id), s(p.entry_id, 'entry_id'), opt(p.actor) ?? actor()))
    o('timeline.list', p => timeline(core, num(p.from), num(p.to), { ...(opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}), ...(opt(p.run_id) ? { run_id: opt(p.run_id)! } : {}), ...(p.all === true || opt(p.project_id) || opt(p.run_id) ? {} : { watched: (id?: string) => core.operators.reaches(id) }) }))
    o('projects.overview', p => {
      const id = s(p.id, 'id')
      // List rows: the page lists them and never reads their working state, which on the box was most of the answer.
      const all = engine.listRuns({ project_id: id }).map(read.runListRow)
      // Finished housekeeping is a count on the page, never a row: on the box it was 314 of a project's 349 rows.
      const runs = all.filter(r => !r.housekeeping || (!r.finished && r.state !== 'failed'))
      const hk = all.filter(r => r.housekeeping)
      const housekeeping = { total: hk.length, active: hk.filter(r => !r.finished && r.state !== 'failed').length, failed: hk.filter(r => r.state === 'failed').length, by_process: countBy(hk, r => r.process_id) }
      const project = core.store.projects.get(id)
      // Spend is what the ledger booked to the project (runs, meetings, ad hoc chats of its personas); before the ledger
      // carried project ids only runs were attributable, so old projects fall back to the sum of their runs.
      const booked = core.projectSpend(id)
      const spent = booked || all.reduce((acc, r) => acc + core.runSpend(r.id), 0)
      const runIds = new Set(all.map(r => r.id))
      return { project: project ?? { id, display_name: id }, runs, housekeeping, personas: core.specialists.listInstances({ project_id: id }), meetings: meetings.list().filter(m => m.project_id === id), pending: decisions.pending().filter(pp => runIds.has(pp.run_id)).map(pp => briefProposal(core, pp)), artefacts: core.store.artefacts.list({ project_id: id }, { orderBy: 'created_at DESC', limit: 50 }).map(a => ({ id: a.id, title: a.title, kind: a.kind, stage_id: a.stage_id, run_id: a.run_id, created_by: a.created_by, created_at: a.created_at })), spent_usd: spent,
        ...(project?.kind === 'leit' ? { month_spent_usd: core.projectSpend(id, Companai.monthStart()), catalogue: { total: core.store.catalogue.count({ project_id: id }), annotated: core.store.catalogue.count({ project_id: id, annotated: true }) } } : {}) }
    })
    // -- one project's history: who did what, in order, each row a click into the work itself ----------------------
    o('projects.activity', p => projectActivity(core, s(p.id, 'id'), num(p.limit) ?? 200))
    o('personas.activity', p => {
      const id = s(p.id, 'id')
      const artefacts = core.store.artefacts.list({ created_by: id }, { orderBy: 'created_at DESC', limit: 50 })
      const steps = core.store.stepRuns.list({}, { orderBy: 'created_at DESC', limit: 500 }).filter(st => st.actor === id).slice(0, 50)
      const votes = core.store.proposals.list({}, { orderBy: 'created_at DESC', limit: 200 }).flatMap(pp => (pp.jury?.votes ?? []).filter(v => v.instance_id === id).map(v => ({ proposal_id: pp.id, stage_id: pp.stage_id, vote: v.vote, rationale: v.rationale, created_at: pp.jury!.ran_at })))
      const turns = core.store.turns.list({}, { orderBy: 'created_at DESC', limit: 500 }).filter(t => t.speaker === id).slice(0, 50)
      const stageOf = (st: { stage_run_id: string }) => core.store.stageRuns.get(st.stage_run_id)?.stage_id ?? null
      return { persona: core.store.personas.require(id), model_requests: core.store.modelRequests.list({ instance_id: id }, { orderBy: 'created_at DESC', limit: 20 }), tiers: core.models.tiers, artefacts: artefacts.map(a => ({ id: a.id, title: a.title, kind: a.kind, run_id: a.run_id, stage_id: a.stage_id, created_at: a.created_at })), steps: steps.map(st => ({ ...st, stage_id: stageOf(st), process_id: core.store.runs.get(st.run_id)?.process_id ?? null, artefacts: st.artefact_ids.map(aid => ({ id: aid, title: core.store.artefacts.get(aid)?.title ?? aid, kind: core.store.artefacts.get(aid)?.kind ?? null })) })), votes, turns, spent_usd: core.store.ledger.sumActor(id) }
    })
    // -- scheduling (the Ops scheduling panel): who is Busy, what the Endpoints make turns wait, what the cap parked ----
    o('schedule.load', () => {
      const steps = core.store.stepRuns.list({}, { orderBy: 'created_at DESC', limit: 400 })
      const measured = steps.filter(st => st.waited_ms !== undefined || st.queued_ms !== undefined)
      // A step measured for one number and not the other counts only where it has a number: an unmeasured step is
      // absent, never a zero that flattens the average.
      const per = new Map<string, { actor: string; steps: number; waited_steps: number; queued_steps: number; waited_ms: number; queued_ms: number; worst_wait_ms: number; last_at: number }>()
      for (const st of measured) {
        const row = per.get(st.actor) ?? { actor: st.actor, steps: 0, waited_steps: 0, queued_steps: 0, waited_ms: 0, queued_ms: 0, worst_wait_ms: 0, last_at: 0 }
        row.steps++
        if (st.waited_ms !== undefined) { row.waited_steps++; row.waited_ms += st.waited_ms; row.worst_wait_ms = Math.max(row.worst_wait_ms, st.waited_ms) }
        if (st.queued_ms !== undefined) { row.queued_steps++; row.queued_ms += st.queued_ms }
        row.last_at = Math.max(row.last_at, st.ended_at ?? st.started_at)
        per.set(st.actor, row)
      }
      return {
        endpoints: core.runner.poolStats(),
        busy: [...core.scheduler.activity].map(([actor, a]) => ({ actor, ...a })),
        personas: [...per.values()].sort((a, b) => b.worst_wait_ms - a.worst_wait_ms),
        parked: core.scheduler.parkedCounts(),
        floor_ms: core.config.agents.backgroundFloorMs,
        drain_per_gap: core.config.agents.replyDrainPerGap,
        measured_steps: measured.length,
      }
    })
    // -- autonomy (what the company does when nobody is watching) --------------------------------------------------
    o('autonomy.state', () => ({
      enabled: core.config.autonomy,
      policy: core.config.autonomyPolicy,
      idle: autonomy.idle(),
      projects: autonomy.goalProjects().map((p: Project) => ({
        id: p.id, display_name: p.display_name, goal: p.goal ?? '', monthly_cap_usd: p.monthly_cap_usd ?? null,
        month_spent_usd: core.projectSpend(p.id, Companai.monthStart()),
        live_runs: core.store.runs.list({ project_id: p.id }).filter(r => ['held', 'running', 'executing', 'waiting_gate', 'waiting_project_start'].includes(r.state)).map(r => ({ id: r.id, process_id: r.process_id, state: r.state, stage_id: r.current_stage_id ?? null })),
      })),
      recent: core.store.audit.list({ type: 'autonomy/acted', desc: true, limit: 30 }).map(e => ({ ts: e.ts, ...(e.payload as Record<string, unknown>) })),
    }))
    o('autonomy.tick', () => autonomy.tick())
    o('budget.summary', () => ({ total_usd: core.store.ledger.total(), default_run_cap_usd: core.config.budget.defaultRunCapUsd, global_cap_usd: core.config.budget.globalCapUsd ?? null, pricing: core.pricing, providers: core.providerHealth(), models: core.models }))
    // -- usage (the Usage pane): tokens and spend over time, grouped by project, Endpoint or model ----------------------
    o('usage.series', p => {
      const group = (opt(p.group_by) ?? 'project') as 'project' | 'endpoint' | 'model'
      if (group !== 'project' && group !== 'endpoint' && group !== 'model') throw new ProcessError(`group_by must be project, endpoint or model, not "${group}"`, 'BAD_REQUEST')
      const bucket = opt(p.bucket) ?? 'auto'
      if (!['auto', 'hour', 'day', 'week'].includes(bucket)) throw new ProcessError(`bucket must be auto, hour, day or week, not "${bucket}"`, 'BAD_REQUEST')
      const result = core.store.ledger.series({
        group_by: group, bucket: bucket as 'auto',
        ...(num(p.since) !== undefined ? { since: num(p.since)! } : {}),
        ...(num(p.until) !== undefined ? { until: num(p.until)! } : {}),
        ...(num(p.offset_minutes) !== undefined ? { offset_minutes: num(p.offset_minutes)! } : {}),
        ...(p.project_id === null ? { project_id: null } : opt(p.project_id) ? { project_id: opt(p.project_id)! } : {}),
        ...(opt(p.provider) ? { provider: opt(p.provider)! } : {}),
        ...(opt(p.model) ? { model: opt(p.model)! } : {}),
      })
      // The ledger outlives the projects and the Endpoints it booked to, on purpose. A key that no longer resolves keeps
      // its id and is marked removed, so the history stays readable instead of collapsing into one anonymous heap.
      const endpoints = new Set(core.endpoints.list().map(e => e.route))
      const label = (key: string | null): { label: string; removed: boolean; free: boolean } => {
        if (key === null) return { label: 'Unattributed', removed: false, free: false }
        if (group === 'project') { const proj = core.store.projects.get(key); return { label: proj?.display_name ?? key, removed: !proj, free: false } }
        if (group === 'endpoint') { const policy = core.endpoints.policy(key); return { label: policy.displayName ?? key, removed: !endpoints.has(key), free: policy.free } }
        return { label: key, removed: false, free: false }
      }
      return { ...result, series: result.series.map(s2 => ({ ...s2, ...label(s2.key) })) }
    })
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
    // Who is at the console, from the header the authenticating proxy set (ADR 0017). Held for the whole request, so
    // every op below writes that Operator without being handed it.
    let operator
    try { operator = this.core.operators.identify(req.headers) } catch (error) { return json(res, identityStatus(error), { ok: false, error: { code: error instanceof ProcessError ? error.code : 'INTERNAL', message: error instanceof Error ? error.message : String(error) } }) }
    return this.core.operators.run(operator, () => this.serve(req, res, op, url))
  }

  private async serve(req: IncomingMessage, res: ServerResponse, op: string, url: URL): Promise<void> {
    // `batch`: several ops in one HTTP request. Browsers allow six connections per host and every console tab holds
    // one for the event stream, so a page that fires five reads at once would otherwise queue behind other tabs.
    if (op === 'batch' && req.method === 'POST') {
      const body = await readJson(req)
      const calls = Array.isArray(body.calls) ? (body.calls as { op?: unknown; params?: unknown }[]) : []
      if (calls.length > 50) return json(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: 'at most 50 calls per batch' } })
      // Each entry keeps its own status so the client can map 404/409 per call; the envelope is always 200.
      const results = await Promise.all(calls.map(c => this.invoke(typeof c.op === 'string' ? c.op : '', (c.params as Params | undefined) ?? {})))
      return json(res, 200, { ok: true, value: results.map(r => ({ status: r.status, ...r.body })) }, req)
    }
    const params: Params = req.method === 'POST' ? await readJson(req) : Object.fromEntries(url.searchParams.entries())
    const r = await this.invoke(op, params)
    return json(res, r.status, r.body, req)
  }

  private async invoke(op: string, params: Params): Promise<{ status: number; body: Json }> {
    const fn = this.ops.get(op)
    if (!fn) return { status: 404, body: { ok: false, error: { code: 'UNKNOWN_OP', message: `unknown op ${op}`, ops: [...this.ops.keys()] } } }
    try {
      // Admin is checked here rather than on the route, because a batch packs up to 50 ops into one request:
      // a route-level check would be bypassed by packing an admin op into a batch.
      this.core.operators.assertAllowed(op)
      // Every mutating console action is audited as a user action (in addition to the domain events it causes).
      // Reads must stay out of it: a polled read that writes an audit row emits an event, which wakes the console,
      // which polls again — the audit pane's own `llm.sessions` refresh looped that way until it was allowlisted.
      // The console is the human. Whoever the call names (actor, decided_by, rated_by, speaker, from) is recorded as acting_as, never as the actor.
      if (!READ_OPS.test(op)) {
        const self = this.core.operators.actor()
        const named = [params.actor, params.decided_by, params.rated_by, params.speaker, params.from].find(v => typeof v === 'string' && v && v !== self && v !== 'human') as string | undefined
        this.core.record('user/action', self, { op, params: truncateParams(params), ...(named ? { acting_as: named } : {}) }, refOf(params))
      }
      // After the audit row, so a refused attempt is on record too. A read may filter by anybody's name.
      const given = READ_OPS.test(op) ? params : ownName(params, this.core.operators.actor())
      const value = await fn(given)
      if (!READ_OPS.test(op)) this.enrol(op, given, value)
      return { status: 200, body: { ok: true, value: value ?? null } }
    } catch (error) {
      const status = error instanceof NotFoundError ? 404 : error instanceof ProcessError ? (error.code === 'BAD_REQUEST' ? 400 : error.code === 'UNAUTHENTICATED' ? 401 : error.code === 'FORBIDDEN' ? 403 : 409) : 500
      const code = error instanceof ProcessError ? error.code : error instanceof NotFoundError ? 'NOT_FOUND' : 'INTERNAL'
      if (status === 500) this.ctx.logger.warn('companai api %s failed: %o', op, error)
      return { status, body: { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } } }
    }
  }

  /**
   * Start watching the project this call acted in. The project comes from the call's own `project_id`, or from the
   * record it produced — which is what covers creating a project and starting a run in one.
   */
  private enrol(op: string, params: Params, value: unknown): void {
    const current = this.core.operators.current()
    if (!current || op.startsWith('operators.')) return
    const ids = new Set<string>()
    const add = (v: unknown) => { if (typeof v === 'string' && v) ids.add(v) }
    add(params.project_id)
    if (op === 'projects.create') add(params.id)
    if (value && typeof value === 'object') add((value as { project_id?: unknown }).project_id)
    for (const id of ids) this.core.operators.watch(current.id, id)
  }

  private sse(req: IncomingMessage, res: ServerResponse): void {
    if (this.ctx.connection.requestRejection(req) !== undefined) { res.writeHead(401); res.end(); return }
    // The stream is not filtered by who is watching what (ADR 0019), but it is still refused to an unidentified caller.
    try { this.core.operators.identify(req.headers) } catch { res.writeHead(401); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' })
    res.write(`retry: 2000\n\n`)
    // A reconnect says where it left off and gets what it missed. A fresh connection says nothing, and gets nothing:
    // `Number('')` is 0, and every console tab used to be sent the 500 oldest events of the chain on open — 300 KB
    // of seq 1 onwards, each one bumping the page's refetch, so every page loaded itself twice (measured on the box).
    const raw = new URL(req.url ?? '/', 'http://x').searchParams.get('since')
    const since = raw === null || raw === '' ? NaN : Number(raw)
    if (Number.isFinite(since) && since > 0) for (const ev of this.core.store.audit.list({ since_seq: since, limit: 500 })) res.write(`event: companai\ndata: ${JSON.stringify({ ...ev, replay: true })}\n\n`)
    // Slow consumers: once the socket buffer holds more than ~1 MB, drop ephemeral deltas (durable events still queue).
    const write = (chunk: string, ephemeral = false) => { if (res.writableEnded || res.destroyed) return; if (ephemeral && res.writableLength > 1_000_000) return; res.write(chunk) }
    const off = this.core.hub.subscribe(ev => write(`event: companai\ndata: ${JSON.stringify(ev)}\n\n`, ev.ephemeral === true))
    const ping = setInterval(() => write(': ping\n\n'), 25_000)
    const cleanup = () => { off(); clearInterval(ping) }
    req.on('close', cleanup); res.on('close', cleanup); res.on('error', cleanup)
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
    // The harness exchanges the launch token only on `/` and redirects there; `/companai/?token=…` does the same
    // exchange but lands on the console, so `make start` can open the console directly.
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.searchParams.has('token')) {
      let head: { status: number; headers: Record<string, string | string[]> } | undefined
      const probe = { writeHead(status: number, headers?: Record<string, string | string[]>) { head = { status, headers: headers ?? {} }; return probe }, end() { /* captured */ } }
      const ok = this.ctx.connection.authorizeIndex({ method: req.method, headers: req.headers, url: `/${url.search}` } as never, probe as never)
      if (ok || (head && head.status === 303)) {
        const setCookie = head?.headers['set-cookie']
        res.writeHead(303, { 'cache-control': 'no-store', location: '/companai/', 'referrer-policy': 'no-referrer', ...(setCookie ? { 'set-cookie': setCookie } : {}) })
        res.end()
        return
      }
      res.writeHead(head?.status ?? 401, head?.headers ?? {}); res.end(); return
    }
    if (!this.ctx.connection.authorizeIndex(req, res)) return
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(readFileSync(index, 'utf8').replace(/<head(?:\s[^>]*)?>/i, open => `${open}<base href="/companai/">`))
  }
}

/** The fields in which a call can say who is acting. */
const IDENTITY_FIELDS = ['actor', 'decided_by', 'rated_by', 'speaker', 'from', 'created_by', 'initiator'] as const

/**
 * Who a person is comes from the request (ADR 0017), never from the call: a call that names another person is refused.
 * Roles (`chairman`) stay choosable. `human:you` is the console's word for its own seat, and `human` the shared one;
 * for a signed-in Operator both are left out of the fields below, so the record names the Operator.
 */
function ownName(params: Params, self: string): Params {
  const out = { ...params }
  for (const field of IDENTITY_FIELDS) {
    const v = out[field]
    if (typeof v !== 'string') continue
    if (v.startsWith('human:') && v !== 'human:you' && v !== self) throw new ProcessError(`${field}: ${v} is another person; a call is recorded under the name it is signed in with`, 'FORBIDDEN')
    // `speaker`, `from` and `initiator` keep the shared seat (ADR 0020).
    if (self !== 'human' && (v === 'human' || v === 'human:you') && (field === 'actor' || field === 'decided_by' || field === 'rated_by' || field === 'created_by')) delete out[field]
  }
  return out
}

/** An unidentified caller is 401 and a deactivated one 403; neither is a conflict. */
function identityStatus(error: unknown): number {
  return error instanceof ProcessError && error.code === 'UNAUTHENTICATED' ? 401 : error instanceof ProcessError && error.code === 'FORBIDDEN' ? 403 : 500
}

/**
 * How far back a search for one persona's messages reads. Wide enough that a quiet persona on a busy box is found —
 * the newest thousand held nothing of one who last spoke four days ago — and bounded, because every row read here
 * is parsed and validated on the request thread.
 */
const ACTOR_SCAN_LIMIT = 20_000

type Json = Record<string, unknown>
/**
 * Ops the console may poll. A read that is not here writes a `user/action` audit row, the row is an event, the
 * event wakes the console and the console polls again — `usage.series` fed itself 2.5 times a second that way.
 * Exported so a test can hold the polled ops against it.
 */
export const READ_OPS = /^(search\.(list|get)|state|system\.inflight|settings\.(describe|disk)|store\.doctor|schedule\.load|autonomy\.state|tools\.available|inbox\.list|timetables\.(list|upcoming)|operators\.(me|list)|projects\.watching|timeline\.list|audit\.|llm\.|sessions\.transcript|runs\.stage_timeline|artefacts\.diff|budget\.(summary|ledger)|usage\.series|decisions\.(list|verify|metrics)|jobs\.(list|get|trace)|knowledge\.(list|search)|artefacts\.(list|get|ratings)|traces\.(list|get|health)|roles\.(list|get)|guidelines\.get|personas\.prompt|projects\.(list|overview)|personas\.(list|get|peers|recall|activity)|projects\.activity|models\.(tiers|requests)|collab\.(topology|message|messages|messages_all|topologies_all|workers)|memory\.(list|cohort|due)|guidelines\.(list|get|diff)|templates\.(list|get|diff)|workspace\.(check|request|protected_dirs|claim)|meetings\.(list|get|turns|people|purposes)|proposals\.(pending|get|list)|processes\.(list|get|versions|yaml|diff|tool_sets|company_roles)|gates\.types|roles\.capabilities|runs\.(list|get|stage|decisions|questions)|deltas\.list)/

function truncateParams(p: Params): Params {
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === 'string' && v.length > 2000 ? `${v.slice(0, 2000)}… (${v.length} chars)` : v]))
}
function refOf(p: Params): { kind: string; id: string } | undefined {
  for (const [k, kind] of [['run_id', 'run'], ['linked_run_id', 'run'], ['proposal_id', 'proposal'], ['meeting_id', 'meeting'], ['id', 'object']] as const) {
    const v = p[k]
    if (typeof v === 'string' && v) return { kind: kind === 'object' ? (v.startsWith('run_') ? 'run' : v.startsWith('prop_') ? 'proposal' : v.startsWith('mtg_') ? 'meeting' : 'object') : kind, id: v }
  }
  return undefined
}

/** Tasks that need the human: derived from live state, never stored. */
/** The blocking requirements of a run's current stage that are still open, in the words the process wrote. */
function openRequirements(engine: ProcessEngine, run: ProcessRun): RequirementEvaluation[] {
  try {
    const proc = engine.process(run.process_id, run.process_version)
    const stage = proc.stages.find(s => s.id === run.current_stage_id)
    if (!stage) return []
    return engine.evaluateRequirements(stage, run).filter(r => r.blocking && !r.satisfied)
  } catch { return [] }
}

/**
 * The raise offered on a run that stopped on its tokens: double what actually stopped it. A `usage_block` naming a
 * stage means the stage's split ran out and the run's own cap is untouched by the raise; otherwise the run's cap is
 * doubled. A run whose cap was cleared while it waited has nothing to double — inventing one from what it already
 * spent would re-impose a bound somebody just removed — so it gets no option and is continued as it is.
 */
function usageRaiseOption(core: Companai, r: ProcessRun): InboxOption[] {
  const block = r.run_context.usage_block as { scope: 'run' | 'stage'; stage_id?: string; cap_tokens: number } | undefined
  if (block?.scope === 'stage' && block.stage_id) return [{ id: 'double_tokens', label: `Double the ${block.stage_id} split`, consequence: `The split reserved for ${block.stage_id} doubles to ${(block.cap_tokens * 2).toLocaleString()} tokens and the run continues; the run's own cap is unchanged.`, op: 'runs.set_stage_usage_cap', args: { id: r.id, stage_id: block.stage_id, cap_tokens: block.cap_tokens * 2 } }]
  const cap = core.runUsageCap(r.id)
  if (!(cap > 0)) return []
  return [{ id: 'double_tokens', label: 'Double the tokens', consequence: `The Usage cap doubles to ${(cap * 2).toLocaleString()} tokens and the run continues.`, op: 'runs.set_usage_cap', args: { id: r.id, cap_tokens: cap * 2 } }]
}

/** A moment as the company reads it: in the Company time zone, never in the clock of the machine serving the page. */
function inCompanyZone(core: Companai, at: number): string {
  return new Date(at).toLocaleString('en-GB', { timeZone: core.config.companyTimeZone, dateStyle: 'medium', timeStyle: 'short' })
}

/** One thing a person can do about an inbox entry, in the words the button shows and the console op it calls. */
export type InboxOption = { id: string; label: string; consequence: string; op: string; args: Record<string, unknown>; needs_reason?: boolean; confirm?: string }
export type InboxItem = {
  id: string; kind: string; title: string; detail: string; project_id?: string; ref_kind: string; ref_id: string; created_at: number; due_at?: number; priority: number; parent_run_id?: string; focus_id?: string; stage_id?: string; step_id?: string
  /** Two or three plain sentences: what happened, where, and why a person is needed. Reads without the rest of the console. */
  summary?: string
  where?: { project?: { id: string; name: string }; process?: { id: string; name: string }; stage?: { id: string; name: string }; parent?: { run_id: string; process: string } } | undefined
  options?: InboxOption[]
  recommended?: string
  deadline?: { at: number; then: string }
}

/** Display names for the ids an entry would otherwise show: what a person calls the thing, not what the store does. */
function countBy<T>(rows: readonly T[], key: (r: T) => string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[key(r)] = (out[key(r)] ?? 0) + 1
  return out
}
function whereOf(core: Companai, run: ProcessRun | undefined, stageId?: string): InboxItem['where'] {
  if (!run) return undefined
  const proc = core.store.processes.get(run.process_id, run.process_version)
  const stage = stageId ? proc?.stages.find(st => st.id === stageId) : undefined
  const parentId = read.parentRunId(run)
  const parent = parentId ? core.store.runs.get(parentId) : undefined
  const project = run.project_id ? core.store.projects.get(run.project_id) : undefined
  return {
    ...(run.project_id ? { project: { id: run.project_id, name: project?.display_name ?? run.project_id } } : {}),
    process: { id: run.process_id, name: proc?.display_name ?? run.process_id },
    ...(stage ? { stage: { id: stage.id, name: stage.display_name } } : stageId ? { stage: { id: stageId, name: stageId } } : {}),
    ...(parent ? { parent: { run_id: parent.id, process: core.store.processes.get(parent.process_id, parent.process_version)?.display_name ?? parent.process_id } } : {}),
  }
}
const inWords = (w: InboxItem['where']) => [w?.stage ? `the stage "${w.stage.name}"` : '', w?.process ? `of ${w.process.name}` : '', w?.project ? `in ${w.project.name}` : '', w?.parent ? `(a side task of ${w.parent.process})` : ''].filter(Boolean).join(' ')

/**
 * Does this pending gate need a person? Only when the gate is reserved for one, or when its jury has voted and not
 * settled it, or when the jury kept crashing. A jury that has not voted yet is the company's own work in
 * progress: it used to appear here as "Decide the management gate … Awaiting the jury", which put the jury's
 * task in the person's list against what the Inbox is for.
 */
function gateNeedsPerson(p: Proposal): boolean {
  const gate = p.payload.gate as { decided_by?: string } | undefined
  if (gate?.decided_by === 'human') return true
  if (Number(p.payload.jury_failures ?? 0) > MAX_JURY_RETRIES) return true
  if (!p.jury) return gate?.decided_by !== 'jury' && gate?.decided_by !== 'jury_only'
  return typeof p.payload.jury_inflight !== 'number'
}

export function inbox(core: Companai, engine: ProcessEngine, decisions: DecisionChain, meetings: MeetingEngine) {
  const items: InboxItem[] = []
  for (const p of decisions.pending()) {
    if (!gateNeedsPerson(p)) continue
    const run = core.store.runs.get(p.run_id)
    const where = whereOf(core, run, p.stage_id)
    const votes = p.jury?.votes ?? []
    const said = votes.filter(v => !voteCrashed(v)).map(v => `${v.role} ${v.vote === 'approve' ? 'approved' : v.vote === 'block' ? 'blocked' : v.vote === 'reject' ? 'rejected' : 'could not decide'}: ${voteFinding(v)}`).join(' ')
    const gaveUp = p.payload.autonomy_undecidable as { why?: string } | undefined
    const why = `${(p.payload.gate as { decided_by?: string } | undefined)?.decided_by === 'human' ? 'This gate is reserved for a person.' : votes.length ? `The reviewing personas could not settle it. ${said}` : 'The reviewing personas kept failing to vote.'}${gaveUp ? ` The company could not decide it itself (${gaveUp.why ?? 'no decider was left'}) and will not try again until you resume the run or a new jury round runs.` : ''}`
    const fix = votes.map(v => v.fix).filter(Boolean).join(' ')
    items.push({ id: `decide:${p.id}`, kind: 'decide', title: `Decide the ${String(p.gate_type).replace('_', ' ')} gate after ${p.payload.stage_display}`, detail: `${p.process_id} · ${gateHeadline(p as never)}`, ...(run?.project_id ? { project_id: run.project_id } : {}), ref_kind: 'proposal', ref_id: p.id, created_at: p.created_at, due_at: p.deadline_at, priority: 1,
      summary: `${inWords(where) || 'A stage'} finished its work and waits at its gate. ${why} Approve to let the run go on, block to send the stage back with your feedback, reject to stop the whole run.`,
      where,
      options: [
        { id: 'approve', label: 'Approve', consequence: 'The run goes on to the next stage.', op: 'proposals.decide', args: { id: p.id, outcome: 'approved' }, needs_reason: true },
        { id: 'block', label: 'Send back', consequence: 'The stage is done again with your feedback and comes back to this gate.', op: 'proposals.decide', args: { id: p.id, outcome: 'blocked' }, needs_reason: true },
        { id: 'reject', label: 'Stop the run', consequence: 'The whole run is aborted; nothing after this stage happens.', op: 'proposals.decide', args: { id: p.id, outcome: 'rejected' }, needs_reason: true, confirm: 'Stop the whole run? This cannot be undone.' },
      ],
      ...(fix ? { recommended: 'block' } : {}),
      deadline: { at: p.deadline_at, then: p.escalation === 'auto_approve' ? 'the gate is approved by the clock' : p.escalation === 'auto_reject' ? 'the run is stopped by the clock' : 'the deadline doubles and the gate stays open' } })
  }
  for (const r of engine.listRuns()) {
    // A failed reflection or question triage is housekeeping of another run: audited, visible in that run, not a task for the human.
    if (read.parentRunId(r) && (r.state === 'failed' || r.state === 'interrupted')) continue
    if (r.state === 'waiting_requirements') {
      // A document from outside the company is a task for a person. Evidence the company owes itself is one the
      // supervisor normally fixes by reworking the stage — but only in a project it drives, so with autonomy off or
      // no goal set, nobody would ever hear about it. It is named either way, in the words that fit who must act.
      const open = openRequirements(engine, r)
      const supply = open.filter(o => o.human_supplied)
      if (supply.length) items.push({ id: `requirement:${r.id}`, kind: 'requirement', title: supply.length === 1 ? `Supply: ${supply[0]!.description}` : `Supply ${supply.length} documents before the ${r.current_stage_id} gate`, detail: `${r.process_id} · the stage is done; only you can hand this to the company${supply.length > 1 ? `: ${supply.map(o => o.description).join('; ')}` : ''}`, ref_kind: 'run', ref_id: r.id, created_at: r.updated_at, priority: 2, ...(r.project_id ? { project_id: r.project_id } : {}) })
      else if (open.length) items.push({ id: `requirement:${r.id}`, kind: 'steer', title: `Rerun the stage or stop ${r.process_id} (${r.current_stage_id})`, detail: `${r.process_id} · the stage finished without the evidence its gate needs: ${open.map(o => o.description).join('; ')}`, ref_kind: 'run', ref_id: r.id, created_at: r.updated_at, priority: 2, ...(r.project_id ? { project_id: r.project_id } : {}) })
    }
    // A blocked write claim has its own entry below, saying what it was about; the generic steer row would say the same thing worse.
    else if (r.process_id === 'write-claim' && r.state === 'interrupted') continue
    else if (r.state === 'failed' || r.state === 'blocked_budget' || r.state === 'blocked_usage' || r.state === 'interrupted') {
      const where = whereOf(core, r, r.current_stage_id)
      const what = r.state === 'interrupted' ? `It was interrupted: ${String(r.run_context.interrupt_reason ?? 'no reason given')}.` : r.state === 'blocked_budget' ? 'It has spent the money it was allowed.' : r.state === 'blocked_usage' ? 'It has spent the tokens it was allowed.' : `It stopped: ${r.last_error ?? 'no reason recorded'}`
      const cont = r.state === 'failed' ? 'Retry the stage' : 'Continue'
      items.push({ id: `run:${r.id}`, kind: r.state === 'blocked_budget' || r.state === 'blocked_usage' ? 'budget' : 'steer', title: r.state === 'blocked_budget' ? `Raise the budget or stop ${r.process_id}` : r.state === 'blocked_usage' ? `Give ${r.process_id} more tokens or stop it` : r.state === 'interrupted' ? `Continue or stop ${r.process_id}` : `Retry the stage or stop ${r.process_id} (${r.current_stage_id})`, detail: r.state === 'interrupted' ? `interrupted: ${String(r.run_context.interrupt_reason ?? 'no reason given')}` : r.last_error ?? r.state, ref_kind: 'run', ref_id: r.id, created_at: r.updated_at, priority: 2, ...(r.project_id ? { project_id: r.project_id } : {}),
        summary: `The run of ${where?.process?.name ?? r.process_id}${where?.project ? ` in ${where.project.name}` : ''} is stopped at ${where?.stage ? `the stage "${where.stage.name}"` : 'its current stage'}. ${what} Nothing happens until you say what to do with it.`,
        where,
        options: [
          { id: 'resume', label: cont, consequence: r.state === 'failed' ? 'The current stage runs again; the gate feedback stays in the prompt.' : r.state === 'blocked_budget' ? 'Continues with the budget as set now.' : r.state === 'blocked_usage' ? 'Continues with the tokens as set now.' : 'Continues where it was interrupted.', op: 'runs.resume', args: { id: r.id } },
          ...(r.state === 'blocked_budget' ? [{ id: 'double', label: 'Double the budget', consequence: 'The cap doubles and the run continues.', op: 'runs.set_budget', args: { id: r.id, cap_usd: core.runCap(r.id) * 2 } }] : []),
          // The tokens are raised from the same row that says they ran out. What is doubled is what stopped the run:
          // a stage's split where the block names one, the run's own cap otherwise. A run whose cap was cleared while
          // it waited has nothing to double and is continued instead, so it gets no option here.
          ...(r.state === 'blocked_usage' ? usageRaiseOption(core, r) : []),
          { id: 'close', label: 'Close the run', consequence: 'The run ends here as aborted. Its stages and artefacts stay, so later runs can still cite them.', op: 'runs.close', args: { id: r.id } },
          { id: 'remove', label: 'Remove the run', consequence: 'The run, its stages and its artefacts are deleted. What it cost and decided stays on record.', op: 'runs.remove', args: { id: r.id, confirm: r.id }, confirm: `Remove the run ${r.id} for good?` },
        ],
        recommended: 'resume' })
    }
    // `count` rather than `list().some()`: the question is whether any artefact exists, and listing them parses
    // every body out of the store to answer it. Once per run, over every run the company has, on every inbox
    // load. The meeting exclusion moves into the where clause, which is where SQLite can do it for free.
    else if (r.state === 'running' && r.current_stage_id && core.store.artefacts.count({ run_id: r.id, stage_id: r.current_stage_id, meeting_id: null }) > 0) items.push({ id: `propose:${r.id}`, kind: 'propose', title: `Propose the gate for ${r.current_stage_id}`, detail: `${r.process_id} · artefacts are ready`, ref_kind: 'run', ref_id: r.id, created_at: r.updated_at, priority: 3, ...(r.project_id ? { project_id: r.project_id } : {}) })
    // The step lookup is for naming who asked, and only a question that lost its actor needs it — so it happens
    // per run with such a question rather than per run, and once rather than once per question.
    const waiting = runctx.questions(r).filter(read.waitsForHuman)
    const steps = waiting.some(q => q.actor === 'unknown') ? core.store.stepRuns.list({ run_id: r.id }) : []
    const oq = waiting.map(q => q.actor === 'unknown' ? { ...q, actor: steps.find(sr => sr.step_id === q.step_id)?.actor ?? 'unknown' } : q)
    // A finished run keeps its questions in the inbox: the run is over, the question often is not (a funding
    // request outlives the series that asked it). Answering or dismissing it takes it out.
    if (oq.length) {
      const where = whereOf(core, r, r.current_stage_id)
      const done = r.state === 'completed' || r.state === 'aborted'
      items.push({ id: `questions:${r.id}`, kind: 'question', title: `${oq.length} question${oq.length > 1 ? 's' : ''} for you from ${r.process_id}`, detail: `${oq[oq.length - 1]!.actor.split(':')[0]} asks: ${oq[oq.length - 1]!.text.slice(0, 160)}`, ref_kind: 'run', ref_id: r.id, created_at: Math.max(r.updated_at, ...oq.map(q => q.asked_at)), priority: 3, ...(r.project_id ? { project_id: r.project_id } : {}),
        summary: `${oq.length === 1 ? 'A persona' : `${oq.length} personas`} working on ${where?.process?.name ?? r.process_id}${where?.project ? ` in ${where.project.name}` : ''} asked something the company could not answer itself. ${oq.map(q => `${q.actor.split(':')[0]} asks: ${q.text}${q.company_answer ? ` (${q.company_answered_by?.split(':')[0] ?? 'the company'} answered in company: ${q.company_answer.slice(0, 300)})` : ''}`).join(' ')} ${done ? 'The run has finished; your answer still reaches the persona that asked.' : 'The run goes on with its own assumptions until you answer.'}`,
        where,
        options: [{ id: 'answer', label: 'Answer', consequence: 'Your answer is binding for the run\'s later steps and is messaged to the persona that asked.', op: 'runs.answer_question', args: { id: r.id }, needs_reason: true }] })
    }
  }
  for (const m of meetings.list()) {
    if (m.status === 'ready') items.push({ id: `start:${m.id}`, kind: 'meeting', title: `Start the meeting “${m.title}”`, detail: `${m.participants.map(p => p.display_name).join(', ')} — ${m.prep ? `prepared in ${m.prep.round} round${m.prep.round === 1 ? '' : 's'}${m.prep.stopped === 'spend' ? ', stopped on the spend ceiling' : m.prep.stopped === 'turns' ? ', stopped on the turn ceiling' : ''}` : 'prepared'}`, ref_kind: 'meeting', ref_id: m.id, created_at: m.updated_at, priority: 2, ...(m.project_id ? { project_id: m.project_id } : {}), ...(m.scheduled_at ? { due_at: m.scheduled_at } : {}) })
    else if (m.status === 'live') { const last = meetings.turns(m.id).slice(-1)[0]; if (last && last.kind !== 'user') items.push({ id: `reply:${m.id}`, kind: 'meeting', title: `Your turn in “${m.title}”`, detail: `${m.participants.find(p => p.actor === last.speaker)?.display_name ?? last.speaker}: ${last.text.slice(0, 140)}`, ref_kind: 'meeting', ref_id: m.id, created_at: last.created_at, priority: 1, ...(m.project_id ? { project_id: m.project_id } : {}) }) }
    else if (m.status === 'scheduled' && m.scheduled_at && m.scheduled_at < Date.now() + 3600_000) items.push({ id: `upcoming:${m.id}`, kind: 'meeting', title: `Upcoming: “${m.title}”`, detail: new Date(m.scheduled_at).toLocaleString(), ref_kind: 'meeting', ref_id: m.id, created_at: m.created_at, due_at: m.scheduled_at, priority: 3, ...(m.project_id ? { project_id: m.project_id } : {}) })
  }
  // `focus_id` is what the console opens on the project page: the held write itself, with its Approve/Reject buttons.
  for (const w of core.workspace.pending()) items.push({ id: `write:${w.id}`, kind: 'write', title: `Approve a write outside the project folder of ${w.project_id}`, detail: `${w.actor} wants to ${w.tool} ${w.path}${w.explanation?.why ? ` — ${w.explanation.why}` : w.reason ? ` — ${w.reason}` : ''}`, ref_kind: 'project', ref_id: w.project_id, created_at: w.created_at, priority: 2, project_id: w.project_id, focus_id: w.id })
  // A `Write claim` needs nobody while its jury has it. One the jury never settled is blocked and stays blocked, and
  // the only way past it is a person: that is the moment it belongs in the Inbox and not before.
  for (const r of core.store.runs.list({ state: 'interrupted' })) {
    if (r.process_id !== 'write-claim' || !r.project_id) continue
    items.push({ id: `claim:${r.id}`, kind: 'claim', title: `A write claim in ${r.project_id} was blocked with nobody deciding it`, detail: `${r.run_context.claim_actor ?? 'a persona'} asked to write in ${r.run_context.claim_dir ?? 'a protected folder'}/ and the jury did not settle it. Only a person can open that folder now.`, ref_kind: 'run', ref_id: r.id, created_at: r.updated_at, priority: 2, project_id: r.project_id, focus_id: r.id })
  }
  // A Timetable that keeps skipping is one nobody knows has stopped; a one-off that was missed never comes again.
  // A skip because nothing was due is the Timetable working as written and never counts.
  for (const row of core.timetables.list()) {
    const proc = core.store.processes.get(row.process_id)
    if (!proc) continue
    const project = row.project_id ? core.store.projects.get(row.project_id) : undefined
    const place = row.project_id ? `in ${project?.display_name ?? row.project_id}` : 'for the company'
    const where = { ...(row.project_id ? { project: { id: row.project_id, name: project?.display_name ?? row.project_id } } : {}), process: { id: proc.id, name: proc.display_name } }
    const pause = { id: 'pause', label: 'Pause the timetable', consequence: `${proc.display_name} stops starting itself ${place}. What is running now is left alone.`, op: 'timetables.pause', args: { process_id: proc.id, ...(row.project_id ? { project_id: row.project_id } : {}) } }
    // A `for_each: project` entry keeps its skips in a row per project; each of those slots counts on its own.
    const slots = Object.entries(row.entries).flatMap(([entryId, st]) => [{ entryId, project: undefined as string | undefined, n: st.consecutive_skips }, ...Object.entries(st.per_project).map(([project, v]) => ({ entryId, project: project as string | undefined, n: v.consecutive_skips }))])
    if (row.armed) for (const { entryId, project: slotProject, n } of slots) {
      if (n < SKIPS_BEFORE_INBOX) continue
      const st = { consecutive_skips: n }
      const last = [...row.skips].reverse().find(s => s.entry_id === entryId && s.project_id === slotProject)
      const why = last?.reason === 'overlap' ? `the previous occurrence, run ${last.run_id}, is still open` : last?.reason === 'missed' ? 'the company was down when it came due' : last?.reason === 'not_idle' ? 'the company was never idle before the next one came due' : 'its run could not be created'
      // The open run in the way, when it is stopped: continuing it or closing it is what lets the timetable fire again.
      const blocker = last?.reason === 'overlap' && last.run_id ? core.store.runs.get(last.run_id) : undefined
      const unblock = blocker && STEERABLE_STATES.has(blocker.state) ? [
        { id: 'resume', label: 'Continue the open run', consequence: `Run ${blocker.id} continues where it stopped; the next occurrence starts once it is done.`, op: 'runs.resume', args: { id: blocker.id } },
        ...(['failed', 'interrupted', 'blocked_budget', 'blocked_usage', 'waiting_requirements'].includes(blocker.state) ? [{ id: 'close', label: 'Close the open run', consequence: `Run ${blocker.id} ends as aborted and keeps its artefacts; the next occurrence starts on time.`, op: 'runs.close', args: { id: blocker.id } }] : []),
      ] : []
      items.push({
        id: `timetable:${row.id}:${entryId}${slotProject ? `:${slotProject}` : ''}`, kind: 'timetable', title: `${proc.display_name} skipped its last ${st.consecutive_skips} occurrences`, detail: `entry ${entryId} · ${why}`,
        summary: `${proc.display_name} is scheduled ${place}, but its entry "${entryId}" has started nothing ${st.consecutive_skips} times in a row: ${why}. Until that changes it will keep skipping.`,
        where, ref_kind: last?.reason === 'overlap' && last.run_id ? 'run' : row.project_id ? 'project' : 'process', ref_id: last?.reason === 'overlap' && last.run_id ? last.run_id : row.project_id ?? proc.id,
        created_at: last?.at ?? row.updated_at, priority: 2, ...(row.project_id ?? slotProject ? { project_id: (row.project_id ?? slotProject)! } : {}), options: [...unblock, pause],
      })
    }
    const missedOnce = new Set([...row.bookings.filter(b => b.state === 'skipped').map(b => `booking:${b.id}`), ...proc.timetable.filter(e => e.at !== undefined).map(e => e.id)])
    for (const s of row.skips) {
      if (s.reason !== 'missed' || s.acknowledged || !missedOnce.has(s.entry_id)) continue
      items.push({
        id: `timetable-missed:${row.id}:${s.entry_id}`, kind: 'timetable', title: `A one-off ${proc.display_name} was missed`, detail: `due ${inCompanyZone(core, s.due)} · the company was down for more than a day after it`,
        summary: `${proc.display_name} was due once ${place} at ${inCompanyZone(core, s.due)}, and the company was not running within a day of it. It will not start on its own; start or book it again if it is still wanted.`,
        where, ref_kind: row.project_id ? 'project' : 'process', ref_id: row.project_id ?? proc.id, created_at: s.at, priority: 3, ...(row.project_id ? { project_id: row.project_id } : {}),
        options: [{ id: 'acknowledge', label: 'Seen', consequence: 'The row leaves the Inbox. The skip stays on record.', op: 'timetables.acknowledge', args: { process_id: proc.id, entry_id: s.entry_id, ...(row.project_id ? { project_id: row.project_id } : {}) } }],
      })
    }
  }
  for (const r of core.staffing.pending()) items.push({ id: `model:${r.id}`, kind: 'model', title: `Approve or reject a model promotion for ${r.instance_id}`, detail: `${r.from_tier} → ${r.to_tier}: ${r.reason.slice(0, 120)}`, project_id: r.project_id, ref_kind: 'persona', ref_id: r.instance_id, created_at: r.created_at, priority: 2 })
  // Failed jobs the human should look at: not the ones a restart closed (recovery re-entered them) and not those of runs that moved on.
  // A reply the company owed is judged on its own message, not on the run the message was sent from: that run moving on
  // says nothing about whether the colleague was ever answered.
  const failedJobs = core.store.jobs.list({ status: 'failed' }, { orderBy: 'created_at DESC', limit: 50 }).filter(j => !j.dismissed && j.error !== 'interrupted by restart' && !(j.ref.run_id && !j.ref.message_id && ['completed', 'aborted', 'executing', 'waiting_gate'].includes(core.store.runs.get(String(j.ref.run_id))?.state ?? ''))).slice(0, 10)
  // Where a failure sends the human: the message when a reply to it was never written, the run at the step that failed when
  // a step worker died, at its stage when a whole stage execution did, the meeting when the job was a meeting's, the project
  // when the job had none of those, and only house machinery with no project of its own (a reindex) is left to the audit log.
  for (const j of failedJobs) {
    const str = (v: unknown) => typeof v === 'string' && v ? v : undefined
    const runId = str(j.ref.run_id), meetingId = str(j.ref.meeting_id), messageId = str(j.ref.message_id), projectId = str(j.ref.project_id)
    const stageId = runId ? str(j.ref.stage_id) : undefined, stepId = runId ? str(j.ref.step_id) : undefined
    items.push({
      id: `job:${j.id}`, kind: 'error', title: `Failed: ${j.title}`, detail: j.error ?? '',
      // A message wins over the run it was sent from: the thing that failed is the reply, and the reply lives on the message.
      ref_kind: messageId ? 'message' : runId ? 'run' : meetingId ? 'meeting' : projectId ? 'project' : 'job',
      ref_id: messageId ?? runId ?? meetingId ?? projectId ?? j.id,
      created_at: j.updated_at, priority: 4,
      options: [{ id: 'dismiss', label: 'Dismiss', consequence: 'The row leaves the Inbox. The job stays failed, with its error and trace on record.', op: 'jobs.dismiss', args: { id: j.id } }],
      ...(projectId ? { project_id: projectId } : {}), ...(messageId ? {} : { ...(stageId ? { stage_id: stageId } : {}), ...(stepId ? { step_id: stepId } : {}) }),
    })
  }
  for (const it of items) {
    if (!it.project_id && it.ref_kind === 'meeting') {
      const linked = core.store.meetings.get(it.ref_id)?.linked_run_id
      const project = linked ? core.store.runs.get(linked)?.project_id : undefined
      if (project) it.project_id = project
    }
    const runId = it.ref_kind === 'run' ? it.ref_id : it.ref_kind === 'proposal' ? core.store.proposals.get(it.ref_id)?.run_id : undefined
    const run = runId ? core.store.runs.get(runId) : undefined
    if (!run) continue
    if (!it.project_id && run.project_id) it.project_id = run.project_id
    const parent = read.parentRunId(run)
    if (parent && core.store.runs.has(parent)) { it.parent_run_id = parent; it.detail = `a side task of ${core.store.runs.get(parent)!.process_id} · ${it.detail}` }
    if (!it.summary) it.summary = `${it.title}. ${it.detail}`
  }
  return items.sort((a, b) => a.priority - b.priority || (a.due_at ?? Infinity) - (b.due_at ?? Infinity) || b.created_at - a.created_at)
}

/**
 * Calendar data: one lane per run (coloured by project in the UI), gate points, meeting points. A scope narrows it to one
 * project or one run, and then the window no longer hides anything: a page about a run shows that run's whole life, however
 * long ago it ran, and fits its own axis around what comes back.
 */
export function timeline(core: Companai, from?: number, to?: number, scope?: { project_id?: string; run_id?: string; watched?: (projectId?: string) => boolean }) {
  const lo = from ?? Date.now() - 14 * 86400_000
  const hi = to ?? Date.now() + 14 * 86400_000
  const scoped = Boolean(scope?.project_id || scope?.run_id)
  const all = core.store.runs.list({}, { orderBy: 'created_at ASC' })
  const byId = new Map(all.map(r => [r.id, r]))
  // A run's scope keeps the run itself and, when it is housekeeping, the run it hangs off — the lane it is drawn on.
  const rootOf = (r: ProcessRun) => { const parent = read.parentRunId(r); return parent && byId.has(parent) ? parent : r.id }
  const runOf = (id: string) => byId.get(id)
  const scopeRoot = scope?.run_id ? (run => run ? rootOf(run) : scope.run_id)(runOf(scope.run_id)) : undefined
  const runs = all
    .filter(r => scoped || (r.created_at <= hi && (r.state !== 'completed' || r.updated_at >= lo)))
    .filter(r => !scope?.project_id || r.project_id === scope.project_id)
    // Unscoped, the calendar shows the projects this Operator watches, plus everything that belongs to none (ADR 0019).
    .filter(r => !scope?.watched || scope.watched(r.project_id))
    .filter(r => !scopeRoot || rootOf(r) === scopeRoot)
  // Unscoped, the head slice bounds what the company-wide calendar reads. Scoped, the slice would be the wrong end of the
  // table — a recent run's gates sit past the oldest 2000 — so the rows are read per run instead.
  const proposals = scoped ? runs.flatMap(r => core.store.proposals.list({ run_id: r.id }, { orderBy: 'created_at ASC' })) : core.store.proposals.list({}, { orderBy: 'created_at ASC', limit: 2000 })
  const ended = (r: ProcessRun) => r.state === 'completed' || r.state === 'aborted' ? r.updated_at : null
  // Housekeeping (reflection, question triage, process/guideline changes) hangs off the run it was spawned by.
  const housekeeping = new Map<string, { run_id: string; process_id: string; state: string; at: number; needs_you: boolean }[]>()
  const primary: ProcessRun[] = []
  // The parent must be one of the runs drawn here, not merely one that exists: a reflection whose parent fell outside the
  // window or the scope gets its own lane, rather than being hung on a lane that is not there and drawn nowhere.
  // A run state that stops the run until a person acts. The calendar paints these, so the reader sees what waits for them
  // without opening anything; the inbox says the same thing in words — and must say the same thing: a lane painted red
  // with an empty inbox is a lie the reader cannot check.
  const STUCK = new Set(['failed', 'blocked_budget', 'blocked_usage', 'interrupted', 'waiting_requirements'])
  // The two runs the inbox makes no row for, and which the calendar must not paint red either: a failed piece of
  // housekeeping, which is audited inside its parent, and a blocked write claim, which has its own entry about the write.
  const noRow = (r: ProcessRun) => (read.parentRunId(r) && (r.state === 'failed' || r.state === 'interrupted')) || (r.process_id === 'write-claim' && r.state === 'interrupted')
  const gatesOf = (runId: string) => proposals.filter(p => p.run_id === runId).map(p => ({ proposal_id: p.id, stage_id: p.stage_id, gate_type: p.gate_type, at: p.created_at, deadline_at: p.deadline_at, status: p.status, decided_at: p.status === 'pending' ? null : p.updated_at, needs_you: p.status === 'pending' && gateNeedsPerson(p) }))
  // The same three reasons the inbox has a row for: a gate reserved for the human, a question escalated to them, a run stopped.
  const needsPerson = (r: ProcessRun, gates: { needs_you: boolean }[]) => !noRow(r) && (gates.some(g => g.needs_you) || STUCK.has(r.state) || runctx.questions(r).some(read.waitsForHuman))
  const drawn = new Set(runs.map(r => r.id))
  const parentOf = new Map(runs.map(r => [r.id, read.parentRunId(r)]))
  // Housekeeping nests: a reflection spawns a question triage, so the triage's parent is itself housekeeping and has no
  // lane. Walking up to the last drawn ancestor puts the triage on the lane its work belongs to. Hanging it on its direct
  // parent instead lost it: the ticks of a run that is not a lane are never read, and 7 of 57 runs were drawn nowhere.
  const anchorOf = (r: ProcessRun): string | null => {
    let cur = r.id
    const seen = new Set([cur])
    for (let p = parentOf.get(cur); p && drawn.has(p) && !seen.has(p); p = parentOf.get(cur)) { cur = p; seen.add(p) }
    return cur === r.id ? null : cur
  }
  for (const r of runs) {
    const anchor = anchorOf(r)
    if (anchor) { const list = housekeeping.get(anchor) ?? []; list.push({ run_id: r.id, process_id: r.process_id, state: r.state, at: r.created_at, needs_you: needsPerson(r, gatesOf(r.id)) }); housekeeping.set(anchor, list) }
    else primary.push(r)
  }
  const lanes = primary.map(r => {
    const gates = gatesOf(r.id)
    const hk = housekeeping.get(r.id) ?? []
    // A reflection out of tokens is an inbox row of its own, and it is drawn as a tick on this lane — which is hidden
    // unless housekeeping is shown. So the lane carries it: the reader sees one red line per thing that waits for them.
    const needsYou = needsPerson(r, gates) || hk.some(h => h.needs_you)
    return {
      run_id: r.id, process_id: r.process_id, project_id: r.project_id ?? null, state: r.state, start: r.created_at, end: ended(r), current_stage_id: r.current_stage_id ?? null,
      needs_you: needsYou, gates, housekeeping: hk, hold_until: r.state === 'held' ? r.run_context.hold?.until ?? null : null,
    }
  })
  // Which lane a meeting sits on is decided here, not in the calendar: its linked run's lane, else any lane of its
  // project, else it floats on its own row.
  const laneOf = (m: { linked_run_id?: string | undefined; project_id?: string | undefined }) =>
    lanes.find(l => l.run_id === m.linked_run_id)?.run_id ?? (m.project_id ? lanes.find(l => l.project_id === m.project_id)?.run_id : undefined) ?? null
  const meetingsList = core.store.meetings.list({}, { orderBy: 'created_at ASC' })
    .filter(m => scoped || ((m.scheduled_at ?? m.created_at) >= lo - 30 * 86400_000 && (m.scheduled_at ?? m.created_at) <= hi))
    .filter(m => !scope?.project_id || m.project_id === scope.project_id)
    .filter(m => !scope?.watched || scope.watched(m.project_id ?? (m.linked_run_id ? runOf(m.linked_run_id)?.project_id : undefined)))
    .filter(m => !scopeRoot || (m.linked_run_id ? (run => run ? rootOf(run) === scopeRoot : m.linked_run_id === scopeRoot)(runOf(m.linked_run_id)) : false))
    .map(m => ({ meeting_id: m.id, title: m.title, purpose: m.purpose, status: m.status, at: m.scheduled_at ?? m.created_at, project_id: m.project_id ?? null, linked_run_id: m.linked_run_id ?? null, lane_run_id: laneOf(m) }))
  // What is due ahead of today: a run-scoped calendar has none, because a run is not scheduled — its process is.
  const scheduled = scope?.run_id ? [] : core.timetables.scheduledBetween(lo, hi, { ...(scope?.project_id ? { project_id: scope.project_id } : {}), ...(scope?.watched ? { watched: scope.watched } : {}) })
  return { from: lo, to: hi, now: Date.now(), projects: core.store.projects.list(), lanes, meetings: meetingsList, scheduled }
}

/**
 * What happened in one project, newest first: runs started and finished, stages, the steps personas actually ran,
 * what they published, the gates and who decided them, the meetings, and what the company decided on its own.
 * One row per event with an actor and a link target, because "who did what" is the question this answers.
 */
export function projectActivity(core: Companai, projectId: string, limit: number) {
  type Row = { at: number; kind: string; actor: string; text: string; run_id?: string; stage_id?: string; meeting_id?: string; artefact_id?: string; proposal_id?: string; state?: string }
  const rows: Row[] = []
  const runs = core.store.runs.list({ project_id: projectId }, { orderBy: 'created_at ASC' })
  const runIds = new Set(runs.map(r => r.id))
  for (const r of runs) {
    rows.push({ at: r.created_at, kind: 'run-started', actor: r.initiator ?? 'system', text: `${r.process_id} started`, run_id: r.id, state: r.state })
    if (['completed', 'aborted', 'failed'].includes(r.state)) rows.push({ at: r.updated_at, kind: `run-${r.state}`, actor: r.initiator ?? 'system', text: `${r.process_id} ${r.state}${r.last_error ? `: ${r.last_error.slice(0, 160)}` : ''}`, run_id: r.id, state: r.state })
  }
  for (const sr of core.store.stageRuns.list({}, { orderBy: 'created_at ASC', limit: 4000 })) {
    if (!runIds.has(sr.run_id) || !sr.ended_at) continue
    rows.push({ at: sr.ended_at, kind: `stage-${sr.state}`, actor: 'system', text: `stage ${sr.stage_id} ${sr.state}${sr.error ? `: ${sr.error.slice(0, 160)}` : ''}`, run_id: sr.run_id, stage_id: sr.stage_id, state: sr.state })
  }
  for (const st of core.store.stepRuns.list({}, { orderBy: 'created_at ASC', limit: 4000 })) {
    if (!runIds.has(st.run_id) || !st.ended_at) continue
    const stage = core.store.stageRuns.get(st.stage_run_id)?.stage_id
    rows.push({ at: st.ended_at, kind: `step-${st.state}`, actor: st.actor, text: `${st.step_id}${st.summary ? `: ${st.summary.slice(0, 200)}` : st.error ? `: ${st.error.slice(0, 160)}` : ''}`, run_id: st.run_id, ...(stage ? { stage_id: stage } : {}), state: st.state })
  }
  for (const a of core.store.artefacts.list({ project_id: projectId }, { orderBy: 'created_at ASC', limit: 500 })) {
    rows.push({ at: a.created_at, kind: 'artefact', actor: a.created_by, text: `published ${a.title}${a.revision && a.revision > 1 ? ` (revision ${a.revision})` : ''}`, artefact_id: a.id, ...(a.run_id ? { run_id: a.run_id } : {}), ...(a.meeting_id ? { meeting_id: a.meeting_id } : {}) })
  }
  for (const d of core.store.decisions.list({}, 2000)) {
    if (!runIds.has(d.run_id)) continue
    rows.push({ at: d.created_at, kind: `gate-${d.outcome}`, actor: d.decided_by, text: `${d.stage_id} gate ${d.outcome.replace('_', ' ')}: ${d.reason.slice(0, 200)}`, run_id: d.run_id, stage_id: d.stage_id, proposal_id: d.proposal_id })
  }
  for (const m of core.store.meetings.list({}, { orderBy: 'created_at ASC', limit: 500 })) {
    if (m.project_id !== projectId) continue
    rows.push({ at: m.scheduled_at ?? m.created_at, kind: 'meeting', actor: m.created_by, text: `${m.title} (${m.status})`, meeting_id: m.id, state: m.status })
  }
  for (const e of core.store.audit.list({ type: 'autonomy/acted', desc: true, limit: 200 })) {
    const pay = e.payload as { project_id?: string; action?: string; detail?: string; run_id?: string }
    if (pay.project_id !== projectId) continue
    rows.push({ at: e.ts, kind: `autonomy-${pay.action ?? 'acted'}`, actor: 'the company', text: pay.detail ?? '', ...(pay.run_id ? { run_id: pay.run_id } : {}) })
  }
  return { project_id: projectId, rows: rows.sort((a, b) => b.at - a.at).slice(0, limit) }
}

/** Line diff (LCS) for process versions: [' ' | '+' | '-', text]. */
function lineDiff(a: string[], b: string[]): [string, string][] {
  const n = a.length, m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
  const out: [string, string][] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push([' ', a[i]!]); i++; j++ }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { out.push(['-', a[i]!]); i++ }
    else { out.push(['+', b[j]!]); j++ }
  }
  while (i < n) out.push(['-', a[i++]!])
  while (j < m) out.push(['+', b[j++]!])
  return out
}

// Answers above a few KB go out gzipped when the caller takes gzip. JSON of prose compresses five- to tenfold, and
// the console reads the same views again on every event; over the box's link the uncompressed run view was the
// slowest thing on the page. Small answers are sent as they are: the header costs more than it saves.
function json(res: ServerResponse, status: number, body: unknown, req?: IncomingMessage): void {
  const text = JSON.stringify(body)
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (text.length >= 4096 && /\bgzip\b/.test(String(req?.headers['accept-encoding'] ?? ''))) {
    res.writeHead(status, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' })
    res.end(gzipSync(text))
    return
  }
  res.writeHead(status, headers)
  res.end(text)
}

function readJson(req: IncomingMessage): Promise<Params> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', c => { size += (c as Buffer).length; if (size > 5_000_000) { req.destroy(); reject(new ProcessError('request body over 5 MB', 'BAD_REQUEST')); return } chunks.push(c as Buffer) })
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8').trim(); if (!raw) return resolve({}); try { resolve(JSON.parse(raw) as Params) } catch (e) { reject(new ProcessError(`invalid JSON body: ${String(e)}`, 'BAD_REQUEST')) } })
    req.on('error', reject)
  })
}

function charterParam(v: unknown): { mission?: string; standing_questions?: string[]; roots?: string[] } {
  const c = (v ?? {}) as Record<string, unknown>
  const strs = (x: unknown) => Array.isArray(x) ? x.map(String) : typeof x === 'string' ? x.split('\n') : undefined
  return { ...(typeof c.mission === 'string' ? { mission: c.mission } : {}), ...(strs(c.standing_questions) ? { standing_questions: strs(c.standing_questions)!.map(q => q.trim()).filter(Boolean) } : {}), ...(strs(c.roots) ? { roots: strs(c.roots)!.map(r => r.trim()).filter(Boolean) } : {}) }
}

/**
 * Everything that happened in one stage of a run, as dated events for the console timeline: stage attempts, steps (with
 * tools called, artefacts, continuations), gate proposals with each juror's finding, decisions and feedback, restarts and
 * jury retries. Plus the artefact versions per title so "changed since last attempt" can be shown.
 */
export function stageTimeline(core: Companai, engine: ProcessEngine, runId: string, stageId: string) {
  const run = engine.run(runId)
  const stageRuns = core.store.stageRuns.list({ run_id: runId, stage_id: stageId }, { orderBy: 'created_at ASC' })
  const stepRuns = stageRuns.flatMap(sr => core.store.stepRuns.list({ stage_run_id: sr.id }).map(st => ({ ...st, attempt: sr.attempt })))
  const proposals = core.store.proposals.list({ run_id: runId }, { orderBy: 'created_at ASC', limit: 200 }).filter(p => p.stage_id === stageId)
  const decisions = core.store.decisions.list({ run_id: runId }, 500).filter(d => d.stage_id === stageId)
  // Audit events are per run; keep those of this stage (by payload) or, when the payload names no stage, those inside the stage's time window.
  const winStart = stageRuns[0]?.started_at ?? 0
  const winEnd = run.current_stage_id === stageId ? Number.MAX_SAFE_INTEGER : Math.max(0, ...stageRuns.map(sr => sr.ended_at ?? sr.started_at))
  const audit = core.store.audit.list({ ref_id: runId, limit: 5000 }).filter(e => typeof e.payload.stage_id === 'string' ? e.payload.stage_id === stageId : e.ts >= winStart && e.ts <= winEnd)
  const auditFor = (types: string[]) => audit.filter(e => types.includes(e.type))
  type Ev = { at: number; kind: string; title: string; detail: string; attempt?: number; step_run_id?: string; proposal_id?: string; decision_id?: string; session_id?: string | null; artefact_ids?: string[]; tools_used?: Record<string, number>; state?: string; end?: number | null; votes?: { role: string; vote: string; finding: string; fix?: string | undefined; evidence: string[]; rationale: string; session_id?: string | undefined; crashed: boolean }[] }
  const events: Ev[] = []
  for (const sr of stageRuns) events.push({ at: sr.started_at, end: sr.ended_at ?? null, kind: 'stage', attempt: sr.attempt, title: `Attempt ${sr.attempt} ${sr.state === 'running' ? 'started' : sr.state}`, detail: sr.error ?? '', state: sr.state })
  for (const st of stepRuns) {
    const tools = Object.entries(st.tools_used ?? {}).map(([k, n]) => `${k.replace(/^companai_/, '')}×${n}`).join(', ')
    events.push({ at: st.started_at, end: st.ended_at ?? null, kind: 'step', attempt: st.attempt, step_run_id: st.id, session_id: st.agent_session_id ?? null, state: st.state, title: `${st.step_id} ${st.state}${st.artefact_ids.length ? ` · ${st.artefact_ids.length} artefact${st.artefact_ids.length === 1 ? '' : 's'}` : ''}`, detail: st.error ?? st.summary ?? '', artefact_ids: st.artefact_ids, tools_used: st.tools_used ?? {} , ...(tools ? { tools } : {}) } as Ev)
  }
  for (const e of auditFor(['process/step-continued'])) events.push({ at: e.ts, kind: 'continuation', title: `Continuation ${String(e.payload.continuation)} of ${String(e.payload.step_id)}`, detail: String(e.payload.reason ?? ''), step_run_id: String(e.payload.previous_step_run_id ?? '') })
  for (const e of auditFor(['process/step-progress'])) events.push({ at: e.ts, kind: 'progress', title: `Progress kept despite a failure (${String(e.payload.step_id)})`, detail: String(e.payload.error ?? e.payload.after ?? ''), step_run_id: String(e.payload.step_run_id ?? '') })
  for (const e of auditFor(['process/resumed'])) if (/restart/.test(String(e.payload.reason ?? ''))) events.push({ at: e.ts, kind: 'restart', title: 'Restart: stage executed again', detail: String(e.payload.reason ?? '') })
  for (const p of proposals) {
    const votes = (p.jury?.votes ?? []).map(v => ({ role: v.role, vote: v.vote, finding: voteFindingSafe(v), fix: v.fix, evidence: v.evidence ?? [], rationale: v.rationale, session_id: v.agent_session_id, crashed: v.vote === 'abstain' && v.rationale.startsWith('agent failed:') }))
    events.push({ at: p.created_at, kind: 'proposal', proposal_id: p.id, title: `Gate proposed (${p.gate_type.replace('_', ' ')})`, detail: gateHeadline(p as never), votes, state: p.status })
    for (const e of core.store.audit.list({ ref_id: p.id, limit: 200 })) {
      if (e.type === 'decision/jury-failed') events.push({ at: e.ts, kind: 'jury-crash', proposal_id: p.id, title: `Jury crashed (attempt ${String(e.payload.failures)})`, detail: Array.isArray(e.payload.votes) ? (e.payload.votes as string[]).join('; ') : '' })
      if (e.type === 'decision/jury-refired') events.push({ at: e.ts, kind: 'jury-retry', proposal_id: p.id, title: `Jury re-fired (attempt ${String(e.payload.attempt ?? '')})`, detail: String(e.payload.reason ?? '') })
      if (e.type === 'decision/jury-given-up') events.push({ at: e.ts, kind: 'jury-crash', proposal_id: p.id, title: 'Jury given up; waits for the human', detail: String(e.payload.reason ?? '') })
    }
  }
  for (const d of decisions) {
    const prop = proposals.find(p => p.id === d.proposal_id)
    const votes = (prop?.jury?.votes ?? []).map(v => ({ role: v.role, vote: v.vote, finding: voteFindingSafe(v), fix: v.fix, evidence: v.evidence ?? [], rationale: v.rationale, session_id: v.agent_session_id, crashed: v.vote === 'abstain' && v.rationale.startsWith('agent failed:') }))
    // A jury decision is explained by its votes; a human or policy decision by the reason given.
    events.push({ at: d.created_at, kind: 'decision', decision_id: d.id, proposal_id: d.proposal_id, title: `${d.outcome.replace(/_/g, ' ')} by ${d.decided_by.split(':')[0]}`, detail: votes.length && /^jury /.test(d.reason) ? '' : d.reason, state: d.outcome, votes })
  }
  events.sort((a, b) => a.at - b.at)
  const artefacts = core.store.artefacts.list({ run_id: runId, stage_id: stageId }, { orderBy: 'created_at ASC' }).filter(a => !a.meeting_id)
  const versions: Record<string, { id: string; created_at: number; hash: string; created_by: string; kind: string }[]> = {}
  for (const a of artefacts) (versions[artefactTitleKey(a.title)] ??= []).push({ id: a.id, created_at: a.created_at, hash: a.content_hash, created_by: a.created_by, kind: a.kind })
  const artefact_versions = Object.entries(versions).map(([key, list]) => ({ key, title: artefacts.find(a => artefactTitleKey(a.title) === key)!.title, versions: list, changed: list.length > 1 && list[list.length - 1]!.hash !== list[list.length - 2]!.hash }))
  const feedback = ((run.run_context.gate_feedback as Record<string, { at: number; by: string; reason: string; feedback: string[]; attempt: number }[]> | undefined) ?? {})[stageId] ?? []
  return { run_id: runId, stage_id: stageId, state: run.state, current: run.current_stage_id === stageId, events, artefact_versions, feedback, attempts: stageRuns.length }
}
function voteFindingSafe(v: { vote: string; rationale: string; finding?: string | undefined }): string {
  return voteFinding(v as never)
}

/** A proposal for the console: the shared one-line headline and each vote's decisive clause, computed once here. */
function viewProposal(core: Companai, p: Proposal, all?: Proposal[]) {
  // Which proposal of this stage this is (reworks propose again), and the latest one when this is not it. A caller
  // that already holds the run's proposals passes them: read per proposal, a run with thirty gates behind it loaded
  // thirty times thirty half-megabyte payloads to number them, which was 2.9 s of a 3 s `runs.get` on the box.
  const siblings = (all ?? core.store.proposals.list({ run_id: p.run_id }, { orderBy: 'created_at ASC', limit: 500 })).filter(x => x.stage_id === p.stage_id)
  const index = siblings.findIndex(x => x.id === p.id)
  const latest = siblings[siblings.length - 1]
  // A proposal made before the latest-per-deliverable rule carries every version of an artefact. Which of them is
  // current, and which the reader may skip, is decided here — the gate view renders the answer.
  const payloadArtefacts = (p.payload.artefacts as { id: string; title: string; created_at?: number }[] | undefined) ?? []
  const groups = read.artefactVersions(payloadArtefacts.map((a, i) => ({ ...a, created_at: a.created_at ?? i })))
  const gateArtefacts = {
    current: groups.map(g => g.current.id),
    superseded: [...new Set([...((p.payload.superseded_artefact_ids as string[] | undefined) ?? []), ...groups.flatMap(g => g.superseded.map(a => a.id))])],
  }
  return { ...p, headline: gateHeadline(p), gate_artefacts: gateArtefacts, sequence: { index: index + 1, total: siblings.length, latest_id: latest?.id ?? p.id, is_latest: latest?.id === p.id }, ...(p.jury ? { jury: { ...p.jury, votes: p.jury.votes.map(v => ({ ...v, crashed: voteCrashed(v), finding_text: voteFinding(v) })) } } : {}) }
}

/**
 * An artefact with what a reader needs to read it on its own: which stage it belongs to and why that stage exists,
 * who wrote it in words, what the step asked for, which artefacts it refers to by title, and whether a later
 * version replaced it. The ids stay; the header is what they mean.
 */
/**
 * An artefact as a run page lists it: what its row shows and what finds it again. Not its body (`artefacts.get`),
 * not its participants, tags, lineage or path — on the box those were 60 KB of a run's 120 KB of artefact rows,
 * and no row reads them.
 */
/** Roughly how much a proposal's pack weighs, from its two documents rather than a stringify of the whole payload. */
function payloadChars(payload: Record<string, unknown>): number {
  return String(payload.artefact_pack ?? '').length + String(payload.management_card ?? '').length
}
/**
 * A pending gate as a list shows it: which run, which stage, what kind, when it is due, what the jury said. The
 * whole view (`viewProposal`) carries the pack, and on the box the four pending gates were 59 KB of Home.
 */
function briefProposal(core: Companai, p: Proposal) {
  const run = core.store.runs.get(p.run_id)
  return { id: p.id, run_id: p.run_id, stage_id: p.stage_id, stage_display: (p.payload.stage_display as string | undefined) ?? p.stage_id, process_id: p.process_id, gate_type: p.gate_type, status: p.status, created_at: p.created_at, deadline_at: p.deadline_at, escalation: p.escalation,
    project_id: run?.project_id ?? (p.payload.project_id as string | undefined) ?? null, needs_person: gateNeedsPerson(p), recommendation: p.jury?.synthesis?.recommendation ?? null, votes: p.jury?.votes.length ?? 0 }
}
function artefactRow(a: Artefact & { content: string }) {
  const { id, run_id, stage_id, step_id, meeting_id, title, kind, artefact_type, created_by, created_at, agent_session_id, content_hash, content } = a
  return { id, run_id, stage_id, step_id, meeting_id, title, kind, artefact_type, created_by, created_at, agent_session_id, content_hash, chars: content.length }
}

export function artefactWithHeader(core: Companai, engine: ProcessEngine, id: string) {
  const a = core.store.artefacts.require(id)
  const run = a.run_id ? core.store.runs.get(a.run_id) : undefined
  const proc = run ? core.store.processes.get(run.process_id, run.process_version) : undefined
  const stage = proc?.stages.find(st => st.id === a.stage_id)
  const step = stage?.steps.find(st => st.id === a.step_id || (a.step_id ?? '').startsWith(`${st.id}@`))
  const project = a.project_id ? core.store.projects.get(a.project_id) : undefined
  const author = (() => {
    if (!a.created_by.includes(':')) return { id: a.created_by, name: a.created_by === 'system' ? 'the company (automatic)' : a.created_by, role: a.created_by }
    const actor = core.specialists.resolveActor(a.created_by, a.project_id)
    return { id: a.created_by, name: actor.instance?.display_name ?? actor.role.display_name, role: actor.role.display_name }
  })()
  const ids = new Set<string>([...a.lineage, ...(a.content.match(/\bart_[0-9a-f]{6,}\b/g) ?? [])])
  ids.delete(a.id)
  const references = [...ids].map(ref => { const r = core.store.artefacts.get(ref); return r ? { id: ref, title: r.title, stage_id: r.stage_id, ...(r.run_id && r.run_id !== a.run_id ? { run_id: r.run_id } : {}) } : { id: ref, title: `${ref} (no longer exists)`, stage_id: '' } })
  const later = a.run_id ? core.store.artefacts.list({ run_id: a.run_id, stage_id: a.stage_id }, { orderBy: 'created_at ASC' }).filter(b => b.created_at > a.created_at && artefactTitleKey(b.title) === artefactTitleKey(a.title) && !b.tags.includes('salvage')) : []
  const supersededBy = later.length ? later[later.length - 1]! : undefined
  void engine
  return {
    ...a,
    header: {
      project: project ? { id: project.id, name: project.display_name } : undefined,
      process: proc ? { id: proc.id, name: proc.display_name, mission: proc.mission } : undefined,
      stage: stage ? { id: stage.id, name: stage.display_name, purpose: stage.metadata.purpose ?? stage.metadata.description } : undefined,
      step: step ? { id: step.id, name: step.name, task: step.description } : undefined,
      author,
      references,
      superseded_by: supersededBy ? { id: supersededBy.id, title: supersededBy.title } : undefined,
      salvage: a.tags.includes('salvage'),
    },
  }
}
