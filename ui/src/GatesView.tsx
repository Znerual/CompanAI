import { useState } from 'react'
import { call, fmtDate, fmtUsd, short } from './api.ts'
import { Badge, useAction, useAsync, type EventSink, type Tab } from './App.tsx'
import { Markdown } from './Markdown.tsx'

type Any = Record<string, any>
interface Props { selectedId?: string; navigate: (tab: Tab, id?: string) => void; tick: number; onEvent: EventSink }

export function GatesView({ selectedId, navigate, tick }: Props) {
  const pending = useAsync(() => call<Any[]>('proposals.pending'), [tick])
  const all = useAsync(() => call<Any[]>('proposals.list', { limit: 50 }), [tick])
  const decisions = useAsync(() => call<Any[]>('decisions.list', { limit: 50 }), [tick])
  return (
    <div className="grid3">
      <div>
        <div className="panel"><h2>Pending gates</h2><div className="list">
          {(pending.data ?? []).map(p => <div key={p.id} className={`item ${p.id === selectedId ? 'active' : ''}`} onClick={() => navigate('gates', p.id)}><div className="row" style={{ justifyContent: 'space-between' }}><b>{p.process_id} / {p.stage_id}</b><span className="badge">{p.gate_type}</span></div><div className="small muted">{p.id} · by {p.proposer} · SLA until {fmtDate(p.deadline_at)}{p.escalated_level ? ` · escalated L${p.escalated_level}` : ''}{p.jury ? ` · jury: ${p.jury.synthesis.recommendation}` : ''}</div></div>)}
          {pending.data?.length === 0 ? <div className="muted small">Nothing waits for a decision.</div> : null}
        </div></div>
        <div className="panel"><h2>Recent proposals</h2><div className="list">{(all.data ?? []).filter(p => p.status !== 'pending').slice(0, 15).map(p => <div key={p.id} className={`item ${p.id === selectedId ? 'active' : ''}`} onClick={() => navigate('gates', p.id)}><div className="row" style={{ justifyContent: 'space-between' }}><span>{p.process_id} / {p.stage_id}</span><Badge v={p.status} /></div><div className="small muted">{p.id}</div></div>)}</div></div>
        <div className="panel"><h2>Decision log</h2><div className="list small">{(decisions.data ?? []).slice().reverse().slice(0, 20).map(d => <div key={d.id} className="item" style={{ cursor: 'default' }}><Badge v={d.outcome} /> {d.stage_id} by <b>{d.decided_by}</b> — {d.reason}<div className="muted mono">{d.id} · hash {short(d.hash, 12)} ← {short(d.prev_hash, 12) || 'genesis'}</div></div>)}</div></div>
      </div>
      <div>{selectedId ? <ProposalDetail id={selectedId} tick={tick} navigate={navigate} /> : <div className="panel muted">Select a proposal. Management sees the stage card, the artefact pack and the requirement checks; the jury votes; you ask one-point questions; then decide. Every decision is hash-chained.</div>}</div>
    </div>
  )
}

function ProposalDetail({ id, tick, navigate }: { id: string; tick: number; navigate: (tab: Tab, id?: string) => void }) {
  const d = useAsync(() => call<Any>('proposals.get', { id }), [id, tick])
  const act = useAction()
  const [tab, setTab] = useState<'card' | 'pack' | 'jury' | 'steps'>('card')
  const [reason, setReason] = useState('')
  const [by, setBy] = useState('chairman')
  const [q, setQ] = useState('')
  const [to, setTo] = useState('management')
  const [answers, setAnswers] = useState<{ q: string; to: string; a: string; job?: string }[]>([])
  const [asking, setAsking] = useState(false)
  if (d.error) return <div className="error">{d.error}</div>
  if (!d.data) return <div className="muted">loading…</div>
  const p = d.data
  const gate = p.payload.gate as Any
  const decideDisabled = act.busy || p.status !== 'pending'
  return <div>
    <div className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}><div><b style={{ fontSize: 16 }}>{p.payload.stage_display}</b> <span className="muted small">{p.process_id} v{p.process_version} · run <a href={`#/runs/${p.run_id}`}>{p.run_id}</a></span></div><div className="row"><span className="badge">{p.gate_type}</span><Badge v={p.status} /><span className="badge">risk {p.risk}</span></div></div>
      <div className="kv small" style={{ marginTop: 8 }}><span>Proposer</span><span>{p.proposer}</span><span>Reviewers</span><span>{gate.reviewers?.join(', ') || 'escalation ladder'}</span><span>Jury</span><span>{gate.jury?.join(', ') || 'default (budget, scientific, engineering, business)'}</span><span>SLA</span><span>until {fmtDate(p.deadline_at)} → {p.escalation}{p.escalated_level ? ` (escalated L${p.escalated_level})` : ''}</span><span>Cost</span><span>stage {fmtUsd(p.payload.stage_cost_usd)} · run {fmtUsd(p.payload.run_cost_usd)} / cap {fmtUsd(p.payload.budget_cap_usd)}</span><span>Prompt hash</span><span className="mono">{p.prompt_hash}</span></div>
      {(p.payload.requirements as Any[])?.length ? <div style={{ marginTop: 8 }}>{(p.payload.requirements as Any[]).map(r => <span key={r.id} className={`badge ${r.satisfied ? 'approved' : r.blocking ? 'failed' : 'needs_discussion'}`} style={{ marginRight: 6 }} title={r.evidence}>{r.id}: {r.satisfied ? 'ok' : r.blocking ? 'BLOCKING' : 'advisory missing'}</span>)}</div> : null}
      {p.status === 'pending' ? <>
        <h3>Deliberate</h3>
        <div className="row"><button disabled={act.busy} onClick={() => act.run(() => call('proposals.jury', { id }), d.reload)}>⚖ Run jury{p.jury ? ' again' : ''}</button><span className="muted small">parallel specialist agents vote with structured output</span></div>
        <div className="row" style={{ marginTop: 8 }}><select style={{ width: 170 }} value={to} onChange={e => setTo(e.target.value)}>{['management', 'scientific', 'engineering', 'business', 'budget'].map(r => <option key={r}>{r}</option>)}</select><input placeholder="One-point question to a specialist (short answer)" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && q) void ask() }} /><button disabled={!q || asking} onClick={() => void ask()}>Ask</button><button disabled={!q || asking} title="also spawn a deep-think worker that compiles a memo artefact" onClick={() => void ask('deep_think')}>Ask + deep-think</button></div>
        {answers.map((a, i) => <div key={i} className="item small" style={{ cursor: 'default', marginTop: 6 }}><div className="muted">you → {a.to}: {a.q}</div><div>{a.a}</div>{a.job ? <div className="muted">worker job {a.job} started — result appears as an artefact</div> : null}</div>)}
        <h3>Decide</h3>
        <div className="row"><select style={{ width: 170 }} value={by} onChange={e => setBy(e.target.value)}>{['chairman', 'management', 'budget', 'scientific', 'engineering', 'business', 'human:you'].map(r => <option key={r}>{r}</option>)}</select><input placeholder="Reason (required, goes to the audit chain)" value={reason} onChange={e => setReason(e.target.value)} /></div>
        <div className="row" style={{ marginTop: 8 }}>
          <button className="primary" disabled={decideDisabled || !reason} onClick={() => act.run(() => call('proposals.decide', { id, outcome: 'approved', decided_by: by, reason }), () => { d.reload(); navigate('runs', p.run_id) })}>✓ Approve</button>
          <button className="danger" disabled={decideDisabled || !reason} onClick={() => act.run(() => call('proposals.decide', { id, outcome: 'rejected', decided_by: by, reason }), d.reload)}>✗ Reject</button>
          <button disabled={decideDisabled} onClick={() => act.run(() => call('proposals.withdraw', { id, reason: reason || 'withdrawn' }), d.reload)}>Withdraw</button>
          <button onClick={() => navigate('meetings', `new:${p.run_id}:${p.id}`)}>☎ Meeting on this gate</button>
        </div>
        {act.error ? <div className="error" style={{ marginTop: 8 }}>{act.error}</div> : null}
      </> : null}
    </div>
    <div className="panel">
      <div className="tabs">{(['card', 'pack', 'jury', 'steps'] as const).map(t => <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>{t === 'card' ? 'management card' : t === 'pack' ? `artefact pack (${(p.payload.artefact_ids as string[]).length})` : t === 'jury' ? `jury${p.jury ? ` · ${p.jury.synthesis.recommendation}` : ''}` : 'step summaries'}</button>)}</div>
      {tab === 'card' ? <Markdown text={p.payload.management_card} /> : null}
      {tab === 'pack' ? <Markdown text={p.payload.artefact_pack} /> : null}
      {tab === 'jury' ? (p.jury ? <div><div className="item" style={{ cursor: 'default', marginBottom: 8 }}><Badge v={p.jury.synthesis.recommendation} /> {p.jury.synthesis.rationale}</div>{p.jury.votes.map((v: Any, i: number) => <div key={i} className="item" style={{ cursor: 'default', marginBottom: 6 }}><div className="row"><b>{v.instance_id ?? v.role}</b><Badge v={v.vote} />{v.confidence !== undefined ? <span className="muted small">conf {v.confidence}</span> : null}<span className="muted small">{fmtUsd(v.cost_usd)}</span>{v.agent_session_id ? <a className="small" href={`/?session=${v.agent_session_id}`} target="_blank" rel="noreferrer">session</a> : null}</div><div className="small" style={{ marginTop: 4 }}>{v.rationale}</div>{v.missing?.length ? <div className="small muted">missing: {v.missing.join('; ')}</div> : null}</div>)}</div> : <div className="muted">Jury not run yet.</div>) : null}
      {tab === 'steps' ? <table className="small" style={{ width: '100%' }}><tbody>{(p.payload.step_summaries as Any[]).map((s, i) => <tr key={i}><td style={{ width: 120 }}><b>{s.step_id}</b><br /><Badge v={s.state} /></td><td style={{ width: 180 }} className="muted">{s.actor}<br />{fmtUsd(s.cost_usd)}</td><td className="wrap">{s.summary}</td></tr>)}</tbody></table> : null}
    </div>
  </div>

  async function ask(spawn?: 'deep_think' | 'visual') {
    setAsking(true)
    try { const r = await call<Any>('proposals.ask', { id, question: q, to, ...(spawn ? { spawn_worker: spawn } : {}) }); setAnswers(a => [{ q, to, a: r.answer, job: r.job_id }, ...a]); setQ('') } catch (e) { setAnswers(a => [{ q, to, a: `error: ${e instanceof Error ? e.message : String(e)}` }, ...a]) } finally { setAsking(false) }
  }
}
