import { useEffect, useState } from 'react'
import { call, fmtUsd, fmtTime, short } from './api.ts'
import { Badge, useAction, useAsync, type EventSink, type Tab } from './App.tsx'
import { ArtefactBody, Markdown } from './Markdown.tsx'

type Any = Record<string, any>
interface Props { selectedId?: string; navigate: (tab: Tab, id?: string) => void; tick: number; onEvent: EventSink }

export function RunsView({ selectedId, navigate, tick, onEvent }: Props) {
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const runs = useAsync(() => call<Any[]>('runs.list'), [tick])
  const [showStart, setShowStart] = useState(false)
  return (
    <div className="grid3">
      <div>
        <div className="panel">
          <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>Runs</h2><button className="primary" onClick={() => setShowStart(s => !s)}>+ Start run</button></div>
          {showStart && processes.data ? <StartRun processes={processes.data} onDone={id => { setShowStart(false); navigate('runs', id) }} /> : null}
          <div className="list" style={{ marginTop: 10 }}>
            {(runs.data ?? []).map(r => (
              <div key={r.id} className={`item ${r.id === selectedId ? 'active' : ''}`} onClick={() => navigate('runs', r.id)}>
                <div className="row" style={{ justifyContent: 'space-between' }}><b>{r.process_id}</b><Badge v={r.state} /></div>
                <div className="small muted">{r.id} · stage {r.current_stage_id ?? 'done'} · {r.project_id ?? 'no project'} · {fmtTime(r.created_at)}</div>
              </div>
            ))}
            {runs.data && runs.data.length === 0 ? <div className="muted small">No runs yet.</div> : null}
          </div>
        </div>
        <div className="panel">
          <h2>Processes</h2>
          {(processes.data ?? []).map(p => <details key={p.id}><summary><b>{p.display_name}</b> <span className="muted small">{p.id}@{p.version} · {p.stages.length} stages</span></summary><div className="small" style={{ margin: '6px 0' }}>{p.mission}</div><ol className="small">{p.stages.map((s: Any) => <li key={s.id}>{s.display_name} <span className="muted">— {s.owner}, gate {s.gate.type}</span></li>)}</ol></details>)}
        </div>
      </div>
      <div>{selectedId ? <RunDetail id={selectedId} tick={tick} onEvent={onEvent} navigate={navigate} /> : <div className="panel muted">Select a run or start one. Each stage is executed by specialist agents; the gate is proposed with the management card and artefact pack, then decided by the jury and management.</div>}</div>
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
    <div style={{ marginTop: 10 }}>
      <select value={pid} onChange={e => setPid(e.target.value)}>{processes.map(p => <option key={p.id} value={p.id}>{p.display_name} ({p.id}@{p.version})</option>)}</select>
      <textarea style={{ marginTop: 6 }} placeholder="Brief: what should this run work on?" value={brief} onChange={e => setBrief(e.target.value)} />
      <div className="row" style={{ marginTop: 6 }}><input placeholder="project id (optional, e.g. qwen-eval)" value={project} onChange={e => setProject(e.target.value)} /><input style={{ width: 90 }} value={cap} onChange={e => setCap(e.target.value)} title="budget cap USD" /></div>
      <div className="row" style={{ marginTop: 6 }}><button className="primary" disabled={act.busy || !pid} onClick={() => act.run(async () => { const r = await call<Any>('runs.create', { process_id: pid, brief, ...(project ? { project_id: project } : {}), budget_cap_usd: Number(cap) || 10 }); onDone(r.id) })}>Start</button>{act.error ? <span className="error">{act.error}</span> : null}</div>
    </div>
  )
}

function RunDetail({ id, tick, onEvent, navigate }: { id: string; tick: number; onEvent: EventSink; navigate: (tab: Tab, id?: string) => void }) {
  const d = useAsync(() => call<Any>('runs.get', { id }), [id, tick])
  const [live, setLive] = useState<string[]>([])
  const [tab, setTab] = useState<'card' | 'artefacts' | 'steps' | 'requirements' | 'budget' | 'abstracts'>('card')
  const act = useAction()
  const [steer, setSteer] = useState('')
  useEffect(() => { setLive([]) }, [id])
  useEffect(() => onEvent(e => {
    if (e.ref_id !== id) return
    if (e.type === 'process/step-delta') setLive(l => appendDelta(l, `${e.actor}`, String(e.payload.delta)))
    else if (e.type === 'process/step-started') setLive(l => [...l, `▶ ${e.actor} started ${e.payload.step_id}`])
    else if (e.type === 'agent/retry' || e.type === 'agent/error') setLive(l => [...l, `⚠ ${e.type}: ${String(e.payload.detail)}`])
    else if (!e.ephemeral) setLive(l => [...l, `• ${e.type}`])
  }), [id, onEvent])
  if (d.error) return <div className="error">{d.error}</div>
  if (!d.data) return <div className="muted">loading…</div>
  const { run, process, stage, management_card, requirements, stage_runs, step_runs, artefacts, proposals, budget, jobs } = d.data
  const stageState = (sid: string) => run.completed_stages.includes(sid) ? 'done' : sid === run.current_stage_id ? (run.state === 'waiting_gate' ? 'waiting' : ['failed', 'blocked_budget', 'aborted'].includes(run.state) ? 'failed' : 'current') : ''
  const activeJob = jobs.find((j: Any) => j.status === 'running' || j.status === 'queued')
  const pendingProposal = proposals.find((p: Any) => p.status === 'pending')
  const refresh = () => d.reload()
  return (
    <div>
      <div className="panel">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div><b style={{ fontSize: 16 }}>{process.display_name}</b> <span className="muted small">{run.id} · v{run.process_version} · {run.project_id ?? 'no project'} · initiator {run.initiator ?? '—'}</span></div>
          <Badge v={run.state} />
        </div>
        <div className="stepper">
          {process.stages.map((s: Any, i: number) => (
            <div key={s.id} style={{ display: 'contents' }}>
              {i > 0 ? <div className={`connector ${run.completed_stages.includes(process.stages[i - 1].id) ? 'done' : ''}`} /> : null}
              <div className={`stage ${stageState(s.id)}`}><div className="circle">{run.completed_stages.includes(s.id) ? '✓' : i + 1}</div><div style={{ marginTop: 4 }}>{s.display_name}</div><div className="muted">{s.gate.type}</div></div>
            </div>
          ))}
        </div>
        {run.last_error ? <div className="error">{run.last_error}</div> : null}
        <div className="row" style={{ marginTop: 8 }}>
          <button className="primary" disabled={act.busy || run.state !== 'running' || Boolean(activeJob)} onClick={() => act.run(() => call('runs.execute', { id }), refresh)}>▶ Execute stage</button>
          <button disabled={act.busy || run.state !== 'running' || artefacts.filter((a: Any) => a.stage_id === run.current_stage_id).length === 0} onClick={() => act.run(async () => { const r = await call<Any>('runs.propose', { id, confidence: 0.9 }); if (r.proposal) navigate('gates', r.proposal.id) }, refresh)}>◇ Propose gate</button>
          {pendingProposal ? <button onClick={() => navigate('gates', pendingProposal.id)}>Open gate {short(pendingProposal.id, 12)}</button> : null}
          <button disabled={act.busy || !['running', 'executing'].includes(run.state)} onClick={() => act.run(() => call('runs.interrupt', { id }), refresh)}>⏸ Interrupt</button>
          <button disabled={act.busy || !['interrupted', 'failed', 'blocked_budget'].includes(run.state)} onClick={() => act.run(() => call('runs.resume', { id }), refresh)}>↻ Resume</button>
          {run.state === 'blocked_budget' ? <button onClick={() => act.run(() => call('runs.set_budget', { id, cap_usd: (budget.cap_usd || 10) * 2 }), refresh)}>Double budget cap</button> : null}
          <button onClick={() => navigate('meetings', `new:${id}`)}>☎ Meeting about this run</button>
        </div>
        <div className="row" style={{ marginTop: 8 }}><input placeholder="Steer: instruction to the agents (unblocks failed/blocked runs)" value={steer} onChange={e => setSteer(e.target.value)} /><button disabled={!steer || act.busy} onClick={() => act.run(() => call('runs.steer', { id, instruction: steer }), () => { setSteer(''); refresh() })}>Steer</button></div>
        {act.error ? <div className="error" style={{ marginTop: 8 }}>{act.error}</div> : null}
        {activeJob || live.length ? <details open={Boolean(activeJob)} style={{ marginTop: 10 }}><summary>{activeJob ? `Agents working… (job ${short(activeJob.id, 12)})` : 'Activity log'}</summary><div className="log">{live.slice(-80).map((l, i) => <div key={i}>{l}</div>)}</div></details> : null}
      </div>
      <div className="panel">
        <div className="tabs">{(['card', 'artefacts', 'steps', 'requirements', 'budget', 'abstracts'] as const).map(t => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t}{t === 'artefacts' ? ` (${artefacts.length})` : t === 'requirements' && requirements.length ? ` (${requirements.filter((r: Any) => !r.satisfied && r.blocking).length} blocking)` : ''}</button>)}</div>
        {tab === 'card' ? (stage ? <Markdown text={management_card} /> : <div className="muted">Process completed.</div>) : null}
        {tab === 'artefacts' ? <Artefacts artefacts={artefacts} /> : null}
        {tab === 'steps' ? <Steps stageRuns={stage_runs} stepRuns={step_runs} /> : null}
        {tab === 'requirements' ? <Requirements reqs={requirements} runId={id} onTick={refresh} /> : null}
        {tab === 'budget' ? <Budget budget={budget} process={process} /> : null}
        {tab === 'abstracts' ? <div>{Object.entries((run.run_context.abstracts ?? {}) as Record<string, string>).map(([k, v]) => <div key={k}><h3>{k}</h3><Markdown text={v} /></div>)}{!run.run_context.abstracts ? <div className="muted">No completed stages yet.</div> : null}{run.run_context.open_questions ? <><h3>Open questions from agents</h3><ul>{(run.run_context.open_questions as string[]).map((q, i) => <li key={i}>{q}</li>)}</ul></> : null}</div> : null}
      </div>
    </div>
  )
}

function appendDelta(log: string[], actor: string, delta: string): string[] {
  const last = log[log.length - 1]
  const prefix = `${actor}: `
  if (last && last.startsWith(prefix) && !last.startsWith('▶') && last.length < 600) return [...log.slice(0, -1), last + delta]
  return [...log, prefix + delta]
}

export function Artefacts({ artefacts }: { artefacts: Any[] }) {
  const [sel, setSel] = useState<string>(artefacts[artefacts.length - 1]?.id ?? '')
  useEffect(() => { if (!artefacts.some(a => a.id === sel)) setSel(artefacts[artefacts.length - 1]?.id ?? '') }, [artefacts, sel])
  const a = artefacts.find(x => x.id === sel)
  if (!artefacts.length) return <div className="muted">No artefacts yet. Execute the stage: agents publish their findings here.</div>
  return (
    <div>
      <div className="tabs">{artefacts.map(x => <button key={x.id} className={x.id === sel ? 'active' : ''} onClick={() => setSel(x.id)} title={x.id}>{x.title.slice(0, 40)} <span className="muted">[{x.kind}]</span></button>)}</div>
      {a ? <div><div className="small muted" style={{ marginBottom: 8 }}>{a.id} · {a.stage_id}/{a.step_id ?? '—'} · by {a.created_by} · hash {a.content_hash} · {a.agent_session_id ? <>session <a href={`/?session=${a.agent_session_id}`} target="_blank" rel="noreferrer">{short(a.agent_session_id)}</a> · </> : null}{a.participants?.length ? `participants ${a.participants.map((p: Any) => p.instance_id).join(', ')}` : ''}</div><ArtefactBody kind={a.kind} content={a.content} /></div> : null}
    </div>
  )
}

function Steps({ stageRuns, stepRuns }: { stageRuns: Any[]; stepRuns: Any[] }) {
  if (!stageRuns.length) return <div className="muted">No stage executions yet.</div>
  return <div>{[...stageRuns].reverse().map(sr => (
    <div key={sr.id} style={{ marginBottom: 12 }}>
      <div className="row"><b>{sr.stage_id}</b> attempt {sr.attempt} <Badge v={sr.state} /> <span className="muted small">{fmtUsd(sr.cost_usd)} · {sr.artefact_ids.length} artefacts{sr.error ? ` · ${sr.error}` : ''}</span></div>
      <table className="small" style={{ width: '100%', marginTop: 4 }}><tbody>
        {stepRuns.filter(s => s.stage_run_id === sr.id).map(s => <tr key={s.id}><td style={{ width: 130 }}><b>{s.step_id}</b><br /><Badge v={s.state} /></td><td style={{ width: 190 }} className="muted">{s.actor}<br />{s.agent_session_id ? <a href={`/?session=${s.agent_session_id}`} target="_blank" rel="noreferrer">session {short(s.agent_session_id)}</a> : null}<br />{fmtUsd(s.cost_usd)} · {s.input_tokens}/{s.output_tokens} tok</td><td>{s.error ? <span className="error">{s.error}</span> : null}<div className="wrap">{s.summary}</div></td></tr>)}
      </tbody></table>
    </div>
  ))}</div>
}

function Requirements({ reqs, runId, onTick }: { reqs: Any[]; runId: string; onTick: () => void }) {
  const act = useAction()
  if (!reqs.length) return <div className="muted">This gate has no extra requirements (artefact check only).</div>
  return <div className="list">{reqs.map(r => <div key={r.id} className="item" style={{ cursor: 'default' }}>
    <div className="row"><b>{r.id}</b> <span className="badge">{r.kind}</span> <span className={`badge ${r.satisfied ? 'approved' : r.blocking ? 'failed' : 'needs_discussion'}`}>{r.satisfied ? 'satisfied' : r.blocking ? 'blocking' : 'advisory'}</span>{r.abort_on_match ? <span className="badge failed">abort on match</span> : null}</div>
    <div className="small">{r.description}</div><div className="small muted">{r.evidence}</div>
    {['checklist', 'manual', 'web_search'].includes(r.kind) && !r.satisfied ? <button style={{ marginTop: 6 }} disabled={act.busy} onClick={() => act.run(() => call('runs.tick_requirement', { id: runId, requirement_id: r.id, kind: r.kind }), onTick)}>Mark done</button> : null}
  </div>)}</div>
}

function Budget({ budget, process }: { budget: Any; process: Any }) {
  const pct = Math.min(100, (budget.spent_usd / (budget.cap_usd || 1)) * 100)
  return <div>
    <div className="kv"><span>Spent</span><b>{fmtUsd(budget.spent_usd)} of {fmtUsd(budget.cap_usd)} ({pct.toFixed(1)}%)</b><span>Tokens</span><span>{budget.input_tokens} in / {budget.output_tokens} out</span></div>
    <div className="bar" style={{ margin: '8px 0 14px' }}><div style={{ width: `${pct}%`, background: pct > 90 ? 'var(--bad)' : pct > 60 ? 'var(--warn)' : 'var(--accent)' }} /></div>
    <h3>Per stage</h3>
    {process.stages.map((s: Any) => { const v = budget.per_stage[s.id] ?? 0; return <div key={s.id} className="row" style={{ marginBottom: 4 }}><span style={{ width: 180 }} className="small">{s.display_name}</span><div className="bar" style={{ flex: 1 }}><div style={{ width: `${Math.min(100, (v / (budget.cap_usd || 1)) * 100)}%` }} /></div><span className="small mono" style={{ width: 80, textAlign: 'right' }}>{fmtUsd(v)}</span></div> })}
  </div>
}
