import { useState } from 'react'
import { call, fmtDate, fmtUsd, short } from './api.ts'
import { State, useAction } from './App.tsx'
import { Markdown } from './Markdown.tsx'

type Any = Record<string, any>

/** Gate deliberation + decision for one proposal. Used on the process graph and in the gate queue. */
export function GateDetail({ proposal: p, reload, onDecided }: { proposal: Any; reload: () => void; onDecided?: (runId: string) => void }) {
  const act = useAction()
  const [view, setView] = useState<'card' | 'pack' | 'jury' | 'steps'>('card')
  const [reason, setReason] = useState('')
  const [by, setBy] = useState('chairman')
  const [q, setQ] = useState('')
  const [to, setTo] = useState('management')
  const [answers, setAnswers] = useState<{ q: string; to: string; a: string; job?: string }[]>([])
  const [asking, setAsking] = useState(false)
  const gate = p.payload.gate as Any
  const pending = p.status === 'pending'
  const reqs = (p.payload.requirements as Any[]) ?? []
  async function ask(spawn?: 'deep_think') {
    setAsking(true)
    try { const r = await call<Any>('proposals.ask', { id: p.id, question: q, to, ...(spawn ? { spawn_worker: spawn } : {}) }); setAnswers(a => [{ q, to, a: r.answer, job: r.job_id }, ...a]); setQ('') } catch (e) { setAnswers(a => [{ q, to, a: `Failed: ${e instanceof Error ? e.message : String(e)}` }, ...a]) } finally { setAsking(false) }
  }
  return (
    <div className="detail">
      <div>
        <div className="menu">{(['card', 'pack', 'jury', 'steps'] as const).map(t => <button key={t} className={view === t ? 'active' : ''} onClick={() => setView(t)}>{t === 'card' ? 'Management card' : t === 'pack' ? `Artefact pack (${(p.payload.artefact_ids as string[]).length})` : t === 'jury' ? `Jury${p.jury ? `: ${p.jury.synthesis.recommendation.replace('_', ' ')}` : ''}` : 'Step summaries'}</button>)}</div>
        {view === 'card' ? <Markdown text={p.payload.management_card} /> : null}
        {view === 'pack' ? <Markdown text={p.payload.artefact_pack} /> : null}
        {view === 'jury' ? (p.jury ? <div><p><State v={p.jury.synthesis.recommendation} /> {p.jury.synthesis.rationale}</p><table><tbody>{p.jury.votes.map((v: Any, i: number) => <tr key={i}><td style={{ width: 200 }}><div>{v.instance_id ?? v.role}</div><State v={v.vote} /></td><td>{v.rationale}{v.missing?.length ? <div className="muted small">Missing: {v.missing.join('; ')}</div> : null}<div className="faint small">{v.confidence !== undefined ? `confidence ${v.confidence} · ` : ''}{fmtUsd(v.cost_usd)}{v.agent_session_id ? <> · <a href={`/?session=${v.agent_session_id}`} target="_blank" rel="noreferrer">session</a></> : null}</div></td></tr>)}</tbody></table></div> : <div className="empty">The jury has not voted yet. Run it from the right.</div>) : null}
        {view === 'steps' ? <table><tbody>{(p.payload.step_summaries as Any[]).map((s, i) => <tr key={i}><td style={{ width: 140 }}>{s.step_id}<br /><State v={s.state} /></td><td className="muted" style={{ width: 200 }}>{s.actor}<br />{fmtUsd(s.cost_usd)}</td><td className="wrap">{s.summary}</td></tr>)}</tbody></table> : null}
      </div>
      <div className="facts">
        <dl>
          <dt>Proposal</dt><dd className="mono">{p.id}</dd>
          <dt>Status</dt><dd><State v={p.status} /> · risk {p.risk} · confidence {p.confidence}</dd>
          <dt>Proposer</dt><dd>{p.proposer}</dd>
          <dt>Reviewers</dt><dd>{gate.reviewers?.join(', ') || 'escalation ladder'}</dd>
          <dt>Jury</dt><dd>{gate.jury?.join(', ') || 'budget, scientific, engineering, business'}</dd>
          <dt>Deadline</dt><dd>{fmtDate(p.deadline_at)} → {p.escalation}{p.escalated_level ? `, escalated ${p.escalated_level}×` : ''}</dd>
          <dt>Cost</dt><dd>stage {fmtUsd(p.payload.stage_cost_usd)}, run {fmtUsd(p.payload.run_cost_usd)} of {fmtUsd(p.payload.budget_cap_usd)}</dd>
          <dt>Prompt hash</dt><dd className="mono">{p.prompt_hash}</dd>
        </dl>
        {reqs.length ? <div className="section"><h3>Requirements</h3>{reqs.map(r => <div key={r.id} className="small" style={{ marginBottom: 4 }}><State v={r.satisfied ? 'approved' : r.blocking ? 'failed' : 'pending'} /> {r.id}: {r.description}<div className="faint">{r.evidence}</div></div>)}</div> : null}
        {pending ? <>
          <div className="section">
            <h3>Deliberate</h3>
            <div className="row"><button disabled={act.busy} onClick={() => act.run(() => call('proposals.jury', { id: p.id }), reload)}>{p.jury ? 'Run jury again' : 'Run jury'}</button><span className="faint small">parallel specialist votes</span></div>
            <div className="row" style={{ marginTop: 8 }}><select style={{ width: 130 }} value={to} onChange={e => setTo(e.target.value)}>{['management', 'scientific', 'engineering', 'business', 'budget'].map(r => <option key={r}>{r}</option>)}</select><input placeholder="One question, short answer" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && q) void ask() }} /></div>
            <div className="row" style={{ marginTop: 6 }}><button disabled={!q || asking} onClick={() => void ask()}>Ask</button><button disabled={!q || asking} onClick={() => void ask('deep_think')} title="Also start a background worker that compiles a memo artefact">Ask and compile memo</button></div>
            {answers.map((a, i) => <div key={i} className="small" style={{ marginTop: 8 }}><div className="muted">To {a.to}: {a.q}</div><div>{a.a}</div>{a.job ? <div className="faint">Memo worker {a.job} started; the artefact appears on the run.</div> : null}</div>)}
          </div>
          <div className="section">
            <h3>Decide</h3>
            <div className="row"><select style={{ width: 130 }} value={by} onChange={e => setBy(e.target.value)}>{['chairman', 'management', 'budget', 'scientific', 'engineering', 'business', 'human:you'].map(r => <option key={r}>{r}</option>)}</select><input placeholder="Reason (recorded in the audit chain)" value={reason} onChange={e => setReason(e.target.value)} /></div>
            <div className="row" style={{ marginTop: 8 }}>
              <button className="primary" disabled={act.busy || !reason} onClick={() => act.run(() => call('proposals.decide', { id: p.id, outcome: 'approved', decided_by: by, reason }), () => { reload(); onDecided?.(p.run_id) })}>Approve</button>
              <button disabled={act.busy || !reason} title="Not yet: the stage is reworked with your feedback and proposed again" onClick={() => act.run(() => call('proposals.decide', { id: p.id, outcome: 'blocked', decided_by: by, reason }), reload)}>Block — rework with feedback</button>
              <button className="danger" disabled={act.busy || !reason} title="Fundamental flaw: the whole process is aborted" onClick={() => { if (confirm('Reject aborts the whole process run. Block instead if the stage can be fixed. Continue?')) act.run(() => call('proposals.decide', { id: p.id, outcome: 'rejected', decided_by: by, reason }), reload) }}>Reject — abort the process</button>
              <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('proposals.withdraw', { id: p.id, reason: reason || 'withdrawn' }), reload)}>Withdraw</button>
              <a href={`#/meetings/new:${p.run_id}:${p.id}`}>Discuss in a meeting</a>
            </div>
            {act.error ? <div className="error" style={{ marginTop: 8 }}>{act.error}</div> : null}
          </div>
        </> : null}
      </div>
    </div>
  )
}

export function proposalLabel(p: Any): string { return `${p.process_id} / ${p.stage_id} — ${p.gate_type.replace('_', ' ')} (${short(p.id, 14)})` }
