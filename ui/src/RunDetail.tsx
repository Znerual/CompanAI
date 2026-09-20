import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import { call, fmtDate, fmtUsd, fmtWait, short } from './api.ts'
import { State, go, useAction, useAsync, useScopedTick, type EventSink } from './App.tsx'
import { ArtefactBody, Markdown } from './Markdown.tsx'
import { StageGraph, type Selection } from './StageGraph.tsx'
import { Diff } from './GateInspect.tsx'
import { GateDetail } from './GateDetail.tsx'
import { Calendar } from './Calendar.tsx'
import { isMe, useMe } from './Operator.tsx'
import { TaskActions, openTask, type Task } from './Inbox.tsx'

type Any = Record<string, any>

/** One run: graph first, then only the selected stage or gate — everything else behind a click. */
export function RunDetail({ id, onEvent, gateStage, proposalId, focusStage, focusStep, focusQuestions }: { id: string; tick?: number; onEvent: EventSink; gateStage?: string; proposalId?: string; focusStage?: string; focusStep?: string; focusQuestions?: boolean }) {
  // Events about this run: its own, its proposals', its housekeeping runs'. The page-wide tick moves for everything.
  const known = useRef<Set<string>>(new Set())
  const rtick = useScopedTick(onEvent, e => e.ref_id === id || e.payload.run_id === id || e.payload.parent_run_id === id || (e.ref_id !== undefined && known.current.has(e.ref_id)))
  const d = useAsync(() => call<Any>('runs.get', { id }), [id, rtick])
  useEffect(() => { if (d.data) known.current = new Set([...(d.data.proposals as Any[]).map(p => p.id), ...(d.data.jobs as Any[]).map(j => j.id), ...(d.data.artefacts as Any[]).map(a => a.id)]) }, [d.data])
  // Other runs of the same process in the same project — a newer one supersedes this run, an older one is
  // history — come back with the run itself. They used to be a second call that could not even start until this
  // one answered, because it needed the process id: two round trips in series before the page could finish.
  const siblings: Any[] = d.data?.siblings ?? []
  const [live, setLive] = useState<string[]>([])
  const [sel, setSel] = useState<Selection | null>(gateStage ? { kind: 'gate', id: gateStage } : focusStage ? { kind: 'stage', id: focusStage } : null)
  const [steer, setSteer] = useState('')
  const [timeline, setTimeline] = useState(false)
  const act = useAction()
  useEffect(() => { setLive([]); setSel(gateStage ? { kind: 'gate', id: gateStage } : focusStage ? { kind: 'stage', id: focusStage } : null) }, [id, gateStage, focusStage])
  useEffect(() => {
    if (!focusQuestions || !d.data) return
    const { open, forwarded, triage, done } = d.data.questions as Buckets
    const st = (open[open.length - 1] ?? [...open, ...forwarded, ...triage, ...done][0])?.stage_id
    if (st && d.data.process.stages.some((x: Any) => x.id === st)) setSel({ kind: 'stage', id: st })
  }, [focusQuestions, d.data?.run.id])
  useEffect(() => onEvent(e => {
    if (e.ref_id !== id) return
    if (e.type === 'process/step-delta') setLive(l => appendDelta(l, e.actor, String(e.payload.delta)))
    else if (e.type === 'process/step-started') setLive(l => [...l, `▶ ${short(e.actor, 24)} started ${e.payload.step_id}`])
    // What the persona is doing right now: a tool-using model writes no prose until it is done, so its calls are the
    // only sign of life during a long step.
    else if (e.type === 'process/step-tool') setLive(l => [...l, `· ${short(e.actor, 24)} ${e.payload.tool}(${String(e.payload.detail ?? '')})`])
    else if (e.type === 'process/step-tool-result') setLive(l => [...l, `  ← ${String(e.payload.tool)}: ${String(e.payload.detail ?? '').slice(0, 160)}${Number(e.payload.chars ?? 0) > 160 ? ` … (${Number(e.payload.chars).toLocaleString()} chars)` : ''}`])
    else if (e.type === 'agent/retry' || e.type === 'agent/error') setLive(l => [...l, `! ${e.type}: ${String(e.payload.detail)}`])
    else if (!e.ephemeral) setLive(l => [...l, e.type])
  }), [id, onEvent])
  if (d.error) return <div className="error">{d.error}</div>
  if (!d.data) return <div className="muted">Loading…</div>
  const { run, process, stage, management_card, requirements, step_runs, artefacts, proposals, budget, usage, jobs, by_stage, questions } = d.data
  const selection: Selection = sel ?? (run.state === 'waiting_gate' && run.current_stage_id ? { kind: 'gate', id: run.current_stage_id } : { kind: 'stage', id: run.current_stage_id ?? process.stages[process.stages.length - 1].id })
  const selStage: Any = process.stages.find((s: Any) => s.id === selection.id)
  // The gate shows one proposal: the one asked for in the URL, else the latest of the selected stage.
  const view: Any = by_stage[selection.id] ?? { artefact_ids: [], versions: [], step_run_ids: [], summary: '' }
  const selProposal = (proposalId ? proposals.find((p: Any) => p.id === proposalId && p.stage_id === selection.id) : undefined) ?? proposals.find((p: Any) => p.id === view.proposal_id)
  const activeJob = jobs.find((j: Any) => j.status === 'running' || j.status === 'queued')
  const pct = Math.min(100, (budget.spent_usd / (budget.cap_usd || 1)) * 100)
  const refresh = () => d.reload()
  const isCurrent = selection.id === run.current_stage_id
  const byId = new Map<string, Any>(artefacts.map((a: Any) => [a.id, a]))
  const stageArtefacts = view.artefact_ids.map((id: string) => byId.get(id)).filter(Boolean) as Any[]
  const stageStepRuns = step_runs.filter((s: Any) => view.step_run_ids.includes(s.id))
  const summary = view.summary
  return (
    <div>
      <div className="header" style={{ marginBottom: 6 }}>
        <div><div className="title">{process.display_name}</div><div className="meta">{run.topic ? `“${String(run.topic).slice(0, 110)}”` : run.id} · started by {run.initiator ?? 'unknown'} · <a href={`#/process/${process.id}?v=${run.process_version}&run=${run.id}`} title="Open this process definition with this run's progress on it">process v{run.process_version}</a>{d.data.latest_version && d.data.latest_version !== run.process_version ? <span className="small muted" style={{ marginLeft: 6 }} title="This run keeps the definition it started with">· the process definition has since changed (now v{d.data.latest_version})</span> : null}<SiblingRuns run={run} siblings={siblings} /></div></div>
        <div className="row"><State v={run.state} /><span className="small muted">{fmtUsd(budget.spent_usd)} / {fmtUsd(budget.cap_usd)}</span><div className="bar" style={{ width: 70 }}><div style={{ width: `${pct}%`, background: pct > 90 ? 'var(--bad)' : pct > 60 ? 'var(--warn)' : 'var(--accent)' }} /></div><UsageCap runId={id} usage={usage} state={run.state} reload={refresh} /></div>
      </div>
      <Situation items={d.data.attention ?? []} summary={by_stage[run.current_stage_id]?.summary ?? ''} reload={refresh} />
      <StageGraph process={process} run={run} proposals={proposals} selected={selection} onSelect={s => setSel(s)} />
      {/* A run parked on a requirement explains itself in the block below; its `last_error` is the machinery talking. */}
      {run.last_error && run.state !== 'waiting_requirements' ? <div className="error" style={{ margin: '6px 0' }}>{run.last_error}</div> : null}
      {requirements.length ? <WaitingOnEvidence reqs={requirements} runId={id} onSupplied={refresh} /> : null}
      <div className="toolbar" style={{ margin: '4px 0 10px' }}>
        {activeJob ? <span className="state running">agents working</span> : run.state === 'running' ? <span className="state running">runs on its own</span> : <State v={run.state} />}
        <button disabled={act.busy || !['running', 'executing'].includes(run.state)} onClick={() => act.run(() => call('runs.interrupt', { id }), refresh)}>Interrupt</button>
        {['interrupted', 'failed', 'blocked_budget', 'blocked_usage'].includes(run.state) ? <button disabled={act.busy} title={run.state === 'failed' ? 'Runs the current stage again; the gate feedback stays in the prompt' : run.state === 'blocked_budget' ? 'Continues with the budget as set now' : run.state === 'blocked_usage' ? 'Continues with the tokens as set now' : 'Continues where it was interrupted'} onClick={() => act.run(() => call('runs.resume', { id }), refresh)}>{run.state === 'failed' ? 'Retry the stage' : 'Continue'}</button> : null}
        {run.state === 'blocked_budget' ? <button onClick={() => act.run(() => call('runs.set_budget', { id, cap_usd: (budget.cap_usd || 10) * 2 }), refresh)}>Double budget</button> : null}
        <button className="quiet" title={run.run_context?.priority ? 'Back to the Priority this process implies' : 'Run this ahead of the project work it would otherwise yield to'} onClick={() => act.run(() => call('runs.set_priority', { id, ...(run.run_context?.priority ? {} : { priority: 'foreground' }) }), refresh)}>{run.run_context?.priority ? 'Drop the priority override' : 'Run in the foreground'}</button>
        <button className="quiet" onClick={() => go('meeting/new', { run: id, project: run.project_id })}>Call a meeting</button>
        <button className="quiet" title="Every model call this run made, as the harness logged it" onClick={() => go('audit', { run: id })}>LLM traffic</button>
        {['completed', 'aborted', 'failed', 'interrupted', 'blocked_budget', 'blocked_usage'].includes(run.state) ? <button className="quiet" title="Deletes the run, its stages, its proposals and its artefacts; it leaves the inbox and the calendar. The audit, the decisions and the cost stay." onClick={() => { if (confirm(`Remove the run ${id} (${run.process_id}) for good? Its stages, proposals and artefacts go with it. What it cost stays counted.`)) act.run(() => call('runs.remove', { id, confirm: id }), () => { location.hash = '#/runs' }) }}>Remove run</button> : null}
        <input style={{ flex: 1, minWidth: 200 }} placeholder="Steer the agents (Enter to send)" value={steer} onChange={e => setSteer(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && steer) act.run(() => call('runs.steer', { id, instruction: steer }), () => { setSteer(''); refresh() }) }} />
      </div>
      {/* This run's own axis: its stages, gates, meetings and housekeeping over time, without the rest of the company on it.
          It is mounted only once opened — a closed disclosure still renders its children, and this one would poll. */}
      <details className="disclosure" onToggle={e => setTimeline(e.currentTarget.open)}><summary>This run over time <span className="faint">gates, meetings and housekeeping runs on one axis</span></summary>{timeline ? <Calendar tick={rtick} scope={{ run_id: id }} heading={null} /> : null}</details>
      <details className="disclosure intervene"><summary>Intervene manually <span className="faint">(the exception: the process runs on its own)</span></summary><div className="row">
        <button disabled={act.busy || run.state !== 'running' || Boolean(activeJob)} onClick={() => act.run(() => call('runs.execute', { id }), refresh)}>Execute the stage now</button>
        <button disabled={act.busy || run.state !== 'running' || artefacts.filter((a: Any) => a.stage_id === run.current_stage_id && !a.meeting_id).length === 0} onClick={() => act.run(async () => { await call<Any>('runs.propose', { id, confidence: 0.9 }); setSel({ kind: 'gate', id: run.current_stage_id }) }, refresh)}>Propose the gate now</button>
      </div></details>
      {act.error ? <div className="error">{act.error}</div> : null}
      {activeJob || live.length ? <details className="disclosure" open={Boolean(activeJob)}>
        <summary>{activeJob ? 'Agents working — live activity' : 'Activity log'} <span className="faint">{live.length ? `${live.length} line${live.length === 1 ? '' : 's'}` : 'nothing yet'}</span></summary>
        <div className="log">{live.length ? live.slice(-200).map((l, i) => <div key={i}>{l}</div>) : <div className="muted">Waiting for the first tool call or sentence. A persona that is reading and thinking writes nothing until it acts.</div>}</div>
      </details> : null}

      {selection.kind === 'gate' ? (selProposal ? <><div className="row between" style={{ margin: '14px 0 4px' }}><h2 style={{ margin: 0 }}>Gate after {selStage.display_name}</h2><State v={selProposal.status} /></div><GatePane id={selProposal.id} tick={rtick} reload={refresh} /></> : <div className="empty">No proposal for this gate yet. Execute the stage, then propose the gate.</div>) : <>
        <h2 style={{ margin: '14px 0 2px' }}>{selStage.display_name}</h2>
        <p className="muted">{selStage.metadata.description} <span className="faint">— {summary}</span></p>
        <p className="small muted">Owner {selStage.owner} · gate {selStage.gate.type.replace('_', ' ')} · reviewers {selStage.gate.reviewers.join(', ') || 'ladder'} · cost {fmtUsd(budget.per_stage[selection.id])}</p>
        <TokenBudget tokens={view.tokens} />
        <details className="disclosure"><summary>Management card</summary><div><Markdown text={isCurrent && stage ? management_card : cardFallback(selStage)} /></div></details>
        <details className="disclosure" open={stageArtefacts.length > 0 && !isCurrent}><summary>Artefacts ({stageArtefacts.length})</summary><div><Artefacts versions={view.versions} byId={byId} /></div></details>
        <StageMore runId={id} stageId={selection.id} tick={rtick} stepCount={stageStepRuns.length} reworks={(run.run_context.gate_feedback_rounds as Record<string, number> | undefined)?.[selection.id] ?? 0} hasAbstract={((run.run_context.abstract_stages as string[] | undefined) ?? []).includes(selection.id)} artefacts={stageArtefacts} {...(focusStep ? { focusStep } : {})} />
        {isCurrent && requirements.length ? <details className="disclosure" open={requirements.some((r: Any) => r.blocking && !r.satisfied)}><summary>Gate requirements ({requirements.filter((r: Any) => r.satisfied).length}/{requirements.length} met)</summary><div><Requirements reqs={requirements} /></div></details> : null}
        {(questions.open.length || questions.forwarded.length || questions.triage.length || questions.done.length) ? <Questions run={run} buckets={questions} reload={d.reload} focus={Boolean(focusQuestions)} /> : null}
        {(run.run_context.steers as Any[] | undefined)?.length ? <details className="disclosure"><summary>Your steering ({(run.run_context.steers as Any[]).length})</summary><div>{(run.run_context.steers as Any[]).map((s, i) => <div key={i} className="small">{s.text} <span className="faint">{s.by}</span></div>)}</div></details> : null}
        <LazyDetails summary={<>Decisions on this run ({d.data.decisions.length})</>} tick={rtick} load={() => call<Any>('runs.decisions', { id })}>{(x: Any) => <div className="small"><Decisions decisions={x.decisions} proposals={x.proposals} /></div>}</LazyDetails>
      </>}
    </div>
  )
}

function cardFallback(stage: Any): string {
  const md = stage.metadata
  return [`# ${stage.display_name}`, '', md.description, md.purpose ? `\n**Purpose:** ${md.purpose}` : '', md.comments ? `\n> ${md.comments}` : '', md.key_questions.length ? `\n**Key questions**\n${md.key_questions.map((q: string, i: number) => `${i + 1}. ${q}`).join('\n')}` : '', md.expected_artefacts.length ? `\n**Expected artefacts:** ${md.expected_artefacts.join(', ')}` : ''].join('\n')
}
function appendDelta(log: string[], actor: string, delta: string): string[] {
  const last = log[log.length - 1]; const prefix = `${actor}: `
  if (last && last.startsWith(prefix) && last.length < 600) return [...log.slice(0, -1), last + delta]
  return [...log, prefix + delta]
}
/** Latest decision first; the verdict line is what you read, the reasons open on click. */
function Decisions({ decisions, proposals }: { decisions: Any[]; proposals: Any[] }) {
  const [open, setOpen] = useState<string | null>(null)
  const ordered = [...decisions].sort((a, b) => b.created_at - a.created_at)
  return <div>{ordered.map((x, i) => { const prop = proposals.find((p: Any) => p.id === x.proposal_id); const votes: Any[] = prop?.jury?.votes ?? x.jury?.votes ?? []; const isOpen = open === x.id; return <div key={x.id} className={`decision-row ${i === 0 ? 'latest' : ''}`}>
    <div className="row" style={{ cursor: 'pointer', gap: 8 }} onClick={() => setOpen(isOpen ? null : x.id)}><State v={x.outcome} /><span><b>{x.stage_id}</b> · {x.decided_by.split(':')[0]}{votes.length ? ` · ${votes.filter(v => !v.crashed).map(v => `${v.role} ${v.vote.replace('_', ' ')}`).join(', ')}` : ''}</span><span className="faint">{fmtDate(x.created_at)}</span></div>
    {isOpen ? <div className="small" style={{ padding: '4px 0 8px 14px' }}>{votes.length ? votes.map((v, k) => <div key={k} style={{ margin: '2px 0' }}><State v={v.crashed ? 'failed' : v.vote} /> <b>{v.role}</b>: {v.finding_text}{v.fix ? <div className="muted" style={{ marginLeft: 14 }}>Fix: {v.fix}</div> : null}</div>) : <div>{x.reason}</div>}<div className="mono faint">{x.hash.slice(0, 10)}{prop ? <> · <a href={`#/run/${prop.run_id}/gate/${prop.stage_id}?proposal=${prop.id}`}>open the gate</a></> : null}</div></div> : null}
  </div> })}</div>
}


/**
 * The `Usage cap`: what this run may spend on the hardware, beside what it may spend in money. A run has none unless
 * somebody gave it one (ADR 0025), and a run that reaches the one it was given stops with its work published and
 * waits here for someone to raise it.
 */
function UsageCap({ runId, usage, state, reload }: { runId: string; usage?: Any; state: string; reload: () => void }) {
  const act = useAction()
  if (!usage) return null
  const cap: number = usage.cap_tokens ?? 0
  const used: number = usage.used_tokens ?? 0
  const blocked = state === 'blocked_usage'
  const block = usage.block as { scope: 'run' | 'stage'; stage_id?: string; cap_tokens: number } | undefined
  const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
  // A run whose cap was cleared while it sat here has nothing to double, and inventing one from what it already
  // spent would re-impose the bound somebody just removed. It is resumed from the Continue button above instead.
  const raisable = block?.scope === 'stage' ? true : cap > 0
  const raise = () => act.run(() => block?.scope === 'stage' && block.stage_id
    ? call('runs.set_stage_usage_cap', { id: runId, stage_id: block.stage_id, cap_tokens: block.cap_tokens * 2 })
    : call('runs.set_usage_cap', { id: runId, cap_tokens: cap * 2 }), reload)
  return <>
    <span className="small muted" title={cap > 0 ? 'Tokens this run may spend — input, output and cache — before it stops' : 'This run has no Usage cap: nothing bounds its tokens'}>
      {fmtTokens(used)}{cap > 0 ? ` / ${fmtTokens(cap)}` : ''} tokens
    </span>
    {cap > 0 ? <div className="bar" style={{ width: 70 }}><div style={{ width: `${Math.max(2, pct)}%`, background: blocked || pct >= 100 ? 'var(--bad)' : pct > 80 ? 'var(--warn)' : 'var(--accent)' }} /></div> : null}
    {blocked && raisable ? <button className="quiet" disabled={act.busy} title={block?.scope === 'stage' ? `Doubles the split reserved for ${block.stage_id}; the run's own cap is untouched` : 'Doubles the tokens this run may spend'} onClick={raise}>
      {block?.scope === 'stage' ? `Double the ${block.stage_id} split` : 'Double the tokens'}
    </button> : null}
    {act.error ? <span className="error small">{act.error}</span> : null}
  </>
}

/** 2,000,000 → "2.0M". A count is read at a glance; the exact number belongs in the title attribute. */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

/**
 * What this stage wrote, and what it spent. Nothing here is a dial: how long one answer may be is the model's own
 * maximum (ADR 0016), and what bounds the work is the run's `Usage cap` above, where one was set. It is still worth seeing — a stage
 * whose longest answer sat at the ceiling, or was cut off by it, is a stage on an Endpoint too narrow for the work.
 */
function TokenBudget({ tokens }: { tokens?: Any }) {
  const split: number | undefined = tokens?.usage_cap_tokens
  // A stage that has not run has no ceiling to show — but a split someone just set on it has to be visible, or
  // there is no way to confirm what was reserved.
  if (!tokens || (!tokens.max_tokens && split === undefined)) return null
  const limit: number = tokens.max_tokens ?? 0
  const peak: number = tokens.peak_output_tokens ?? 0
  const pct = Math.min(100, Math.round((peak / limit) * 100))
  const hit = Boolean(tokens.truncated)
  const colour = hit ? 'var(--bad, #c2410c)' : pct >= 80 ? 'var(--warn, #b7791f)' : 'var(--ok, #2f7d4f)'
  const spent: number = tokens.usage_tokens ?? 0
  return <div className="small" style={{ margin: '6px 0 10px' }}>
    <div className="row between" style={{ alignItems: 'baseline' }}>
      <span>
        {limit ? <>Answer ceiling <b>{limit.toLocaleString()}</b> tokens <span className="faint">· what this model writes in one answer</span></> : <span className="faint">This stage has not run yet.</span>}
        {limit ? peak ? <> · longest answer so far <b>{peak.toLocaleString()}</b> ({pct}%)</> : <> · nothing written yet</> : null}
      </span>
      <span className="faint">{spent.toLocaleString()} tokens spent{split !== undefined ? ` of the ${split.toLocaleString()} reserved for this stage` : ''}</span>
    </div>
    {limit ? <div style={{ height: 6, background: 'var(--rule-2)', borderRadius: 3, overflow: 'hidden', marginTop: 4 }}>
      <div style={{ width: `${Math.max(2, pct)}%`, height: '100%', background: colour }} />
    </div> : null}
    {hit ? <div className="error" style={{ marginTop: 4 }}>A turn ran into this ceiling and was cut off before it could publish. It is the model’s own maximum, so the work has to come out in parts — or on a wider model.</div> : null}
  </div>
}

/** Deliverables of one stage: the grouping into versions is the company's (`by_stage[...].versions`), not ours. */
export function Artefacts({ versions: groups, byId }: { versions: { title_key: string; current: string; superseded: string[] }[]; byId: Map<string, Any> }) {
  const [open, setOpen] = useState<string>('')
  const [diff, setDiff] = useState<{ a: string; b: string } | null>(null)
  if (!groups.length) return <div className="muted small">None yet — executing the stage makes the agents publish here.</div>
  const entries = groups.map(g => [...[...g.superseded].reverse(), g.current].map(id => byId.get(id)).filter(Boolean) as Any[]).filter(v => v.length)
  return <div>{entries.map(versions => { const a = versions[versions.length - 1]; const older = versions.slice(0, -1).reverse(); return <details key={a.id} className="disclosure" open={open === a.id} onToggle={e => { if ((e.target as HTMLDetailsElement).open) setOpen(a.id) }}>
    <summary><span>{a.title} <span className="faint">{a.kind} · {a.created_by.split(':')[0]}{older.length ? ` · ${versions.length} versions` : ''}{a.agent_session_id ? <> · <a href={`/?session=${a.agent_session_id}`} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}>session</a></> : null}</span></span></summary>
    <div>
      <LazyArtefactBody id={a.id} open={open === a.id} />
      <div className="faint mono" style={{ marginTop: 6 }}><a href={`#/artefact/${a.id}`}>{a.id}</a> · hash {a.content_hash} · {fmtDate(a.created_at)}</div>
      {older.length ? <details className="disclosure" style={{ marginTop: 6 }}><summary>Earlier versions ({older.length})</summary><div>{older.map((o, i) => { const newer = i === 0 ? a : older[i - 1]; return <div key={o.id} className="small" style={{ padding: '4px 0' }}><span className="faint">{fmtDate(o.created_at)}</span> · {o.title} · <a href={`#/artefact/${o.id}`}>{o.id}</a> · <a onClick={() => setDiff(diff?.a === o.id && diff?.b === newer.id ? null : { a: o.id, b: newer.id })}>{diff?.a === o.id ? 'hide' : 'show'} what changed in the next version</a>{diff && diff.a === o.id ? <Diff a={diff.a} b={diff.b} /> : null}</div> })}</div></details> : null}
    </div>
  </details> })}</div>
}
/** The body of an artefact, fetched when its row is opened: a run with many artefacts costs nothing until you look at one. */
function LazyArtefactBody({ id, open }: { id: string; open: boolean }) {
  const body = useAsync(() => open ? call<Any>('artefacts.get', { id }) : Promise.resolve(undefined), [id, open])
  if (!open) return null
  if (body.error) return <div className="error">{body.error}</div>
  if (!body.data) return <div className="muted small">Loading…</div>
  return <ArtefactBody kind={body.data.kind} content={body.data.content} />
}
function Steps({ stepRuns, artefacts, decisions, focusStep }: { stepRuns: Any[]; artefacts: Any[]; decisions: Any[]; focusStep?: string }) {
  if (!stepRuns.length) return <div className="muted small">This stage has not been executed yet.</div>
  return <div>
    <table><tbody>{[...stepRuns].reverse().map(s => { const produced = artefacts.filter(a => s.artefact_ids.includes(a.id)); const hit = focusStep === s.step_id; return <tr key={s.id} style={hit ? { background: 'var(--accent-soft)' } : undefined}><td style={{ width: 130 }}>{s.step_id}<br /><State v={s.state} /></td><td style={{ width: 200 }} className="muted"><a href={`#/persona/${s.actor}`}>{s.actor}</a><br />{s.agent_session_id ? <a href={`/?session=${s.agent_session_id}`} target="_blank" rel="noreferrer">session {short(s.agent_session_id)}</a> : null}<br />{fmtUsd(s.cost_usd)}{s.max_tokens ? <><br />{s.output_tokens.toLocaleString()} / {s.max_tokens.toLocaleString()} tokens{s.truncated ? <span className="error"> · cut off</span> : null}</> : null}{s.waited_ms !== undefined || s.queued_ms !== undefined ? <><br />waited {fmtWait(s.waited_ms)} · queued {fmtWait(s.queued_ms)}</> : null}</td><td>{s.error ? <div className="error">{s.error}</div> : null}<div className="wrap">{s.summary}</div>{produced.length ? <div className="small muted" style={{ marginTop: 4 }}>Produced: {produced.map((a, i) => <span key={a.id}>{i ? '; ' : ''}<a href={`#/artefact/${a.id}`}>{a.title}</a></span>)}</div> : null}</td></tr> })}</tbody></table>
    {decisions.length ? <p className="small muted" style={{ marginTop: 8 }}>Led to: {decisions.map(x => `${x.outcome.replace('_', ' ')} by ${x.decided_by} (${x.reason})`).join('; ')}</p> : <p className="small faint" style={{ marginTop: 8 }}>No gate decision on this stage yet.</p>}
  </div>
}
/**
 * What the run is missing, said once and at the top. Evidence the company owes itself is not a task for the reader —
 * that stage reworks on its own; a document that must come from outside the company is, and it is handed over here.
 */
function WaitingOnEvidence({ reqs, runId, onSupplied }: { reqs: Any[]; runId: string; onSupplied: () => void }) {
  const open = reqs.filter(r => !r.satisfied && r.blocking)
  const yours = open.filter(r => r.human_supplied)
  const theirs = open.filter(r => !r.human_supplied)
  if (!open.length) return null
  return <div className="waiting">
    <div className="t">{yours.length ? `Waiting for you: ${yours.length === 1 ? 'one document' : `${yours.length} documents`}` : 'Waiting for evidence the company has not produced yet'}</div>
    <p className="small muted" style={{ margin: '2px 0 8px' }}>The stage is finished. Its gate is not proposed until the evidence is in.{yours.length ? ' This part cannot come from inside the company: hand it over and the run goes on by itself.' : ' The company owes itself this evidence: the stage reworks by itself where autonomy drives the project, and otherwise it is yours to rerun or stop.'}</p>
    {yours.map(r => <SupplyArtefact key={r.id} req={r} runId={runId} onSupplied={onSupplied} />)}
    {theirs.map(r => <div key={r.id} className="small ask"><State v="pending" /> {r.description} <span className="faint">— the company satisfies this itself ({r.kind}): {r.evidence}</span></div>)}
  </div>
}

/** One document a person hands the company: it enters as an artefact, with their name and the date on it. */
function SupplyArtefact({ req, runId, onSupplied }: { req: Any; runId: string; onSupplied: () => void }) {
  const act = useAction()
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [open, setOpen] = useState(false)
  return <div className="ask">
    <div className="row between"><span>{req.description} <span className="faint">({req.artefact_type ?? req.kind})</span></span>{open ? null : <button className="primary" onClick={() => setOpen(true)}>Supply it</button>}</div>
    {open ? <div style={{ marginTop: 6 }}>
      <input placeholder="Title, e.g. “Legal clearance, 12 Sep 2026”" value={title} onChange={e => setTitle(e.currentTarget.value)} style={{ width: '100%', marginBottom: 4 }} />
      <textarea placeholder="What was cleared, by whom, and on what terms." value={content} onChange={e => setContent(e.currentTarget.value)} rows={5} style={{ width: '100%' }} />
      <div className="row" style={{ marginTop: 4 }}>
        <button className="primary" disabled={act.busy || !title.trim() || !content.trim()} onClick={() => act.run(() => call('runs.supply_artefact', { id: runId, artefact_type: req.artefact_type ?? req.id, title, content }), () => { setOpen(false); setTitle(''); setContent(''); onSupplied() })}>Hand it over</button>
        <button className="quiet" disabled={act.busy} onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {act.error ? <div className="error">{act.error}</div> : null}
    </div> : null}
  </div>
}

function Requirements({ reqs }: { reqs: Any[] }) {
  return <div>{reqs.map(r => <div key={r.id} className="small" style={{ marginBottom: 6 }}><State v={r.satisfied ? 'approved' : r.blocking ? 'blocked' : 'pending'} /> {r.description} <span className="faint">({r.kind}{r.artefact_type ? ` <${r.artefact_type}>` : ''}{r.blocking ? '' : ', not blocking'}{r.human_supplied ? ', supplied by a person' : ''}) {r.evidence}</span></div>)}</div>
}

type OpenQ = { id: string; text: string; stage_id: string; step_id: string; actor: string; asked_at: number; answer?: string; answered_by?: string; answered_at?: number; escalated_at?: number; escalation_reason?: string; forwarded_to?: string; forwarded_at?: number; forward_message_id?: string; forward_note?: string; forward_declined?: string }
/** The four buckets the run view renders; which question is in which is decided in the runtime. */
type Buckets = { open: OpenQ[]; forwarded: OpenQ[]; triage: OpenQ[]; done: OpenQ[] }

/** Questions agents asked the human during their steps: who asked, where; answer inline (binding for later steps, messaged to the asker), forward to a persona who answers on your behalf, or take it to a meeting. */
function Questions({ run, buckets, reload, focus }: { run: Any; buckets: Buckets; reload: () => void; focus: boolean }) {
  const act = useAction()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [fwd, setFwd] = useState<Record<string, { to: string; note: string }>>({})
  const ref = useRef<HTMLDetailsElement>(null)
  const people = useAsync(async () => run.project_id ? [...await call<Any[]>('personas.list', { project_id: run.project_id }), ...await call<Any[]>('personas.list', { project_id: 'company' })] : [], [run.project_id])
  useEffect(() => { if (focus && ref.current) { ref.current.open = true; ref.current.scrollIntoView({ behavior: 'smooth', block: 'start' }) } }, [focus, run.id])
  const { open, forwarded, triage } = buckets
  const doneCount: number = (buckets as Any).done_count ?? buckets.done.length
  const who = (a: string) => a === 'unknown' ? 'an agent' : a.includes(':') ? <a href={`#/persona/${a}`}>{a.split(':')[0]}</a> : a
  const me = useMe().data
  const candidates = (q: OpenQ) => (people.data ?? []).filter(p => p.id !== q.actor)
  const row = (q: OpenQ) => {
    const f = fwd[q.id]
    return <div key={q.id} className="qrow">
      <div className="small muted">{who(q.actor)} asked in <a href={`#/run/${run.id}?stage=${q.stage_id}&step=${q.step_id}`}>{q.stage_id} / {q.step_id}</a>{q.asked_at ? ` · ${new Date(q.asked_at).toLocaleString()}` : ''}{q.escalation_reason ? <> · <span title={q.escalation_reason}>escalated by {q.escalation_reason.split(':')[0]}</span></> : null}</div>
      <div className="qtext">{q.text}</div>
      {q.forward_declined && !q.answer ? <div className="small warn">Came back: {q.forward_declined}</div> : null}
      {q.answer ? <div className="qanswer"><span className="muted small">{q.answered_by && !isMe(q.answered_by, me) ? <>{q.answered_by.startsWith('human:') ? q.answered_by.slice(6) : who(q.answered_by)} answered{q.forwarded_to ? ' on your behalf' : ''}</> : 'You answered'}{q.answered_at ? ` ${new Date(q.answered_at).toLocaleString()}` : ''}: </span>{q.answer}</div>
        : q.forwarded_to && !q.forward_declined ? <div className="small muted">Forwarded to {who(q.forwarded_to)}{q.forwarded_at ? ` ${new Date(q.forwarded_at).toLocaleString()}` : ''}{q.forward_note ? ` — "${q.forward_note}"` : ''}. They are scheduled to answer; their reply becomes the binding answer. If they decline, it comes back to you.</div>
        : !q.escalated_at && !q.id.startsWith('legacy_') ? <div className="small muted">In triage: management and the scientific lead try to answer this first; it reaches your inbox only if they cannot.</div>
        : <>
          <div className="row" style={{ marginTop: 4 }}><input placeholder="Your answer (binding for later steps; also sent to the asker)" value={drafts[q.id] ?? ''} onChange={e => setDrafts({ ...drafts, [q.id]: e.target.value })} onKeyDown={e => { if (e.key === 'Enter' && (drafts[q.id] ?? '').trim()) act.run(() => call('runs.answer_question', { id: run.id, question_id: q.id, answer: drafts[q.id] }), reload) }} style={{ flex: 1 }} /><button className="primary" disabled={act.busy || !(drafts[q.id] ?? '').trim()} onClick={() => act.run(() => call('runs.answer_question', { id: run.id, question_id: q.id, answer: drafts[q.id] }), reload)}>Answer</button><button className={f ? '' : 'quiet'} disabled={!run.project_id} title={run.project_id ? 'Let a persona answer on your behalf' : 'Needs a project (message topology)'} onClick={() => setFwd({ ...fwd, [q.id]: f ? undefined as never : { to: candidates(q)[0]?.id ?? '', note: '' } })}>Forward…</button><button className="quiet" onClick={() => go('meeting/new', { run: run.id, project: run.project_id ?? undefined, purpose: 'status', agenda: `Question from ${q.actor.split(':')[0]} (${q.stage_id}/${q.step_id}): ${q.text}` })}>Discuss in a meeting</button></div>
          {f ? <div className="row" style={{ marginTop: 4 }}>
            <select value={f.to} onChange={e => setFwd({ ...fwd, [q.id]: { ...f, to: e.target.value } })} style={{ maxWidth: 340 }}>{candidates(q).map(p => <option key={p.id} value={p.id}>{p.display_name ?? p.role}{p.project_id === 'company' ? ' (company)' : ''} · {p.role}</option>)}</select>
            <input placeholder="Optional note for them" value={f.note} onChange={e => setFwd({ ...fwd, [q.id]: { ...f, note: e.target.value } })} style={{ flex: 1 }} />
            <button className="primary" disabled={act.busy || !f.to} onClick={() => act.run(() => call('runs.forward_question', { id: run.id, question_id: q.id, to: f.to, note: f.note }), () => { setFwd({ ...fwd, [q.id]: undefined as never }); reload() })}>Forward</button>
          </div> : null}
        </>}
    </div>
  }
  return <details ref={ref} className="disclosure" open={open.length > 0 || focus}>
    <summary>Questions from the agents <span className="faint">{open.length} for you{forwarded.length ? ` · ${forwarded.length} forwarded` : ''}{triage.length ? ` · ${triage.length} in triage` : ''}{doneCount ? ` · ${doneCount} answered` : ''}</span></summary>
    <div>
      <p className="small muted">Agents ask colleagues first; what nobody in the company can answer goes through a triage by management and the scientific lead and only then reaches you. Answer here (binding for later steps, messaged to the asker), forward it to a persona who answers on your behalf, or take a bigger topic to a meeting.</p>
      {open.length ? open.map(row) : <div className="small faint">Nothing waits for you on this run.</div>}
      {forwarded.length ? <details className="disclosure inline" open><summary>forwarded ({forwarded.length})</summary><div>{forwarded.map(row)}</div></details> : null}
      {triage.length ? <details className="disclosure inline"><summary>in triage ({triage.length})</summary><div>{triage.map(row)}</div></details> : null}
      {doneCount ? <LazyDetails inline summary={<>answered ({doneCount})</>} tick={0} load={() => call<OpenQ[]>('runs.questions', { id: run.id })}>{(qs: OpenQ[]) => <div>{qs.map(row)}</div>}</LazyDetails> : null}
      {act.error ? <div className="error">{act.error}</div> : null}
    </div>
  </details>
}

/** One line about other runs of the same process in this project, so nobody mistakes an old run for the current one. */
function SiblingRuns({ run, siblings }: { run: Any; siblings: Any[] }) {
  const others = siblings.filter(r => r.id !== run.id)
  if (!others.length) return null
  const newer = others.filter(r => r.created_at > run.created_at).sort((a, b) => b.created_at - a.created_at)
  const older = others.filter(r => r.created_at < run.created_at)
  if (newer.length) { const n = newer[0]; return <div className="small" style={{ marginTop: 2 }}><span className="state pending">older run</span> a newer run of this process exists: <a href={`#/run/${n.id}`}>{fmtDate(n.created_at)} · {n.state.replace(/_/g, ' ')}</a>{newer.length > 1 ? ` (+${newer.length - 1} more)` : ''}</div> }
  return <div className="small muted" style={{ marginTop: 2 }}>newest run of this process here · {older.length} older run{older.length === 1 ? '' : 's'}: {older.map((o, i) => <span key={o.id}>{i ? ', ' : ''}<a href={`#/run/${o.id}`}>{fmtDate(o.created_at)} · {o.state.replace(/_/g, ' ')}</a></span>)}</div>
}

/**
 * The gate on screen, in full. The run carries every proposal's stage, status and verdict but not its payload —
 * that is the whole gate pack, and a run with a couple of dozen gates behind it shipped 7 MB of them on every
 * event to draw a graph that needs none of it. Only the one being looked at is fetched, here.
 */
function GatePane({ id, tick, reload }: { id: string; tick: number; reload: () => void }) {
  const q = useAsync(() => call<Any>('proposals.get', { id }), [id, tick])
  if (q.error) return <div className="error">{q.error}</div>
  if (!q.data) return <div className="muted">Loading the gate…</div>
  return <GateDetail proposal={q.data} reload={() => { reload(); q.reload() }} />
}

/**
 * What needs a person on this run, first — the same entry and the same words as the Inbox row that was clicked,
 * with the same buttons, so the page does not make the reader find them again. With nothing in the Inbox for this
 * run, the one line about where its current stage stands.
 */
function Situation({ items, summary, reload }: { items: Task[]; summary: string; reload: () => void }) {
  const act = useAction()
  if (!items.length) return summary ? <p className="lead" style={{ margin: '4px 0 10px', fontSize: 15 }}>{summary}</p> : null
  return <div className="situation" style={{ margin: '4px 0 12px' }}>
    {items.map(t => <div key={t.id} className="task" style={{ cursor: 'default' }}>
      <span className={`pri p${t.priority}`} title={`priority ${t.priority}`} />
      <div>
        <div className="t">{t.title}</div>
        <div className="d" style={{ fontSize: 14, maxWidth: '90ch' }}>{t.summary ?? t.detail}</div>
        {t.deadline ? <div className="faint small">If nobody decides by {new Date(t.deadline.at).toLocaleString()}, {t.deadline.then}.</div> : null}
        <TaskActions task={t} open={openTask} onDone={reload} act={act} />
        {act.error ? <div className="error small">{act.error}</div> : null}
      </div>
    </div>)}
  </div>
}

/**
 * A disclosure whose body is fetched the first time it is opened, and refetched on events only while it is open.
 * The heading — with its count — comes from the page; the body is what the page did not download to paint it.
 */
function LazyDetails<T>({ summary, load, children, tick, inline, open: initiallyOpen }: { summary: React.ReactNode; load: () => Promise<T>; children: (data: T) => React.ReactNode; tick: number; inline?: boolean; open?: boolean }) {
  const [open, setOpen] = useState(Boolean(initiallyOpen))
  const q = useAsync(() => open ? load() : Promise.resolve(undefined as T | undefined), [open, open ? tick : 0])
  return <details className={`disclosure${inline ? ' inline' : ''}`} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{summary}</summary>
    {open ? (q.error ? <div className="error">{q.error}</div> : q.data === undefined ? <div className="muted small">Loading…</div> : children(q.data)) : null}
  </details>
}

/**
 * The panes of one stage that read more than the run carries: its step summaries, the gate feedback its reworks
 * were given, the abstract it handed on. One `runs.stage` call, made when the first of them is opened; the
 * headings and their counts are on the page before that.
 */
function StageMore({ runId, stageId, tick, stepCount, reworks, hasAbstract, artefacts, focusStep }: { runId: string; stageId: string; tick: number; stepCount: number; reworks: number; hasAbstract: boolean; artefacts: Any[]; focusStep?: string }) {
  const [wanted, setWanted] = useState(Boolean(focusStep))
  const q = useAsync(() => wanted ? call<Any>('runs.stage', { id: runId, stage_id: stageId }) : Promise.resolve(undefined), [runId, stageId, wanted, wanted ? tick : 0])
  const body = (render: (x: Any) => React.ReactNode) => q.error ? <div className="error">{q.error}</div> : !q.data ? <div className="muted small">Loading…</div> : render(q.data)
  const want = (e: React.SyntheticEvent<HTMLDetailsElement>) => { if (e.currentTarget.open) setWanted(true) }
  const feedback = (x: Any) => <Decisions decisions={(x.decisions as Any[]).filter(d => ['blocked', 'rejected'].includes(d.outcome))} proposals={[]} />
  return <>
    {reworks ? <details className="disclosure" onToggle={want}><summary>Gate feedback being worked in <span className="faint">{reworks} rework{reworks > 1 ? 's' : ''} · latest first</span></summary><div className="small">{body(feedback)}</div></details> : null}
    <details className="disclosure" open={Boolean(focusStep)} onToggle={want}><summary>Steps ({stepCount} run{stepCount === 1 ? '' : 's'})</summary><div>{body(x => <Steps stepRuns={x.step_runs} artefacts={artefacts} decisions={x.decisions} {...(focusStep ? { focusStep } : {})} />)}</div></details>
    {hasAbstract ? <details className="disclosure" onToggle={want}><summary>Abstract passed to the next stage</summary><div>{body(x => <Markdown text={x.abstract ?? ''} />)}</div></details> : null}
  </>
}
