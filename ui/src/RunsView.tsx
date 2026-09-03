import { useEffect, useState } from 'react'
import { call, fmtUsd, fmtTime, short } from './api.ts'
import { State, useAction, useAsync, type EventSink, type Tab } from './App.tsx'
import { ArtefactBody, Markdown } from './Markdown.tsx'
import { StageGraph, type Selection } from './StageGraph.tsx'
import { GateDetail } from './GateDetail.tsx'

type Any = Record<string, any>
interface Props { selectedId?: string; navigate: (tab: Tab, id?: string) => void; tick: number; onEvent: EventSink }

export function RunsView({ selectedId, navigate, tick, onEvent }: Props) {
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const runs = useAsync(() => call<Any[]>('runs.list'), [tick])
  const [showStart, setShowStart] = useState(false)
  return (
    <div className="split">
      <div>
        <div className="row between" style={{ marginBottom: 8 }}><h2>Runs</h2><button onClick={() => setShowStart(s => !s)}>{showStart ? 'Cancel' : 'Start a run'}</button></div>
        {showStart && processes.data ? <StartRun processes={processes.data} onDone={id => { setShowStart(false); navigate('runs', id) }} /> : null}
        <div className="list">
          {(runs.data ?? []).map(r => (
            <div key={r.id} className={`item ${r.id === selectedId ? 'active' : ''}`} onClick={() => navigate('runs', r.id)}>
              <div className="row between"><span className="t">{processes.data?.find(p => p.id === r.process_id)?.display_name ?? r.process_id}</span><State v={r.state} /></div>
              <div className="small muted">{r.current_stage_id ?? 'completed'} · {r.project_id ?? 'no project'} · {fmtTime(r.created_at)}</div>
            </div>
          ))}
          {runs.data && runs.data.length === 0 ? <div className="empty">No runs yet. Start one: pick a process and describe what it should work on.</div> : null}
        </div>
        <h3 style={{ marginTop: 24 }}>Processes</h3>
        {(processes.data ?? []).map(p => <details key={p.id} style={{ marginBottom: 6 }}><summary>{p.display_name} <span className="faint">{p.version}, {p.stages.length} stages</span></summary><p className="small muted" style={{ margin: '6px 0' }}>{p.mission}</p><ol className="small" style={{ paddingLeft: 20, margin: 0 }}>{p.stages.map((s: Any) => <li key={s.id}>{s.display_name} <span className="faint">{s.owner}, {s.gate.type.replace('_', ' ')}</span></li>)}</ol></details>)}
      </div>
      <div>{selectedId ? <RunDetail id={selectedId} tick={tick} onEvent={onEvent} navigate={navigate} /> : <div className="empty">Select a run to see its stage-gate graph, or start a new one. Specialist agents execute each stage; the gate opens once management decides.</div>}</div>
    </div>
  )
}

function StartRun({ processes, onDone }: { processes: Any[]; onDone: (id: string) => void }) {
  const [pid, setPid] = useState(processes[0]?.id ?? '')
  const [brief, setBrief] = useState('')
  const [project, setProject] = useState('')
  const [cap, setCap] = useState('10')
  const act = useAction()
  return (
    <div className="section" style={{ borderTop: 0, paddingTop: 0 }}>
      <select value={pid} onChange={e => setPid(e.target.value)}>{processes.map(p => <option key={p.id} value={p.id}>{p.display_name}</option>)}</select>
      <textarea style={{ marginTop: 6 }} placeholder="What should this run work on?" value={brief} onChange={e => setBrief(e.target.value)} />
      <div className="row" style={{ marginTop: 6 }}><input placeholder="Project (optional)" value={project} onChange={e => setProject(e.target.value)} /><input style={{ width: 84 }} value={cap} onChange={e => setCap(e.target.value)} title="Budget cap in USD" aria-label="Budget cap USD" /></div>
      <div className="row" style={{ marginTop: 8 }}><button className="primary" disabled={act.busy || !pid} onClick={() => act.run(async () => { const r = await call<Any>('runs.create', { process_id: pid, brief, ...(project ? { project_id: project } : {}), budget_cap_usd: Number(cap) || 10 }); onDone(r.id) })}>Start run</button>{act.error ? <span className="error">{act.error}</span> : null}</div>
    </div>
  )
}

function RunDetail({ id, tick, onEvent, navigate }: { id: string; tick: number; onEvent: EventSink; navigate: (tab: Tab, id?: string) => void }) {
  const d = useAsync(() => call<Any>('runs.get', { id }), [id, tick])
  const [live, setLive] = useState<string[]>([])
  const [sel, setSel] = useState<Selection | null>(null)
  const [view, setView] = useState<'card' | 'artefacts' | 'steps' | 'abstract'>('card')
  const [steer, setSteer] = useState('')
  const act = useAction()
  useEffect(() => { setLive([]); setSel(null) }, [id])
  useEffect(() => onEvent(e => {
    if (e.ref_id !== id) return
    if (e.type === 'process/step-delta') setLive(l => appendDelta(l, e.actor, String(e.payload.delta)))
    else if (e.type === 'process/step-started') setLive(l => [...l, `${e.actor} started ${e.payload.step_id}`])
    else if (e.type === 'agent/retry' || e.type === 'agent/error') setLive(l => [...l, `${e.type}: ${String(e.payload.detail)}`])
    else if (!e.ephemeral) setLive(l => [...l, e.type])
  }), [id, onEvent])
  if (d.error) return <div className="error">{d.error}</div>
  if (!d.data) return <div className="muted">Loading…</div>
  const { run, process, stage, management_card, requirements, stage_runs, step_runs, artefacts, proposals, budget, jobs } = d.data
  const selection: Selection = sel ?? (run.state === 'waiting_gate' && run.current_stage_id ? { kind: 'gate', id: run.current_stage_id } : { kind: 'stage', id: run.current_stage_id ?? process.stages[process.stages.length - 1].id })
  const selStage: Any = process.stages.find((s: Any) => s.id === selection.id)
  const selProposal = [...proposals].reverse().find((p: Any) => p.stage_id === selection.id)
  const activeJob = jobs.find((j: Any) => j.status === 'running' || j.status === 'queued')
  const pct = Math.min(100, (budget.spent_usd / (budget.cap_usd || 1)) * 100)
  const refresh = () => d.reload()
  const stageArtefacts = artefacts.filter((a: Any) => a.stage_id === selection.id)
  const stageStepRuns = step_runs.filter((s: Any) => stage_runs.some((sr: Any) => sr.id === s.stage_run_id && sr.stage_id === selection.id))
  const isCurrent = selection.id === run.current_stage_id
  return (
    <div>
      <div className="header">
        <div><div className="title">{process.display_name}</div><div className="meta">{run.id} · version {run.process_version} · {run.project_id ?? 'no project'} · started by {run.initiator ?? 'unknown'}{run.run_context.topic ? ` · “${String(run.run_context.topic).slice(0, 90)}”` : ''}</div></div>
        <div className="row"><State v={run.state} /><span className="small muted" title="Spent of budget cap">{fmtUsd(budget.spent_usd)} / {fmtUsd(budget.cap_usd)}</span><div className="bar" style={{ width: 90 }}><div style={{ width: `${pct}%`, background: pct > 90 ? 'var(--bad)' : pct > 60 ? 'var(--warn)' : 'var(--accent)' }} /></div></div>
      </div>
      <StageGraph process={process} run={run} proposals={proposals} selected={selection} onSelect={s => { setSel(s); setView('card') }} />
      {run.last_error ? <div className="error" style={{ margin: '8px 0' }}>{run.last_error}</div> : null}
      <div className="toolbar" style={{ margin: '8px 0 4px' }}>
        <button className="primary" disabled={act.busy || run.state !== 'running' || Boolean(activeJob)} onClick={() => act.run(() => call('runs.execute', { id }), refresh)}>{activeJob ? 'Agents working…' : 'Execute stage'}</button>
        <button disabled={act.busy || run.state !== 'running' || artefacts.filter((a: Any) => a.stage_id === run.current_stage_id).length === 0} onClick={() => act.run(async () => { await call<Any>('runs.propose', { id, confidence: 0.9 }); setSel({ kind: 'gate', id: run.current_stage_id }) }, refresh)}>Propose gate</button>
        <span className="sep" />
        <button disabled={act.busy || !['running', 'executing'].includes(run.state)} onClick={() => act.run(() => call('runs.interrupt', { id }), refresh)}>Interrupt</button>
        <button disabled={act.busy || !['interrupted', 'failed', 'blocked_budget'].includes(run.state)} onClick={() => act.run(() => call('runs.resume', { id }), refresh)}>Resume</button>
        {run.state === 'blocked_budget' ? <button onClick={() => act.run(() => call('runs.set_budget', { id, cap_usd: (budget.cap_usd || 10) * 2 }), refresh)}>Double budget cap</button> : null}
        <span className="sep" />
        <button className="quiet" onClick={() => navigate('meetings', `new:${id}`)}>Call a meeting</button>
        <input style={{ flex: 1, minWidth: 220 }} placeholder="Steer: an instruction for the agents (also unblocks a failed run)" value={steer} onChange={e => setSteer(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && steer) act.run(() => call('runs.steer', { id, instruction: steer }), () => { setSteer(''); refresh() }) }} />
      </div>
      {act.error ? <div className="error">{act.error}</div> : null}
      {activeJob || live.length ? <details open={Boolean(activeJob)} style={{ margin: '6px 0' }}><summary>{activeJob ? 'Activity (agents working)' : 'Activity log'}</summary><div className="log">{live.slice(-80).map((l, i) => <div key={i}>{l}</div>)}</div></details> : null}

      {selection.kind === 'gate' && selProposal ? <><h2 style={{ marginTop: 18 }}>Gate after {selStage.display_name}</h2><GateDetail proposal={selProposal} reload={refresh} /></>
      : selection.kind === 'gate' ? <div className="empty">No proposal for this gate yet. Execute the stage, then propose the gate.</div>
      : <div className="detail">
          <div>
            <div className="menu">{(['card', 'artefacts', 'steps', 'abstract'] as const).map(t => <button key={t} className={view === t ? 'active' : ''} onClick={() => setView(t)}>{t === 'card' ? 'Management card' : t === 'artefacts' ? `Artefacts (${stageArtefacts.length})` : t === 'steps' ? `Steps (${stageStepRuns.length})` : 'Abstract'}</button>)}</div>
            {view === 'card' ? <Markdown text={isCurrent && stage ? management_card : renderCardFallback(selStage)} /> : null}
            {view === 'artefacts' ? <Artefacts artefacts={stageArtefacts} /> : null}
            {view === 'steps' ? <Steps stepRuns={stageStepRuns} /> : null}
            {view === 'abstract' ? (run.run_context.abstracts?.[selection.id] ? <Markdown text={run.run_context.abstracts[selection.id]} /> : <div className="empty">The abstract is written when this stage's gate is approved.</div>) : null}
          </div>
          <div className="facts">
            <dl>
              <dt>Stage</dt><dd>{selStage.display_name}</dd>
              <dt>Owner</dt><dd>{selStage.owner}</dd>
              <dt>Gate</dt><dd>{selStage.gate.type.replace('_', ' ')} · SLA {selStage.gate.sla_seconds}s → {selStage.gate.escalation}</dd>
              <dt>Reviewers</dt><dd>{selStage.gate.reviewers.join(', ') || 'escalation ladder'}</dd>
              <dt>Jury</dt><dd>{selStage.gate.jury.join(', ') || 'default four roles'}</dd>
              <dt>Cost</dt><dd>{fmtUsd(budget.per_stage[selection.id])}</dd>
            </dl>
            {isCurrent && requirements.length ? <div className="section"><h3>Requirements</h3><Requirements reqs={requirements} runId={id} onTick={refresh} /></div> : null}
            {run.run_context.open_questions?.length ? <div className="section"><h3>Open questions from agents</h3><ul className="small" style={{ paddingLeft: 18, margin: 0 }}>{(run.run_context.open_questions as string[]).map((q, i) => <li key={i}>{q}</li>)}</ul></div> : null}
            {(run.run_context.steers as Any[] | undefined)?.length ? <div className="section"><h3>Steering</h3>{(run.run_context.steers as Any[]).map((s, i) => <div key={i} className="small">{s.text} <span className="faint">{s.by}</span></div>)}</div> : null}
          </div>
        </div>}
    </div>
  )
}

function renderCardFallback(stage: Any): string {
  const md = stage.metadata
  return [`# ${stage.display_name}`, '', md.description, md.purpose ? `\n**Purpose:** ${md.purpose}` : '', md.comments ? `\n> ${md.comments}` : '', md.key_questions.length ? `\n**Key questions**\n${md.key_questions.map((q: string, i: number) => `${i + 1}. ${q}`).join('\n')}` : '', md.expected_artefacts.length ? `\n**Expected artefacts:** ${md.expected_artefacts.join(', ')}` : ''].join('\n')
}

function appendDelta(log: string[], actor: string, delta: string): string[] {
  const last = log[log.length - 1]
  const prefix = `${actor}: `
  if (last && last.startsWith(prefix) && last.length < 600) return [...log.slice(0, -1), last + delta]
  return [...log, prefix + delta]
}

export function Artefacts({ artefacts }: { artefacts: Any[] }) {
  const [sel, setSel] = useState<string>('')
  const current = artefacts.find(x => x.id === sel) ?? artefacts[artefacts.length - 1]
  if (!artefacts.length) return <div className="empty">No artefacts for this stage yet. Executing the stage makes the agents publish their findings here.</div>
  return (
    <div>
      <table style={{ marginBottom: 12 }}><tbody>{artefacts.map(a => <tr key={a.id} onClick={() => setSel(a.id)} style={{ cursor: 'pointer', background: a.id === current?.id ? 'var(--paper-2)' : undefined }}><td>{a.title}</td><td className="muted">{a.kind}</td><td className="muted">{a.created_by}</td><td className="mono faint">{a.content_hash}</td><td>{a.agent_session_id ? <a href={`/?session=${a.agent_session_id}`} target="_blank" rel="noreferrer">session</a> : null}</td></tr>)}</tbody></table>
      {current ? <ArtefactBody kind={current.kind} content={current.content} /> : null}
    </div>
  )
}

function Steps({ stepRuns }: { stepRuns: Any[] }) {
  if (!stepRuns.length) return <div className="empty">This stage has not been executed yet.</div>
  return <table><thead><tr><th>Step</th><th>Agent</th><th>Result</th></tr></thead><tbody>{[...stepRuns].reverse().map(s => <tr key={s.id}><td style={{ width: 150 }}>{s.step_id}<br /><State v={s.state} /></td><td style={{ width: 210 }} className="muted">{s.actor}<br />{s.agent_session_id ? <a href={`/?session=${s.agent_session_id}`} target="_blank" rel="noreferrer">session {short(s.agent_session_id)}</a> : null}<br />{fmtUsd(s.cost_usd)}, {s.input_tokens}/{s.output_tokens} tokens</td><td>{s.error ? <div className="error">{s.error}</div> : null}<div className="wrap">{s.summary}</div></td></tr>)}</tbody></table>
}

function Requirements({ reqs, runId, onTick }: { reqs: Any[]; runId: string; onTick: () => void }) {
  const act = useAction()
  return <div>{reqs.map(r => <div key={r.id} className="small" style={{ marginBottom: 6 }}>
    <State v={r.satisfied ? 'approved' : r.blocking ? 'failed' : 'pending'} /> {r.id} <span className="faint">{r.kind}{r.abort_on_match ? ', aborts on match' : ''}</span>
    <div>{r.description}</div><div className="faint">{r.evidence}</div>
    {['checklist', 'manual', 'web_search'].includes(r.kind) && !r.satisfied ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('runs.tick_requirement', { id: runId, requirement_id: r.id, kind: r.kind }), onTick)}>Mark done</button> : null}
  </div>)}</div>
}
