import { useState } from 'react'
import { call, fmtTime } from './api.ts'
import { State, useAction, useAsync } from './App.tsx'

type Any = Record<string, any>
type Channel = { id: string; name: string; kind: string; members: string[]; purpose?: string; cross_project?: boolean }

/**
 * Collaboration panel of a project: who may talk to whom (topology graph + channel list), what was said (messages),
 * and the change requests with their two-role gate. Everything here is derived from audited records.
 */
export function Collaboration({ projectId, tick }: { projectId: string; tick: number }) {
  const q = useAsync(() => call<Any>('collab.topology', { project_id: projectId }), [projectId, tick])
  const msgs = useAsync(() => call<Any[]>('collab.messages', { project_id: projectId, limit: 100 }), [projectId, tick])
  const personas = useAsync(() => call<Any[]>('personas.list', { project_id: projectId }), [projectId, tick])
  const act = useAction()
  const [channel, setChannel] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ to: string; text: string } | null>(null)
  const [edit, setEdit] = useState<string | null>(null)
  const d = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!d) return null
  const t: Any | null = d.topology
  const name = (actor: string) => actor === 'human' ? 'You' : personas.data?.find(p => p.id === actor)?.display_name ?? actor.split(':')[0]
  const list = (msgs.data ?? []).filter(m => !channel || m.channel_id === channel)
  const pending = (d.requests as Any[]).filter(r => r.status === 'pending')
  const humanCanReach = t ? [...new Set((t.channels as Channel[]).filter(c => c.members.includes('human')).flatMap(c => c.members))].filter(m => m !== 'human') : []
  const toText = (chs: Channel[]) => chs.map(c => `${c.id} | ${c.name} | ${c.kind} | ${c.members.join(', ')}${c.purpose ? ` | ${c.purpose}` : ''}`).join('\n')
  const fromText = (text: string): Channel[] => text.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const [id, nm, kind, members, purpose] = l.split('|').map(x => x.trim()); return { id: id!, name: nm ?? id!, kind: kind ?? 'group', members: (members ?? '').split(',').map(x => x.trim()).filter(Boolean), purpose: purpose ?? '' } })
  return <details className="disclosure" open>
    <summary>Collaboration {t ? <span className="faint">topology v{t.version} · {t.channels.length} channels · {(msgs.data ?? []).length} messages{pending.length ? ` · ${pending.length} change request${pending.length > 1 ? 's' : ''} pending` : ''}</span> : <span className="faint">no topology yet</span>}</summary>
    <div>
      {!t ? <p className="small muted">The message topology is proposed by management when the first run of the project starts. <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('collab.init', { project_id: projectId }), q.reload)}>Propose it now</button></p> : <>
        <TopologyGraph channels={t.channels} name={name} selected={selected} onSelect={id => { setSelected(id === selected ? null : id); setChannel(id === selected ? null : id) }} />
        <p className="small muted" style={{ margin: '4px 0 8px' }}>v{t.version} · {t.source.replace('_', ' ')} by {name(t.created_by)} · {fmtTime(t.created_at)} — {t.rationale}</p>
        <div className="rows">{(t.channels as Channel[]).map(c => <div key={c.id} className={`rowitem ${selected === c.id ? 'sel' : ''}`} onClick={() => { setSelected(selected === c.id ? null : c.id); setChannel(selected === c.id ? null : c.id) }}><div><div className="t">{c.name} <span className="faint">{c.kind}{c.cross_project ? ' · cross-project' : ''}</span></div><div className="d">{c.members.map(name).join(', ')}{c.purpose ? ` — ${c.purpose}` : ''}</div></div><div className="small muted">{(msgs.data ?? []).filter(m => m.channel_id === c.id).length} msgs</div></div>)}</div>
        <div className="row" style={{ marginTop: 8 }}>
          {humanCanReach.length ? <button className="quiet" onClick={() => setDraft(draft ? null : { to: humanCanReach[0]!, text: '' })}>Message someone</button> : null}
          <button className="quiet" onClick={() => setEdit(edit === null ? toText(t.channels) : null)}>Propose a topology change</button>
          {d.versions.length > 1 ? <details className="disclosure inline"><summary>{d.versions.length} versions</summary><div className="small">{(d.versions as Any[]).map(v => <div key={v.id}>v{v.version} · {v.source.replace('_', ' ')} by {name(v.created_by)} · {fmtTime(v.created_at)} · {v.channels.length} channels{v.active ? ' · active' : ''} — {v.rationale}</div>)}</div></details> : null}
        </div>
        {draft ? <div className="row" style={{ marginTop: 6 }}><select value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })} style={{ width: 'auto' }}>{humanCanReach.map(a => <option key={a} value={a}>{name(a)}</option>)}</select><input placeholder="Message (delivered in their next task)" value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })} style={{ flex: 1 }} /><button className="primary" disabled={act.busy || !draft.text.trim()} onClick={() => act.run(() => call('collab.send', { project_id: projectId, to: draft.to, text: draft.text, kind: 'info' }), () => { setDraft(null); msgs.reload() })}>Send</button></div> : null}
        {edit !== null ? <div style={{ marginTop: 6 }}>
          <p className="small muted">One channel per line: <code>id | name | kind (pair, group, report, broadcast) | member, member | purpose</code>. Members are persona ids or <code>human</code>. Management and the budget controller vote; you can override below.</p>
          <textarea rows={Math.min(12, edit.split('\n').length + 2)} value={edit} onChange={e => setEdit(e.target.value)} />
          <div className="row" style={{ marginTop: 6 }}><input id="tcr-why" placeholder="Why this change" style={{ flex: 1 }} /><button className="primary" disabled={act.busy} onClick={() => { const why = (document.getElementById('tcr-why') as HTMLInputElement).value || 'human request'; act.run(() => call('collab.request_change', { project_id: projectId, rationale: why, channels: fromText(edit) }), () => { setEdit(null); q.reload() }) }}>File change request</button><button className="quiet" disabled={act.busy} onClick={() => { const why = (document.getElementById('tcr-why') as HTMLInputElement).value || 'set by the human'; act.run(() => call('collab.set', { project_id: projectId, rationale: why, channels: fromText(edit) }), () => { setEdit(null); q.reload() }) }}>Apply directly</button></div>
        </div> : null}
        {act.error ? <div className="error">{act.error}</div> : null}
        {(d.requests as Any[]).length ? <details className="disclosure" open={pending.length > 0} style={{ marginTop: 10 }}><summary>Change requests ({(d.requests as Any[]).length})</summary><div>{(d.requests as Any[]).map(r => <div key={r.id} className="small" style={{ padding: '6px 0', borderBottom: '1px solid var(--rule-2)' }}>
          <div><State v={r.status} /> <b>{name(r.requested_by)}</b> · {fmtTime(r.created_at)} · base v{r.base_version}{r.applied_version ? ` → v${r.applied_version}` : ''}</div>
          <div>{r.rationale}</div>
          <div className="muted">Gate: {['management', 'budget'].map(role => <span key={role} style={{ marginRight: 10 }}>{role}: {r.votes[role] ? <><State v={r.votes[role].outcome} /> <span title={r.votes[role].reason}>{r.votes[role].reason}</span></> : 'waiting'}</span>)}{r.decided_by ? <span>· decided by {name(r.decided_by)}: {r.decision_reason}</span> : null}</div>
          <details className="disclosure inline"><summary>proposed channels ({r.channels.length})</summary><div>{(r.channels as Channel[]).map(c => <div key={c.id}>{c.name} <span className="faint">{c.kind}</span>: {c.members.map(name).join(', ')}</div>)}</div></details>
          {r.status === 'pending' ? <div className="row" style={{ marginTop: 4 }}><button disabled={act.busy} onClick={() => act.run(() => call('collab.decide', { id: r.id, outcome: 'approved', reason: 'approved by the human' }), q.reload)}>Approve (override)</button><button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('collab.decide', { id: r.id, outcome: 'rejected', reason: 'rejected by the human' }), q.reload)}>Reject</button></div> : null}
        </div>)}</div></details> : null}
        <h4 style={{ margin: '12px 0 4px' }}>Messages {channel ? <span className="faint">in {(t.channels as Channel[]).find(c => c.id === channel)?.name} · <a onClick={() => { setChannel(null); setSelected(null) }}>all</a></span> : null}</h4>
        {list.length ? <div className="msgs">{list.map(m => <div key={m.id} className="msg"><div className="who">{name(m.from)}{m.to ? <span className="faint"> → {name(m.to)}</span> : null}<div className="faint">{fmtTime(m.created_at)} · {m.kind}{!channel ? ` · ${(t.channels as Channel[]).find(c => c.id === m.channel_id)?.name ?? m.channel_id}` : ''}</div></div><div className="text wrap">{m.text}{m.artefact_ids?.length ? <div className="small muted">Artefacts: {m.artefact_ids.map((a: string, i: number) => <span key={a}>{i ? ', ' : ''}<a href={`#/artefact/${a}`} target="_blank" rel="noreferrer">{a}</a></span>)}</div> : null}{m.run_id ? <div className="small faint">in <a href={`#/run/${m.run_id}`}>{m.run_id}</a>{m.stage_id ? ` / ${m.stage_id}` : ''} · seen by {m.read_by.filter((x: string) => x !== m.from).map(name).join(', ') || 'nobody yet'}</div> : null}</div></div>)}</div> : <p className="small muted">No messages yet. Agents message each other from inside their steps; every message and delivery is audited.</p>}
      </>}
    </div>
  </details>
}

/** Personas as nodes on a circle; pair/report channels as lines, groups and broadcasts as a hub node linked to its members. */
function TopologyGraph({ channels, name, selected, onSelect }: { channels: Channel[]; name: (a: string) => string; selected: string | null; onSelect: (id: string) => void }) {
  const actors = [...new Set(channels.flatMap(c => c.members))]
  // Personas on an ellipse, group/broadcast hubs in the middle. Labels sit outside the ellipse, anchored away from the centre.
  const W = 720, H = Math.max(260, 120 + actors.length * 22), cx = W / 2, cy = H / 2, RX = W / 2 - 200, RY = H / 2 - 34
  const pos = new Map(actors.map((a, i) => { const ang = -Math.PI / 2 + (2 * Math.PI * i) / actors.length; return [a, { x: cx + RX * Math.cos(ang), y: cy + RY * Math.sin(ang), cos: Math.cos(ang), sin: Math.sin(ang) }] as const }))
  const hubs = channels.filter(c => c.kind === 'group' || c.kind === 'broadcast')
  const hubPos = new Map(hubs.map((c, i) => { const n = hubs.length; const x = n === 1 ? cx : cx - 90 + (180 * i) / (n - 1); return [c.id, { x, y: cy }] as const }))
  const labelAt = (p: { x: number; y: number; cos: number; sin: number }) => p.cos > 0.35 ? { x: p.x + 12, y: p.y + 4, anchor: 'start' } : p.cos < -0.35 ? { x: p.x - 12, y: p.y + 4, anchor: 'end' } : { x: p.x, y: p.y + (p.sin < 0 ? -14 : 22), anchor: 'middle' }
  return <svg className="topo" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Message topology">
    {channels.map(c => {
      const dim = selected && selected !== c.id
      if (c.kind === 'pair' || c.kind === 'report') { const [a, b] = c.members; const p = pos.get(a!), q = pos.get(b!); if (!p || !q) return null; return <g key={c.id} className={`edge ${c.kind} ${dim ? 'dim' : ''} ${selected === c.id ? 'sel' : ''}`} onClick={() => onSelect(c.id)}><line x1={p.x} y1={p.y} x2={q.x} y2={q.y} /><title>{c.name}: {c.members.map(name).join(', ')}</title></g> }
      const h = hubPos.get(c.id)!
      return <g key={c.id} className={`hub ${c.kind} ${dim ? 'dim' : ''} ${selected === c.id ? 'sel' : ''}`} onClick={() => onSelect(c.id)}>{c.members.map(m => { const p = pos.get(m); return p ? <line key={m} x1={h.x} y1={h.y} x2={p.x} y2={p.y} /> : null })}<rect x={h.x - 40} y={h.y - 10} width={80} height={20} rx={3} /><text x={h.x} y={h.y + 4} textAnchor="middle">{c.name.length > 14 ? c.name.slice(0, 13) + '…' : c.name}</text><title>{c.name} ({c.kind}): {c.members.map(name).join(', ')}</title></g>
    })}
    {actors.map(a => { const p = pos.get(a)!; const label = name(a); const l = labelAt(p); return <g key={a} className={`node ${a === 'human' ? 'human' : ''}`}><circle cx={p.x} cy={p.y} r={a === 'human' ? 9 : 7} />{a !== 'human' ? <a href={`#/persona/${a}`}><text x={l.x} y={l.y} textAnchor={l.anchor as never}>{label}</text></a> : <text x={l.x} y={l.y} textAnchor={l.anchor as never}>{label}</text>}</g> })}
  </svg>
}
