import { useState } from 'react'
import { call, fmtDate, fmtUsd, short } from './api.ts'
import { State, useAction } from './App.tsx'
import { Markdown } from './Markdown.tsx'

type Any = Record<string, any>

/**
 * Gate decision for one proposal, decision first: why the human is needed, what is being decided, what the jury said in a
 * line each, the key questions, the buttons. The dossier (management card, artefact pack, full votes, step summaries,
 * bookkeeping, asking a persona) is folded below and opened on demand.
 */
export function GateDetail({ proposal: p, reload, onDecided }: { proposal: Any; reload: () => void; onDecided?: (runId: string) => void }) {
  const act = useAction()
  const [reason, setReason] = useState('')
  const [by, setBy] = useState('chairman')
  const [q, setQ] = useState('')
  const [to, setTo] = useState('management')
  const [answers, setAnswers] = useState<{ q: string; to: string; a: string; job?: string }[]>([])
  const [asking, setAsking] = useState(false)
  const [openVote, setOpenVote] = useState<number | null>(null)
  const gate = p.payload.gate as Any
  const pending = p.status === 'pending'
  const reqs = (p.payload.requirements as Any[]) ?? []
  // Reworked stages republish; the brief shows the latest of each title with a version count, the pack below has them all.
  const allArtefacts = (p.payload.artefacts as Any[]) ?? []
  const artefacts: Any[] = [...new Map<string, Any>(allArtefacts.map(a => [String(a.title).toLowerCase(), a])).values()].map(a => ({ ...a, versions: allArtefacts.filter(x => String(x.title).toLowerCase() === String(a.title).toLowerCase()).length }))
  const votes: Any[] = p.jury?.votes ?? []
  const crashed = (v: Any) => v.vote === 'abstain' && String(v.rationale).startsWith('agent failed:')
  const unmet = reqs.filter(r => !r.satisfied)
  const keyQuestions = [...String(p.payload.management_card ?? '').matchAll(/^\d+\.\s+(.+)$/gm)].map(m => m[1]!).slice(0, 6)
  const decidedBy = gate.decided_by === 'jury' ? 'the jury' : 'the escalation ladder'
  async function ask(spawn?: 'deep_think') {
    setAsking(true)
    try { const r = await call<Any>('proposals.ask', { id: p.id, question: q, to, ...(spawn ? { spawn_worker: spawn } : {}) }); setAnswers(a => [{ q, to, a: r.answer, job: r.job_id }, ...a]); setQ('') } catch (e) { setAnswers(a => [{ q, to, a: `Failed: ${e instanceof Error ? e.message : String(e)}` }, ...a]) } finally { setAsking(false) }
  }
  const whyYou = (): string => {
    if (!pending) return `Decided: ${p.status.replace(/_/g, ' ')}.`
    if (!p.jury) return `This ${p.gate_type.replace('_', ' ')} gate is normally settled by ${decidedBy}; the jury has not voted yet.`
    const crashedVotes = votes.filter(crashed)
    const real = votes.filter(v => !crashed(v))
    if (crashedVotes.length && !real.length) return `The jury could not vote: ${crashedVotes.map(v => `${v.role} crashed`).join(', ')}. It is re-run automatically${p.payload.jury_failures ? ` (attempt ${p.payload.jury_failures} so far)` : ''}; you can decide now or wait.`
    if (real.every(v => v.vote === 'approve')) return 'The jury approved but nobody on it may decide (author is reviewer); your call.'
    const parts = real.map(v => `${v.role} says ${v.vote.replace('_', ' ')}`)
    return `The jury did not settle it: ${parts.join(', ')}${crashedVotes.length ? `; ${crashedVotes.map(v => v.role).join(', ')} crashed` : ''}. You decide, or send it back with feedback.`
  }
  const firstSentence = (s: string, n = 180) => { const t = String(s).replace(/\s+/g, ' ').trim(); const m = /^(.{20,}?[.!?])\s/.exec(t); const out = m ? m[1]! : t; return out.length > n ? out.slice(0, n - 1) + '…' : out }
  return (
    <div className="gate-brief">
      <p className="lead">{whyYou()}</p>
      <div className="brief-grid">
        <div>
          <h4>Being decided</h4>
          <div>{p.payload.stage_display} <span className="muted">· stage <code>{p.stage_id}</code> of {p.process_id}{p.payload.project_id ? <> in <a href={`#/project/${p.payload.project_id}`}>{p.payload.project_id}</a></> : null}</span></div>
          {artefacts.length ? <ul className="brief-list">{artefacts.map(a => <li key={a.id}><a href={`#/artefact/${a.id}`} target="_blank" rel="noreferrer" title="Opens in a new tab">{a.title}</a> <span className="faint">{a.kind} · {a.created_by?.split(':')[0]}{a.versions > 1 ? ` · ${a.versions} versions, latest shown` : ''}</span></li>)}</ul> : <div className="muted small">No artefact in this stage.</div>}
          {unmet.length ? <div className="small" style={{ marginTop: 4 }}>{unmet.map(r => <div key={r.id}><State v={r.blocking ? 'failed' : 'pending'} /> {r.description}</div>)}</div> : null}
          {keyQuestions.length ? <><h4 style={{ marginTop: 10 }}>Questions this gate answers</h4><ol className="brief-list">{keyQuestions.map((k, i) => <li key={i}>{k}</li>)}</ol></> : null}
        </div>
        <div>
          <h4>Jury{p.jury ? <span className="faint"> · {p.jury.synthesis.recommendation.replace('_', ' ')}</span> : null}</h4>
          {votes.length ? <ul className="brief-list votes">{votes.map((v, i) => <li key={i} onClick={() => setOpenVote(openVote === i ? null : i)} style={{ cursor: 'pointer' }}>
            <State v={crashed(v) ? 'failed' : v.vote} /> <b>{v.role}</b>: {crashed(v) ? <span className="muted">{firstSentence(String(v.rationale).replace(/^agent failed:\s*/, 'crashed: '), 120)}</span> : openVote === i ? v.rationale : firstSentence(v.rationale)}
            {openVote === i && v.missing?.length ? <div className="muted small">Missing: {v.missing.join('; ')}</div> : null}
            {openVote === i ? <div className="faint small">{fmtUsd(v.cost_usd)}{v.agent_session_id ? <> · <a href={`/?session=${v.agent_session_id}`} target="_blank" rel="noreferrer">session</a></> : null}</div> : null}
          </li>)}</ul> : <div className="muted small">No votes yet.</div>}
          {pending ? <div className="row" style={{ marginTop: 6 }}><button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('proposals.jury', { id: p.id }), reload)}>{p.jury ? 'Run the jury again' : 'Run the jury'}</button><a className="small" href={`#/meetings/new:${p.run_id}:${p.id}`}>Discuss in a meeting</a></div> : null}
        </div>
      </div>
      {pending ? <div className="decide">
        <div className="row"><input style={{ flex: 1 }} placeholder="Your reason, one line (recorded in the audit chain)" value={reason} onChange={e => setReason(e.target.value)} /><select style={{ width: 120 }} value={by} onChange={e => setBy(e.target.value)} title="Decide as">{['chairman', 'management', 'budget', 'scientific', 'engineering', 'business', 'human:you'].map(r => <option key={r}>{r}</option>)}</select></div>
        <div className="row" style={{ marginTop: 8 }}>
          <button className="primary" disabled={act.busy || !reason} onClick={() => act.run(() => call('proposals.decide', { id: p.id, outcome: 'approved', decided_by: by, reason }), () => { reload(); onDecided?.(p.run_id) })}>Approve</button>
          <button disabled={act.busy || !reason} title="Not yet: the stage is reworked with your feedback and proposed again" onClick={() => act.run(() => call('proposals.decide', { id: p.id, outcome: 'blocked', decided_by: by, reason }), reload)}>Block — rework with feedback</button>
          <button className="danger" disabled={act.busy || !reason} title="Fundamental flaw: the whole process is aborted" onClick={() => { if (confirm('Reject aborts the whole process run. Block instead if the stage can be fixed. Continue?')) act.run(() => call('proposals.decide', { id: p.id, outcome: 'rejected', decided_by: by, reason }), reload) }}>Reject — abort the process</button>
          <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('proposals.withdraw', { id: p.id, reason: reason || 'withdrawn' }), reload)}>Withdraw</button>
        </div>
        {act.error ? <div className="error" style={{ marginTop: 8 }}>{act.error}</div> : null}
      </div> : null}

      <details className="disclosure"><summary>Ask a persona before deciding</summary><div>
        <div className="row"><select style={{ width: 130 }} value={to} onChange={e => setTo(e.target.value)}>{['management', 'scientific', 'engineering', 'business', 'budget', 'librarian'].map(r => <option key={r}>{r}</option>)}</select><input placeholder="One question, short answer" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && q) void ask() }} /></div>
        <div className="row" style={{ marginTop: 6 }}><button disabled={!q || asking} onClick={() => void ask()}>Ask</button><button disabled={!q || asking} onClick={() => void ask('deep_think')} title="Also start a background worker that compiles a memo artefact">Ask and compile memo</button></div>
        {answers.map((a, i) => <div key={i} className="small" style={{ marginTop: 8 }}><div className="muted">To {a.to}: {a.q}</div><div>{a.a}</div>{a.job ? <div className="faint">Memo worker {a.job} started; the artefact appears on the run.</div> : null}</div>)}
      </div></details>
      <details className="disclosure"><summary>Artefact pack ({allArtefacts.length})</summary><div><Markdown text={p.payload.artefact_pack} /></div></details>
      <details className="disclosure"><summary>Management card (what this stage is for, checklist)</summary><div><Markdown text={p.payload.management_card} /></div></details>
      <details className="disclosure"><summary>Step summaries and the tools each step called</summary><div><table><tbody>{(p.payload.step_summaries as Any[]).map((s, i) => <tr key={i}><td style={{ width: 140 }}>{s.step_id}<br /><State v={s.state} /></td><td className="muted" style={{ width: 200 }}>{s.actor}<br />{fmtUsd(s.cost_usd)}</td><td className="wrap">{s.summary}{s.tools_used && Object.keys(s.tools_used).length ? <div className="faint small">tools: {Object.entries(s.tools_used as Record<string, number>).map(([k, n]) => `${k}×${n}`).join(', ')}</div> : null}</td></tr>)}</tbody></table></div></details>
      {reqs.length ? <details className="disclosure"><summary>Requirements ({reqs.filter(r => r.satisfied).length}/{reqs.length} met)</summary><div>{reqs.map(r => <div key={r.id} className="small" style={{ marginBottom: 4 }}><State v={r.satisfied ? 'approved' : r.blocking ? 'failed' : 'pending'} /> {r.id}: {r.description}<div className="faint">{r.evidence}</div></div>)}</div></details> : null}
      <details className="disclosure"><summary>Bookkeeping</summary><div className="facts"><dl>
        <dt>Proposal</dt><dd className="mono">{p.id}</dd>
        <dt>Status</dt><dd><State v={p.status} /> · risk {p.risk} · confidence {p.confidence}</dd>
        <dt>Proposer</dt><dd>{p.proposer}</dd>
        <dt>Settled by</dt><dd>{decidedBy}{gate.reviewers?.length ? ` · reviewers ${gate.reviewers.join(', ')}` : ''}{gate.jury?.length ? ` · jury ${gate.jury.join(', ')}` : ''}</dd>
        <dt>Deadline</dt><dd>{fmtDate(p.deadline_at)} → {p.escalation}{p.escalated_level ? `, escalated ${p.escalated_level}×` : ''}</dd>
        <dt>Jury retries</dt><dd>{p.payload.jury_failures ?? 0}</dd>
        <dt>Cost</dt><dd>stage {fmtUsd(p.payload.stage_cost_usd)}, run {fmtUsd(p.payload.run_cost_usd)} of {fmtUsd(p.payload.budget_cap_usd)}</dd>
        <dt>Prompt hash</dt><dd className="mono">{p.prompt_hash}</dd>
      </dl></div></details>
    </div>
  )
}

export function proposalLabel(p: Any): string { return `${p.process_id} / ${p.stage_id} — ${p.gate_type.replace('_', ' ')} (${short(p.id, 14)})` }
