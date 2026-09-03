import { useEffect, useRef, useState } from 'react'
import { call, fmtTime, fmtUsd, short } from './api.ts'
import { Badge, useAction, useAsync, type EventSink, type Tab } from './App.tsx'
import { ArtefactBody, Markdown } from './Markdown.tsx'

type Any = Record<string, any>
interface Props { selectedId?: string; navigate: (tab: Tab, id?: string) => void; tick: number; onEvent: EventSink }

export function MeetingsView({ selectedId, navigate, tick, onEvent }: Props) {
  const meetings = useAsync(() => call<Any[]>('meetings.list'), [tick])
  const creating = selectedId?.startsWith('new')
  return (
    <div className="grid3">
      <div className="panel">
        <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>Meetings</h2><button className="primary" onClick={() => navigate('meetings', 'new')}>+ Schedule</button></div>
        <div className="list" style={{ marginTop: 10 }}>
          {(meetings.data ?? []).map(m => <div key={m.id} className={`item ${m.id === selectedId ? 'active' : ''}`} onClick={() => navigate('meetings', m.id)}><div className="row" style={{ justifyContent: 'space-between' }}><b>{m.title}</b><Badge v={m.status} /></div><div className="small muted">{m.template} · {m.participants.map((p: Any) => p.display_name).join(', ')} · {fmtUsd(m.cost_usd)}</div></div>)}
          {meetings.data?.length === 0 ? <div className="muted small">No meetings yet.</div> : null}
        </div>
      </div>
      <div>{creating ? <Schedule preset={selectedId!} onDone={id => navigate('meetings', id)} /> : selectedId ? <Room id={selectedId} tick={tick} onEvent={onEvent} /> : <div className="panel muted">Schedule a meeting with specialists. They prepare briefs and a deck, then you talk: short replies, one point each, the floor returns to you with one question. Long work is delegated to background workers that publish artefacts.</div>}</div>
    </div>
  )
}

function Schedule({ preset, onDone }: { preset: string; onDone: (id: string) => void }) {
  const [, runId, proposalId] = preset.split(':')
  const roles = useAsync(() => call<Any[]>('roles.list'), [])
  const personas = useAsync(() => call<Any[]>('personas.list'), [])
  const [agenda, setAgenda] = useState(proposalId ? 'Gate review: decide whether to approve, amend or reject the pending proposal. Focus on the key questions of the management card.' : runId ? 'Status review of the linked run: progress, blockers, next stage.' : '')
  const [parts, setParts] = useState<string[]>(['scientific', 'business'])
  const act = useAction()
  const toggle = (a: string) => setParts(p => p.includes(a) ? p.filter(x => x !== a) : [...p, a])
  return <div className="panel">
    <h2>Schedule a meeting</h2>
    {runId ? <div className="small muted">Linked run {runId}{proposalId ? ` · proposal ${proposalId}` : ''}</div> : null}
    <textarea placeholder="Agenda (markdown). Add `template: research|decision|market|…` to force a template." value={agenda} onChange={e => setAgenda(e.target.value)} style={{ minHeight: 110, marginTop: 8 }} />
    <h3>Participants</h3>
    <div className="row">{(roles.data ?? []).filter(r => !['chairman', 'general'].includes(r.role)).map(r => <button key={r.role} className={parts.includes(r.role) ? 'primary' : ''} onClick={() => toggle(r.role)}>{r.display_name}</button>)}</div>
    {personas.data?.length ? <><div className="small muted" style={{ marginTop: 8 }}>Or specific personas:</div><div className="row">{personas.data.map(p => <button key={p.id} className={parts.includes(p.id) ? 'primary' : ''} onClick={() => toggle(p.id)}>{p.display_name} <span className="muted small">{p.id}</span></button>)}</div></> : null}
    <div className="row" style={{ marginTop: 12 }}><button className="primary" disabled={act.busy || !agenda || !parts.length} onClick={() => act.run(async () => { const r = await call<Any>('meetings.schedule', { agenda_md: agenda, participants: parts, ...(runId ? { linked_run_id: runId } : {}), ...(proposalId ? { linked_proposal_id: proposalId } : {}) }); onDone(r.meeting.id) })}>Schedule & prepare briefs</button>{act.error ? <span className="error">{act.error}</span> : null}</div>
  </div>
}

interface LiveTurn { id: string; speaker: string; display_name?: string; text: string; kind: string; streaming: boolean; round: number }

function Room({ id, tick, onEvent }: { id: string; tick: number; onEvent: EventSink }) {
  const d = useAsync(() => call<Any>('meetings.get', { id }), [id, tick])
  const [live, setLive] = useState<Record<string, LiveTurn>>({})
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [thinking, setThinking] = useState<string[]>([])
  const act = useAction()
  const bottom = useRef<HTMLDivElement>(null)
  useEffect(() => { setLive({}); setThinking([]) }, [id])
  useEffect(() => onEvent(e => {
    if (e.ref_id !== id) return
    if (e.type === 'meeting/turn-start') setLive(l => ({ ...l, [String(e.payload.turn_id)]: { id: String(e.payload.turn_id), speaker: String(e.payload.speaker), display_name: String(e.payload.display_name), text: '', kind: 'agent', streaming: true, round: Number(e.payload.round) } }))
    else if (e.type === 'meeting/turn-delta') setLive(l => { const t = l[String(e.payload.turn_id)]; return t ? { ...l, [t.id]: { ...t, text: t.text + String(e.payload.delta) } } : l })
    else if (e.type === 'meeting/turn') setLive(l => { const { [String(e.payload.turn_id)]: _gone, ...rest } = l; return rest })
    else if (e.type === 'meeting/round') setThinking((e.payload.speakers as string[]) ?? [])
    else if (e.type === 'meeting/round-done') setThinking([])
  }), [id, onEvent])
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth' }) }, [d.data, live])
  if (d.error) return <div className="error">{d.error}</div>
  if (!d.data) return <div className="muted">loading…</div>
  const { meeting: m, turns, deltas, artefacts, jobs } = d.data as { meeting: Any; turns: Any[]; deltas: Any[]; artefacts: Any[]; jobs: Any[] }
  const name = (actor: string) => m.participants.find((p: Any) => p.actor === actor)?.display_name ?? actor
  const activeJobs = jobs.filter(j => j.status === 'running' || j.status === 'queued')
  const send = async () => {
    if (!text.trim()) return
    setBusy(true)
    try { await call('meetings.say', { id, text }); setText('') } catch (e) { act.run(() => Promise.reject(e)) } finally { setBusy(false) }
  }
  return <div>
    <div className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}><div><b style={{ fontSize: 16 }}>{m.title}</b> <span className="muted small">{m.template} · {m.id}{m.linked_run_id ? <> · run <a href={`#/runs/${m.linked_run_id}`}>{m.linked_run_id}</a></> : null}</span></div><div className="row"><Badge v={m.status} /><span className="muted small">{fmtUsd(m.cost_usd)}</span></div></div>
      <div className="small" style={{ marginTop: 6 }}>{m.participants.map((p: Any) => <span key={p.actor} className="badge" style={{ marginRight: 6 }} title={p.actor}>@{p.display_name}{p.agent_session_id ? ' ●' : ''}</span>)}</div>
      <div className="row" style={{ marginTop: 10 }}>
        {m.status === 'scheduled' ? <button disabled={act.busy} onClick={() => act.run(() => call('meetings.prepare', { id }), d.reload)}>Prepare briefs</button> : null}
        {['ready', 'scheduled'].includes(m.status) ? <button className="primary" disabled={act.busy || activeJobs.length > 0} onClick={() => act.run(() => call('meetings.start', { id }), d.reload)}>▶ Start live</button> : null}
        {m.status === 'live' ? <button className="danger" disabled={act.busy} onClick={() => act.run(() => call('meetings.close', { id }), d.reload)}>■ Close → minutes & deltas</button> : null}
        {!['done', 'cancelled'].includes(m.status) ? <button disabled={act.busy} onClick={() => act.run(() => call('meetings.cancel', { id }), d.reload)}>Cancel</button> : null}
        {activeJobs.length ? <span className="muted small">{activeJobs.length} job(s) running: {activeJobs.map(j => j.title).join('; ')}</span> : null}
      </div>
      {act.error ? <div className="error" style={{ marginTop: 8 }}>{act.error}</div> : null}
    </div>
    {m.deck_artefact_id ? <div className="panel"><details><summary>Deck & briefs (pre-read)</summary><Markdown text={artefacts.find(a => a.id === m.deck_artefact_id)?.content ?? ''} /></details></div> : null}
    <div className="panel">
      <h2>Conversation</h2>
      <div className="chat">
        {turns.map(t => <div key={t.id} className={`bubble ${t.kind === 'user' ? 'user' : t.kind}`}><div className="who">{t.kind === 'user' ? t.speaker : name(t.speaker)}{t.kind === 'crosstalk' ? ` → ${name(t.addressed_to)}` : ''} · {fmtTime(t.created_at)}{t.agent_session_id ? <> · <a href={`/?session=${t.agent_session_id}`} target="_blank" rel="noreferrer" style={{ color: 'inherit' }}>session {short(t.agent_session_id)}</a></> : null}</div><div className="wrap">{t.text}</div>{t.artefact_ids?.length ? <div className="small">artefacts: {t.artefact_ids.join(', ')}</div> : null}</div>)}
        {Object.values(live).map(t => <div key={t.id} className="bubble agent"><div className="who">{t.display_name ?? name(t.speaker)}</div><div className={`wrap ${t.streaming ? 'streaming' : ''}`}>{t.text || '…'}</div></div>)}
        {thinking.length && !Object.keys(live).length ? <div className="bubble system">{thinking.map(name).join(', ')} thinking…</div> : null}
        <div ref={bottom} />
      </div>
      {m.status === 'live' ? <div className="row" style={{ marginTop: 10 }}><input autoFocus placeholder="Say something. Address a participant with @handle, or let the facilitator pick." value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void send() }} disabled={busy} /><button className="primary" disabled={busy || !text.trim()} onClick={() => void send()}>Send</button></div> : <div className="muted small" style={{ marginTop: 8 }}>{m.status === 'done' ? 'Meeting closed.' : 'Start the meeting to talk.'}</div>}
    </div>
    {deltas.length || m.status === 'done' ? <div className="panel"><h2>Guideline deltas</h2>{deltas.length === 0 ? <div className="muted small">none extracted</div> : <div className="list">{deltas.map(dl => <div key={dl.id} className="item" style={{ cursor: 'default' }}><div className="row"><span className="badge">{dl.kind}</span><Badge v={dl.status} /><span className="small muted">targets: {dl.targets.join(', ') || '—'}</span></div><div style={{ marginTop: 4 }}>{dl.content}</div>{dl.status === 'proposed' ? <div className="row" style={{ marginTop: 6 }}><button className="primary" onClick={() => act.run(() => call('deltas.apply', { id: dl.id }), d.reload)}>Accept{['guideline', 'adaptation'].includes(dl.kind) ? ' → guidelines' : ''}</button><button onClick={() => act.run(() => call('deltas.reject', { id: dl.id }), d.reload)}>Reject</button></div> : null}</div>)}</div>}</div> : null}
    {artefacts.filter(a => a.id !== m.deck_artefact_id).length ? <div className="panel"><h2>Meeting artefacts</h2>{artefacts.filter(a => a.id !== m.deck_artefact_id).map(a => <details key={a.id}><summary><b>{a.title}</b> <span className="muted small">[{a.kind}] by {a.created_by}</span></summary><ArtefactBody kind={a.kind} content={a.content} /></details>)}</div> : null}
  </div>
}
