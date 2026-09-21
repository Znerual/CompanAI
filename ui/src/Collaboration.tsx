import { useState } from 'react'
import { call, fmtTime } from './api.ts'
import { State, go, useAction, useAsync, usePersisted } from './App.tsx'

type Any = Record<string, any>
type Channel = { id: string; name: string; kind: string; members: string[]; purpose?: string; cross_project?: boolean }

/**
 * One message, the thread it sits in, and what the company still owes on it. A reply the company failed to write is an
 * inbox item, and this is where that item lands: the text, who it was for, the artefacts it carried, the failure itself.
 */
export function MessagePage({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('collab.message', { id }), [id, tick])
  const act = useAction()
  const [reply, setReply] = useState<string | null>(null)
  const d = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!d) return <div className="muted">Reading the message…</div>
  const m = d.message as Any
  const name = (actor: string) => (d.names as Record<string, string>)[actor] ?? actor
  const line = (x: Any, here: boolean) => <div key={x.id} className={`msg${here ? ' here' : ''}`}>
    <div className="who">{here ? null : <a onClick={() => go(`message/${x.id}`, { project: d.project_id })}>{name(x.from)}</a>}{here ? name(x.from) : null}{x.to ? <span className="faint"> → {name(x.to)}</span> : null}
      <div className="faint">{fmtTime(x.created_at)} · {x.kind}</div></div>
    <div className="text wrap">{x.text}</div>
  </div>
  return <div>
    <div className="crumbs"><span><a href="#/">Inbox</a></span><span><a href={`#/project/${d.project_id}`}>{d.project_name}</a></span><span>{d.channel ? d.channel.name : 'message'}</span></div>
    <h2>{name(m.from)} {m.to ? <span className="faint">→ {name(m.to)}</span> : <span className="faint">to the channel</span>}</h2>
    <p className="small muted">{fmtTime(m.created_at)} · {m.kind}{d.channel ? ` · ${d.channel.name} (${d.channel.kind}): ${(d.channel.members as string[]).map(name).join(', ')}` : ''}{m.run_id ? <> · from <a href={`#/run/${m.run_id}`}>the run</a>{m.stage_id ? ` / ${m.stage_id}` : ''}</> : null}</p>
    {(d.failures as Any[]).length ? <div className="error" style={{ margin: '8px 0' }}>{(d.failures as Any[]).map(f => <div key={f.id}>The company failed to answer this: {f.error || f.title}</div>)}</div> : null}
    {d.awaits_reply ? <p className="small muted">{name(m.to)} still owes an answer. A persona answers a bounded number of messages per gap; until then this one is parked.</p> : null}
    <div className="msgs thread">
      {(d.parents as Any[]).map(x => line(x, false))}
      {line(m, true)}
      {(d.replies as Any[]).map(x => line(x, false))}
    </div>
    {(d.artefacts as Any[]).length ? <p className="small">Artefacts: {(d.artefacts as Any[]).map((a, i) => <span key={a.id}>{i ? ', ' : ''}<a href={`#/artefact/${a.id}`}>{a.title}</a> <span className="faint">({a.kind})</span></span>)}</p> : null}
    <p className="small faint">Seen by {m.read_by.filter((x: string) => x !== m.from).map(name).join(', ') || 'nobody yet'}</p>
    {/* Answering here ends the exchange: the answer is threaded onto this message, and a message with a reply is one the
        scheduler no longer owes anybody. That is the point when the company's own reply failed — but say it plainly. */}
    <div className="row" style={{ marginTop: 10 }}>
      {d.human_can_reach ? <button className="quiet" onClick={() => setReply(reply === null ? '' : null)}>{reply === null ? 'Answer this yourself' : 'Cancel'}</button>
        : <span className="small muted">You share no channel with {name(m.from)}, so you cannot answer here. Change the project's topology to open one.</span>}
    </div>
    {reply !== null ? <div style={{ marginTop: 6 }}>
      <p className="small muted">Your answer is threaded onto this message. The company then owes no further reply to it{d.awaits_reply ? `, so ${name(m.to)} will not be asked again` : ''}.</p>
      <div className="row">
        {/* No `channel_id`: the server routes to a channel both actors share, which is not always the one this message used. */}
        <input placeholder="Your answer" value={reply} onChange={e => setReply(e.target.value)} style={{ flex: 1 }} />
        <button className="primary" disabled={act.busy || !reply.trim()} onClick={() => act.run(() => call('collab.send', { project_id: d.project_id, ...(m.from === 'human' ? {} : { to: m.from }), text: reply, kind: 'answer', in_reply_to: m.id, ...(m.run_id ? { run_id: m.run_id } : {}) }), () => { setReply(null); q.reload() })}>Send</button>
      </div>
    </div> : null}
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}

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
  // The message log is the longest thing on the project page, so it folds away and stays folded.
  const [msgsOpen, setMsgsOpen] = usePersisted('collab.messages.open', true)
  const d = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!d) return null
  const t: Any | null = d.topology
  const name = (actor: string) => actor === 'human' ? 'You' : personas.data?.find(p => p.id === actor)?.display_name ?? actor.split(':')[0]
  const list = (msgs.data ?? []).filter(m => !channel || m.channel_id === channel)
  const changeRuns = (d.runs as Any[])
  const pending = changeRuns.filter(r => !['completed', 'aborted', 'failed'].includes(r.state))
  const humanCanReach = t ? [...new Set((t.channels as Channel[]).filter(c => c.members.includes('human')).flatMap(c => c.members))].filter(m => m !== 'human') : []
  const toText = (chs: Channel[]) => chs.map(c => `${c.id} | ${c.name} | ${c.kind} | ${c.members.join(', ')}${c.purpose ? ` | ${c.purpose}` : ''}`).join('\n')
  const fromText = (text: string): Channel[] => text.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const [id, nm, kind, members, purpose] = l.split('|').map(x => x.trim()); return { id: id!, name: nm ?? id!, kind: kind ?? 'group', members: (members ?? '').split(',').map(x => x.trim()).filter(Boolean), purpose: purpose ?? '' } })
  return <details className="disclosure" open>
    <summary>Collaboration {t ? <span className="faint">topology v{t.version} · {t.channels.length} channels · {(msgs.data ?? []).length} messages{pending.length ? ` · ${pending.length} change in progress` : ''}</span> : <span className="faint">{pending.length ? 'project start in progress' : 'no topology yet'}</span>}</summary>
    <div>
      {!t ? <p className="small muted">The topology comes out of the <b>project-start</b> process: management staffs the team and proposes channels, the chairman gates. {pending.length ? <>Run in progress: {pending.map(r => <a key={r.id} href={`#/run/${r.id}`}>{r.id}</a>)}</> : <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('collab.start_project', { project_id: projectId }), q.reload)}>Start it now</button>}</p> : <>
        <TopologyGraph channels={t.channels} name={name} selected={selected} onSelect={id => { setSelected(id === selected ? null : id); setChannel(id === selected ? null : id) }} />
        <p className="small muted" style={{ margin: '4px 0 8px' }}>v{t.version} · {t.source.replace('_', ' ')} by {name(t.created_by)} · {fmtTime(t.created_at)} — {t.rationale}</p>
        <div className="rows">{(t.channels as Channel[]).map(c => <div key={c.id} className={`rowitem ${selected === c.id ? 'sel' : ''}`} onClick={() => { setSelected(selected === c.id ? null : c.id); setChannel(selected === c.id ? null : c.id) }}><div><div className="t">{c.name} <span className="faint">{c.kind}{c.cross_project ? ' · cross-project' : ''}</span></div><div className="d">{c.members.map(name).join(', ')}{c.purpose ? ` — ${c.purpose}` : ''}</div></div><div className="small muted">{(msgs.data ?? []).filter(m => m.channel_id === c.id).length} msgs</div></div>)}</div>
        <div className="row" style={{ marginTop: 8 }}>
          {humanCanReach.length ? <button className="quiet" onClick={() => setDraft(draft ? null : { to: humanCanReach[0]!, text: '' })}>Message someone</button> : null}
          <button className="quiet" onClick={() => setEdit(edit === null ? toText(t.channels) : null)}>Propose a topology change</button>
          {d.versions.length > 1 ? <details className="disclosure inline"><summary>{d.versions.length} versions</summary><div className="small">{(d.versions as Any[]).map(v => <div key={v.id}>v{v.version} · {v.source.replace('_', ' ')} by {name(v.created_by)} · {fmtTime(v.created_at)} · {v.channels.length} channels{v.active ? ' · active' : ''} — {v.rationale}</div>)}</div></details> : null}
        </div>
        {draft ? <div className="row" style={{ marginTop: 6 }}><select value={draft.to} onChange={e => setDraft({ ...draft, to: e.target.value })} style={{ width: 'auto' }}>{humanCanReach.map(a => <option key={a} value={a}>{name(a)}</option>)}</select><input placeholder="Message (they are scheduled to answer, decline or defer)" value={draft.text} onChange={e => setDraft({ ...draft, text: e.target.value })} style={{ flex: 1 }} /><button className="primary" disabled={act.busy || !draft.text.trim()} onClick={() => act.run(() => call('collab.send', { project_id: projectId, to: draft.to, text: draft.text, kind: 'request' }), () => { setDraft(null); msgs.reload() })}>Send</button></div> : null}
        {edit !== null ? <div style={{ marginTop: 6 }}>
          <p className="small muted">One channel per line: <code>id | name | kind (pair, group, report, broadcast) | member, member | purpose</code>. Members are persona ids or <code>human</code>. Filing starts the <b>topology-change</b> process: budget assesses, management and budget decide as a jury; you can override at the gate.</p>
          <textarea rows={Math.min(12, edit.split('\n').length + 2)} value={edit} onChange={e => setEdit(e.target.value)} />
          <div className="row" style={{ marginTop: 6 }}><input id="tcr-why" placeholder="Why this change" style={{ flex: 1 }} /><button className="primary" disabled={act.busy} onClick={() => { const why = (document.getElementById('tcr-why') as HTMLInputElement).value || 'human request'; act.run(() => call('collab.request_change', { project_id: projectId, rationale: why, channels: fromText(edit) }), () => { setEdit(null); q.reload() }) }}>Start a topology change</button><button className="quiet" disabled={act.busy} onClick={() => { const why = (document.getElementById('tcr-why') as HTMLInputElement).value || 'set by the human'; act.run(() => call('collab.set', { project_id: projectId, rationale: why, channels: fromText(edit) }), () => { setEdit(null); q.reload() }) }}>Apply directly</button></div>
        </div> : null}
        {act.error ? <div className="error">{act.error}</div> : null}
        {changeRuns.length ? <details className="disclosure" open={pending.length > 0} style={{ marginTop: 10 }}><summary>Project start and topology changes ({changeRuns.length})</summary><div className="rows">{changeRuns.map(r => <div key={r.id} className="rowitem" onClick={() => { location.hash = `#/run/${r.id}` }}><div><div className="t">{r.process_id} <State v={r.state} /></div><div className="d">{name(r.initiator ?? 'system')} · {fmtTime(r.created_at)}{r.run_context?.request?.rationale ? ` — ${r.run_context.request.rationale}` : ''}{r.waiting_proposal_id ? ' · at the gate (you may decide it)' : ''}{r.last_error ? ` — ${r.last_error}` : ''}</div></div></div>)}</div></details> : null}
        <details className="disclosure" open={msgsOpen} onToggle={e => setMsgsOpen((e.currentTarget as HTMLDetailsElement).open)} style={{ marginTop: 10 }}>
        <summary>Messages ({list.length}) {channel ? <span className="faint">in {(t.channels as Channel[]).find(c => c.id === channel)?.name} · <a onClick={ev => { ev.preventDefault(); ev.stopPropagation(); setChannel(null); setSelected(null) }}>all</a></span> : null}</summary>
        <div>
        {list.length ? <div className="msgs">{list.map(m => <div key={m.id} className="msg"><div className="who">{m.in_reply_to ? <span className="faint" title={`in reply to ${m.in_reply_to}`}>↩ </span> : null}{name(m.from)}{m.to ? <span className="faint"> → {name(m.to)}</span> : null}<div className="faint">{fmtTime(m.created_at)} · {m.kind}{!channel ? ` · ${(t.channels as Channel[]).find(c => c.id === m.channel_id)?.name ?? m.channel_id}` : ''} · <a onClick={() => go(`message/${m.id}`, { project: projectId })}>open</a></div></div><div className="text wrap">{m.text}{m.artefact_ids?.length ? <div className="small muted">Artefacts: {m.artefact_ids.map((a: string, i: number) => <span key={a}>{i ? ', ' : ''}<a href={`#/artefact/${a}`} target="_blank" rel="noreferrer">{a}</a></span>)}</div> : null}{m.run_id ? <div className="small faint">in <a href={`#/run/${m.run_id}`}>{m.run_id}</a>{m.stage_id ? ` / ${m.stage_id}` : ''} · seen by {m.read_by.filter((x: string) => x !== m.from).map(name).join(', ') || 'nobody yet'}</div> : null}</div></div>)}</div> : <p className="small muted">No messages yet. Agents message each other from inside their steps; every message and delivery is audited.</p>}
        </div>
        </details>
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


/** Memories of a persona (owner) or of a project cohort: significance, scope, specificity, age, status; human actions. */
export function Memories({ owner, projectId, tick }: { owner?: string; projectId?: string; tick: number }) {
  const [showRetired, setShowRetired] = useState(false)
  const q = useAsync(() => owner ? call<Any[]>('memory.list', { persona: owner, status: showRetired ? 'any' : 'active' }) : call<Any[]>('memory.cohort', { project_id: projectId }), [owner, projectId, tick, showRetired])
  const globals = useAsync(() => call<Any[]>('memory.list', { scope: 'global' }), [tick])
  const due = useAsync(() => projectId ? call<Any[]>('memory.due') : Promise.resolve([]), [projectId, tick])
  const act = useAction()
  const items = (q.data ?? []).filter(m => showRetired || m.status !== 'retired')
  const age = (m: Any) => { const d = Math.round((Date.now() - m.created_at) / 86400_000); return d < 1 ? 'today' : `${d}d` }
  const row = (m: Any) => <div key={m.id} className={`memrow ${m.status}`}>
    <div className="sig" title={`significance ${Number(m.significance).toFixed(2)}`}><i style={{ width: `${Math.round(Number(m.significance) * 100)}%` }} /></div>
    <div><div className="t">{m.scope === 'global' ? <b>!! </b> : null}{m.title} <span className="faint">{m.scope === 'instance' ? 'personal' : m.scope === 'shared' ? 'role' : m.scope}{m.specificity !== 'general' ? ` · ${m.specificity}${m.stage_id ? ` ${m.stage_id}` : m.process_id ? ` ${m.process_id}` : ''}` : ''}{m.tags?.includes('global_candidate') ? ' · global candidate' : ''}{m.status === 'retired' ? ' · retired' : ''}</span></div><div className="d">{m.content}</div><div className="small faint">{m.source} · {age(m)}{m.review_count ? ` · reviewed ${m.review_count}×` : ''}{m.retired_reason ? ` · ${m.retired_reason}` : ''}</div></div>
    {m.status !== 'retired' ? <div className="row small"><button className="quiet" disabled={act.busy} onClick={() => { const reason = prompt('Why retire this memory?') ?? ''; if (reason) act.run(() => call('memory.act', { action: 'retire', memory_id: m.id, reason }), q.reload) }}>Retire</button>{m.scope !== 'global' ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('memory.promote', { id: m.id, reason: 'promoted by the human' }), () => { q.reload(); globals.reload() })}>Make global</button> : null}</div> : null}
  </div>
  return <details className="disclosure"><summary>Memories <span className="faint">{items.filter(m => m.status === 'active').length} active{projectId && due.data?.some(d => d.project_id === projectId) ? ' · review due' : ''}</span></summary><div>
    {projectId ? <div className="row small" style={{ marginBottom: 6 }}><span className="muted">{due.data?.find(d => d.project_id === projectId)?.reasons.join('; ') ?? 'Reviews start on their own when the company is idle and memories pile up or age.'}</span><button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('memory.review', { project_id: projectId, reason: 'requested by the human' }), q.reload)}>Review now with the psychiatrist</button></div> : null}
    {act.error ? <div className="error">{act.error}</div> : null}
    {globals.data?.length && !owner ? <><h4 style={{ margin: '6px 0 2px' }}>Company-wide (shown to everyone as important)</h4>{globals.data.map(row)}</> : null}
    {items.length ? items.filter(m => m.scope !== 'global' || owner).map(row) : <p className="small muted">No memories yet. They come from reflections after gates and from the personas' own notes.</p>}
    {owner ? <label className="small muted" style={{ display: 'block', marginTop: 6 }}><input type="checkbox" checked={showRetired} onChange={e => setShowRetired(e.target.checked)} style={{ width: 'auto', marginRight: 6 }} />show retired</label> : null}
  </div></details>
}
