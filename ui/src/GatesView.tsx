import { call, fmtDate } from './api.ts'
import { State, useAsync, type EventSink, type Tab } from './App.tsx'
import { GateDetail } from './GateDetail.tsx'

type Any = Record<string, any>
interface Props { selectedId?: string; navigate: (tab: Tab, id?: string) => void; tick: number; onEvent: EventSink }

export function GatesView({ selectedId, navigate, tick }: Props) {
  const all = useAsync(() => call<Any[]>('proposals.list', { limit: 80 }), [tick])
  const decisions = useAsync(() => call<Any[]>('decisions.list', { limit: 40 }), [tick])
  const pending = (all.data ?? []).filter(p => p.status === 'pending')
  const settled = (all.data ?? []).filter(p => p.status !== 'pending')
  const selected = (all.data ?? []).find(p => p.id === selectedId)
  return (
    <div className="split">
      <div>
        <h2>Waiting for a decision</h2>
        <div className="list" style={{ marginBottom: 20 }}>
          {pending.map(p => <div key={p.id} className={`item ${p.id === selectedId ? 'active' : ''}`} onClick={() => navigate('gates', p.id)}><div className="row between"><span className="t">{p.stage_id}</span><span className="faint small">{p.gate_type.replace('_', ' ')}</span></div><div className="small muted">{p.process_id} · until {fmtDate(p.deadline_at)}{p.jury ? ` · jury: ${p.jury.synthesis.recommendation.replace('_', ' ')}` : ''}</div></div>)}
          {pending.length === 0 ? <div className="empty">Nothing waits for a decision.</div> : null}
        </div>
        <h3>Recently decided</h3>
        <div className="list">{settled.slice(0, 12).map(p => <div key={p.id} className={`item ${p.id === selectedId ? 'active' : ''}`} onClick={() => navigate('gates', p.id)}><div className="row between"><span>{p.process_id} / {p.stage_id}</span><State v={p.status} /></div></div>)}</div>
        <h3>Decision log</h3>
        <div className="small">{(decisions.data ?? []).slice().reverse().slice(0, 12).map(d => <div key={d.id} style={{ padding: '5px 0', borderBottom: '1px solid var(--rule-2)' }}><State v={d.outcome} /> {d.stage_id} by {d.decided_by}: {d.reason}<div className="mono faint">{d.hash.slice(0, 12)} ← {d.prev_hash.slice(0, 12) || 'genesis'}</div></div>)}</div>
      </div>
      <div>
        {selected ? <>
          <div className="header"><div><div className="title">{selected.payload.stage_display}</div><div className="meta">{selected.process_id} · run <a href={`#/runs/${selected.run_id}`}>{selected.run_id}</a></div></div><State v={selected.status} /></div>
          <GateDetail proposal={selected} reload={() => all.reload()} onDecided={runId => navigate('runs', runId)} />
        </> : <div className="empty">Select a proposal. You see what the agents produced, what the jury thinks, and decide. Every decision is hash-chained into the audit log.</div>}
      </div>
    </div>
  )
}
