import { useState } from 'react'
import { call, fmtDate, fmtUsd, short } from './api.ts'
import { State, useAction, useAsync } from './App.tsx'
import { Markdown } from './Markdown.tsx'
import { Clip } from './ui.tsx'
import { ArtefactVersions, CrashLog, ReworkHistory, StageTimeline, VoteDetail } from './GateInspect.tsx'

type Any = Record<string, any>

/**
 * Gate decision, progressive: the headline (verdict first, reason second), one line per juror, the deliverables, the buttons.
 * "Inspect" opens the work behind the judgement: timeline of the stage (click a dot → outcome → the actual turn), artefact
 * versions with what changed, the rework history, the management card, the full pack, asking a persona, bookkeeping.
 */
export function GateDetail({ proposal: p, reload, onDecided }: { proposal: Any; reload: () => void; onDecided?: (runId: string) => void }) {
  const act = useAction()
  const [reason, setReason] = useState('')
  // You are the human, not one of the company's roles. Deciding as `chairman` was the default and it collides with
  // the company itself: when the chairman persona proposed the gate, author≠reviewer refuses your own click.
  const [by, setBy] = useState('human:you')
  const [q, setQ] = useState('')
  const [to, setTo] = useState('management')
  const [answers, setAnswers] = useState<{ q: string; to: string; a: string; job?: string }[]>([])
  const [asking, setAsking] = useState(false)
  const [openVote, setOpenVote] = useState<number | null>(null)
  const [inspect, setInspect] = useState<'' | 'timeline' | 'artefacts' | 'rework' | 'card' | 'pack' | 'ask' | 'facts'>('')
  const gate = p.payload.gate as Any
  const pending = p.status === 'pending'
  const reqs = (p.payload.requirements as Any[]) ?? []
  // Which version of a deliverable is current comes with the proposal (`gate_artefacts`), decided in the runtime.
  const rawArtefacts: Any[] = (p.payload.artefacts as Any[]) ?? []
  const current: string[] = p.gate_artefacts?.current ?? rawArtefacts.map(a => a.id)
  const artefacts: Any[] = current.map(id => rawArtefacts.find(a => a.id === id)).filter(Boolean) as Any[]
  const superseded: string[] = p.gate_artefacts?.superseded ?? []
  const votes: Any[] = p.jury?.votes ?? []
  const unmet = reqs.filter(r => !r.satisfied)
  const fixes = votes.filter(v => !v.crashed && v.fix).map(v => `${v.role}: ${v.fix}`)
  async function ask(spawn?: 'deep_think') {
    setAsking(true)
    try { const r = await call<Any>('proposals.ask', { id: p.id, question: q, to, ...(spawn ? { spawn_worker: spawn } : {}) }); setAnswers(a => [{ q, to, a: r.answer, job: r.job_id }, ...a]); setQ('') } catch (e) { setAnswers(a => [{ q, to, a: `Failed: ${e instanceof Error ? e.message : String(e)}` }, ...a]) } finally { setAsking(false) }
  }
  const prefill = () => setReason(fixes.length ? fixes.join(' ') : votes.filter(v => !v.crashed && v.vote !== 'approve').map(v => `${v.role}: ${v.finding_text}`).join(' '))
  const tab = (id: typeof inspect, label: string) => <button key={id} className={inspect === id ? 'active' : ''} onClick={() => setInspect(inspect === id ? '' : id)}>{label}</button>
  return (
    <div className="gate-brief">
      {p.sequence ? <div className="small muted" style={{ marginBottom: 4 }}>Proposal {p.sequence.index} of {p.sequence.total} for this stage{p.sequence.is_latest ? (p.sequence.total > 1 ? ' · the latest' : '') : <> · <a href={`#/run/${p.run_id}/gate/${p.stage_id}?proposal=${p.sequence.latest_id}`}>open the latest</a></>}</div> : null}
      <p className="lead">{p.headline}</p>
      <div className="brief-grid">
        <div>
          <h4>Jury</h4>
          {votes.length ? <ul className="brief-list votes">{votes.map((v, i) => <li key={i}>
            <div onClick={() => setOpenVote(openVote === i ? null : i)} style={{ cursor: 'pointer' }}><State v={v.crashed ? 'failed' : v.vote} /> <b>{v.role}</b>: {v.finding_text}</div>
            {openVote === i ? <div className="vote-detail small">
              {v.crashed ? <CrashLog proposalId={p.id} sessionId={v.agent_session_id} /> : <VoteDetail v={v} />}
            </div> : null}
          </li>)}</ul> : <div className="muted small">No votes yet.</div>}
          {pending ? <div className="row" style={{ marginTop: 6 }}><button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('proposals.jury', { id: p.id }), reload)}>{p.jury ? 'Run the jury again' : 'Run the jury'}</button><a className="small" href={`#/meetings/new:${p.run_id}:${p.id}`}>Discuss in a meeting</a></div> : null}
        </div>
        <div>
          <h4>Deliverables</h4>
          <div className="small muted">{p.payload.stage_display} · {p.process_id}{p.payload.project_id ? <> · <a href={`#/project/${p.payload.project_id}`}>{p.payload.project_id}</a></> : null}</div>
          {artefacts.length ? <ul className="brief-list">{artefacts.map(a => <li key={a.id} style={{ display: 'flex', gap: 8, minWidth: 0 }}><Clip className="block" text={a.title} href={`#/artefact/${a.id}`} /> <span className="faint" style={{ whiteSpace: 'nowrap' }}>{a.kind} · {a.created_by?.split(':')[0]}</span></li>)}</ul> : <div className="muted small">No artefact in this stage.</div>}
          {superseded.length ? <div className="faint small">{superseded.length} earlier version{superseded.length === 1 ? '' : 's'} superseded by rework · <a onClick={() => setInspect('artefacts')}>what changed</a> · <a onClick={() => setInspect('artefacts')} title="A gate says whether the work may go on; this says which version was better, which is the only thing a preference dataset can learn from">which version was better</a></div> : null}
          {unmet.length ? <div className="small" style={{ marginTop: 4 }}>{unmet.map(r => <div key={r.id}><State v={r.blocking ? 'blocked' : 'pending'} /> {r.description}</div>)}</div> : null}
        </div>
      </div>
      {pending ? <div className="decide">
        <div className="row"><input style={{ flex: 1 }} placeholder="Your reason, one line (recorded in the audit chain)" value={reason} onChange={e => setReason(e.target.value)} />{votes.some(v => !v.crashed && v.vote !== 'approve') ? <a className="small" onClick={prefill} title="Use what the jury asked for">use the jury's fix</a> : null}<select style={{ width: 120 }} value={by} onChange={e => setBy(e.target.value)} title="Decide as">{['human:you', 'chairman', 'management', 'budget', 'scientific', 'engineering', 'business'].map(r => <option key={r}>{r}</option>)}</select></div>
        <div className="row" style={{ marginTop: 8 }}>
          <button className="primary" disabled={act.busy || !reason} onClick={() => act.run(() => call('proposals.decide', { id: p.id, outcome: 'approved', decided_by: by, reason }), () => { reload(); onDecided?.(p.run_id) })}>Approve</button>
          <button disabled={act.busy} title="Not yet: the stage is reworked with your feedback and proposed again. With an empty reason the jury's fix is used." onClick={() => { const r = reason || (fixes.length ? fixes.join(' ') : ''); if (!r) { prefill(); return } act.run(() => call('proposals.decide', { id: p.id, outcome: 'blocked', decided_by: by, reason: r }), reload) }}>Block — rework with feedback</button>
          <button className="danger" disabled={act.busy || !reason} title="Fundamental flaw: the whole process is aborted" onClick={() => { if (confirm('Reject aborts the whole process run. Block instead if the stage can be fixed. Continue?')) act.run(() => call('proposals.decide', { id: p.id, outcome: 'rejected', decided_by: by, reason }), reload) }}>Reject — abort the process</button>
          <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('proposals.withdraw', { id: p.id, reason: reason || 'withdrawn' }), reload)}>Withdraw</button>
        </div>
        {act.error ? <div className="error" style={{ marginTop: 8 }}>{act.error}</div> : null}
      </div> : null}

      <div className="inspect">
        <div className="menu inspect-menu">
          <span className="inspect-label">Inspect</span>
          {tab('timeline', 'What was done')}
          {tab('artefacts', 'Artefact versions')}
          {tab('rework', 'Rework history')}
          {tab('card', 'Stage card')}
          {tab('pack', `Full pack (${rawArtefacts.length})`)}
          {tab('ask', 'Ask a persona')}
          {tab('facts', 'Bookkeeping')}
        </div>
        {inspect === 'timeline' ? <StageTimeline runId={p.run_id} stageId={p.stage_id} /> : null}
        {inspect === 'artefacts' ? <ArtefactVersions runId={p.run_id} stageId={p.stage_id} /> : null}
        {inspect === 'rework' ? <ReworkHistory runId={p.run_id} stageId={p.stage_id} /> : null}
        {inspect === 'card' ? <Markdown text={p.payload.management_card} /> : null}
        {inspect === 'pack' ? <FullPack id={p.id} /> : null}
        {inspect === 'ask' ? <div>
          <div className="row"><select style={{ width: 130 }} value={to} onChange={e => setTo(e.target.value)}>{['management', 'scientific', 'engineering', 'software_engineer', 'business', 'budget', 'librarian'].map(r => <option key={r}>{r}</option>)}</select><input placeholder="One question, short answer" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && q) void ask() }} /></div>
          <div className="row" style={{ marginTop: 6 }}><button disabled={!q || asking} onClick={() => void ask()}>Ask</button><button disabled={!q || asking} onClick={() => void ask('deep_think')} title="Also start a background worker that compiles a memo artefact">Ask and compile memo</button></div>
          {answers.map((a, i) => <div key={i} className="small" style={{ marginTop: 8 }}><div className="muted">To {a.to}: {a.q}</div><div>{a.a}</div>{a.job ? <div className="faint">Memo worker {a.job} started; the artefact appears on the run.</div> : null}</div>)}
        </div> : null}
        {inspect === 'facts' ? <div className="facts"><dl>
          <dt>Proposal</dt><dd className="mono">{p.id}</dd>
          <dt>Status</dt><dd><State v={p.status} /> · risk {p.risk} · confidence {p.confidence}</dd>
          <dt>Proposer</dt><dd>{p.proposer}</dd>
          <dt>Settled by</dt><dd>{gate.decided_by === 'jury' ? 'the jury' : 'the escalation ladder'}{gate.reviewers?.length ? ` · reviewers ${gate.reviewers.join(', ')}` : ''}{gate.jury?.length ? ` · jury ${gate.jury.join(', ')}` : ''}</dd>
          <dt>Deadline</dt><dd>{fmtDate(p.deadline_at)} → {p.escalation}{p.escalated_level ? `, escalated ${p.escalated_level}×` : ''}</dd>
          <dt>Jury retries</dt><dd>{p.payload.jury_failures ?? 0}</dd>
          <dt>Cost</dt><dd>stage {fmtUsd(p.payload.stage_cost_usd)}, run {fmtUsd(p.payload.run_cost_usd)} of {fmtUsd(p.payload.budget_cap_usd)}</dd>
          <dt>Prompt hash</dt><dd className="mono">{p.prompt_hash}</dd>
          {reqs.length ? <><dt>Requirements</dt><dd>{reqs.map(r => <div key={r.id}><State v={r.satisfied ? 'approved' : r.blocking ? 'failed' : 'pending'} /> {r.id}: {r.description}</div>)}</dd></> : null}
        </dl></div> : null}
      </div>
    </div>
  )
}

export function proposalLabel(p: Any): string { return `${p.process_id} / ${p.stage_id} — ${p.gate_type.replace('_', ' ')} (${short(p.id, 14)})` }

/** The pack as the personas received it — fetched when its tab is opened. On the box it was 80 KB of a proposal nothing else on this page reads. */
function FullPack({ id }: { id: string }) {
  const q = useAsync(() => call<Any>('proposals.get', { id, full: true }), [id])
  if (q.error) return <div className="error">{q.error}</div>
  if (!q.data) return <div className="muted small">Loading…</div>
  return <Markdown text={q.data.payload.artefact_pack} />
}
