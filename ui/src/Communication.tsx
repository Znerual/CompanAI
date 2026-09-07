import { useMemo, useState } from 'react'
import { call, fmtTime } from './api.ts'
import { projectColor, useAsync } from './App.tsx'

type Any = Record<string, any>
type Channel = { id: string; name: string; kind: string; members: string[]; purpose?: string }

const KIND_COLOR: Record<string, string> = { info: '#8a94a6', finding: '#2c5282', request: '#b7791f', answer: '#2f7d4f', handoff: '#7b4ea3' }

/**
 * Communication: personas as nodes, the project topology as grey structure (pairs/report lines as lines, groups and
 * broadcasts as hubs), messages as thin coloured arrows (one per message, curved so parallel messages stay apart).
 * Filters: all projects or one; a run; a stage. Click an arrow to read the message.
 */
export function Communication({ tick, query }: { tick: number; query: Record<string, string> }) {
  const [project, setProject] = useState<string>(query.project ?? '')
  const [runId, setRunId] = useState<string>(query.run ?? '')
  const [stage, setStage] = useState<string>(query.stage ?? '')
  const [kinds, setKinds] = useState<Record<string, boolean>>({ info: true, finding: true, request: true, answer: true, handoff: true })
  const [selected, setSelected] = useState<string | null>(null)
  const projects = useAsync(() => call<Any[]>('projects.list'), [tick])
  const personas = useAsync(() => call<Any[]>('personas.list'), [tick])
  const topologies = useAsync(() => call<Any[]>('collab.topologies_all'), [tick])
  const runs = useAsync(() => project ? call<Any[]>('runs.list', { project_id: project }) : Promise.resolve([] as Any[]), [project, tick])
  const msgs = useAsync(() => call<Any[]>('collab.messages_all', { ...(project ? { project_id: project } : {}), ...(runId ? { run_id: runId } : {}), ...(stage ? { stage_id: stage } : {}), limit: 600 }), [project, runId, stage, tick])
  const name = (a: string) => a === 'human' ? 'You' : personas.data?.find(p => p.id === a)?.display_name ?? a.split(':')[0]
  const projectOf = (a: string) => a === 'human' ? null : (a.split(':')[1] ?? null)
  const list = (msgs.data ?? []).filter(m => kinds[m.kind] !== false)
  const stages = useMemo(() => [...new Set((msgs.data ?? []).map(m => m.stage_id).filter(Boolean))] as string[], [msgs.data])
  const topos = (topologies.data ?? []).filter(t => !project || t.project_id === project)
  // nodes: every persona of the selected projects' topologies, plus senders/recipients of shown messages, plus the human
  const actors = useMemo(() => {
    const set = new Set<string>()
    for (const t of topos) for (const c of t.channels as Channel[]) for (const m of c.members) set.add(m)
    for (const m of list) { set.add(m.from); if (m.to) set.add(m.to) }
    if (!project) for (const p of personas.data ?? []) set.add(p.id)
    return [...set].sort((a, b) => (projectOf(a) ?? '').localeCompare(projectOf(b) ?? '') || a.localeCompare(b))
  }, [topos, list, personas.data, project])
  const sel = list.find(m => m.id === selected) ?? null
  const thread = sel ? list.filter(m => m.id === sel.in_reply_to || m.in_reply_to === sel.id) : []
  return <div className="comm">
    <div className="row between" style={{ marginBottom: 6 }}><h2>Communication</h2>
      <div className="toolbar">
        <select value={project} onChange={e => { setProject(e.target.value); setRunId(''); setStage(''); setSelected(null) }} style={{ width: 'auto' }}><option value="">All projects (company-wide)</option>{(projects.data ?? []).map(p => <option key={p.id} value={p.id}>{p.display_name}</option>)}</select>
        {project ? <select value={runId} onChange={e => { setRunId(e.target.value); setStage(''); setSelected(null) }} style={{ width: 'auto' }}><option value="">All runs</option>{(runs.data ?? []).map(r => <option key={r.id} value={r.id}>{r.process_id} · {r.state} · {r.id.slice(-6)}</option>)}</select> : null}
        {project ? <select value={stage} onChange={e => { setStage(e.target.value); setSelected(null) }} style={{ width: 'auto' }}><option value="">All stages</option>{stages.map(s => <option key={s} value={s}>{s}</option>)}</select> : null}
        <span className="sep" />
        {Object.keys(KIND_COLOR).map(k => <label key={k} className="small kindtoggle" style={{ color: KIND_COLOR[k] }}><input type="checkbox" checked={kinds[k] !== false} onChange={e => setKinds({ ...kinds, [k]: e.target.checked })} style={{ width: 'auto', marginRight: 3 }} />{k}</label>)}
      </div>
    </div>
    {topologies.data && !topos.length ? <p className="small muted">No message topology yet{project ? ` for ${project}` : ''}: a project gets its channels with its first persona (default) or when project-start decides them.</p> : null}
    <p className="small muted" style={{ margin: '0 0 6px' }}>{list.length} message{list.length === 1 ? '' : 's'}{project ? '' : ' across all projects'} · grey = topology (solid pair, dashed report line, boxes = groups/broadcasts) · thin arrows = messages, colour = kind · click an arrow to read it</p>
    <div className="commbody">
      <CommGraph actors={actors} topos={topos} messages={list} name={name} projectOf={projectOf} selected={selected} onSelect={setSelected} />
      <aside className="commside">
        {sel ? <div>
          <div className="small muted">{fmtTime(sel.created_at)} · <span style={{ color: KIND_COLOR[sel.kind] }}>{sel.kind}</span>{sel.project_id ? <> · <a href={`#/project/${sel.project_id}`}>{sel.project_id}</a></> : null}</div>
          <div style={{ margin: '4px 0' }}><a href={`#/persona/${sel.from}`}>{name(sel.from)}</a> → {sel.to ? <a href={`#/persona/${sel.to}`}>{name(sel.to)}</a> : <span className="muted">channel</span>}</div>
          <div className="text wrap" style={{ fontSize: 13.5 }}>{sel.text}</div>
          {sel.artefact_ids?.length ? <div className="small muted" style={{ marginTop: 6 }}>Artefacts: {sel.artefact_ids.map((a: string, i: number) => <span key={a}>{i ? ', ' : ''}<a href={`#/artefact/${a}`} target="_blank" rel="noreferrer">{a}</a></span>)}</div> : null}
          <div className="small faint" style={{ marginTop: 6 }}>{sel.run_id ? <>in <a href={`#/run/${sel.run_id}`}>{sel.run_id}</a>{sel.stage_id ? ` / ${sel.stage_id}` : ''} · </> : null}channel {sel.channel_id} · seen by {sel.read_by.filter((x: string) => x !== sel.from).map(name).join(', ') || 'nobody yet'}</div>
          {thread.length ? <div style={{ marginTop: 10 }}><div className="small muted">Thread</div>{thread.map(m => <div key={m.id} className="small" style={{ padding: '4px 0', borderTop: '1px solid var(--rule-2)', cursor: 'pointer' }} onClick={() => setSelected(m.id)}><span style={{ color: KIND_COLOR[m.kind] }}>{m.kind}</span> {name(m.from)}: {m.text.slice(0, 160)}</div>)}</div> : null}
        </div> : <div className="small muted">Select an arrow to read the message. {list.length ? '' : 'No messages match the filter.'}</div>}
        {!sel && list.length ? <div style={{ marginTop: 10 }}>{list.slice(-12).reverse().map(m => <div key={m.id} className="small" style={{ padding: '4px 0', borderTop: '1px solid var(--rule-2)', cursor: 'pointer' }} onClick={() => setSelected(m.id)}><span style={{ color: KIND_COLOR[m.kind] }}>{m.kind}</span> {name(m.from)}{m.to ? ` → ${name(m.to)}` : ''}: {m.text.slice(0, 90)}</div>)}</div> : null}
      </aside>
    </div>
  </div>
}

function CommGraph({ actors, topos, messages, name, projectOf, selected, onSelect }: { actors: string[]; topos: Any[]; messages: Any[]; name: (a: string) => string; projectOf: (a: string) => string | null; selected: string | null; onSelect: (id: string) => void }) {
  const W = 1100, H = Math.max(420, 200 + actors.length * 26), cx = W / 2, cy = H / 2, RX = W / 2 - 210, RY = H / 2 - 50
  const pos = new Map(actors.map((a, i) => { const ang = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, actors.length); return [a, { x: cx + RX * Math.cos(ang), y: cy + RY * Math.sin(ang), cos: Math.cos(ang), sin: Math.sin(ang) }] as const }))
  const hubs = topos.flatMap(t => (t.channels as Channel[]).filter(c => c.kind === 'group' || c.kind === 'broadcast').map(c => ({ ...c, project_id: t.project_id as string })))
  const hubPos = new Map(hubs.map((c, i) => { const n = hubs.length; const r = Math.min(RX, RY) * 0.42; const ang = Math.PI / 6 + (2 * Math.PI * i) / Math.max(1, n); return [`${c.project_id}/${c.id}`, n === 1 ? { x: cx, y: cy } : { x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) }] as const }))
  const labelAt = (p: { x: number; y: number; cos: number; sin: number }) => p.cos > 0.35 ? { x: p.x + 12, y: p.y + 4, anchor: 'start' } : p.cos < -0.35 ? { x: p.x - 12, y: p.y + 4, anchor: 'end' } : { x: p.x, y: p.y + (p.sin < 0 ? -14 : 22), anchor: 'middle' }
  // messages: curved arrows; several between the same pair fan out
  const pairIndex = new Map<string, number>()
  const arrows = messages.filter(m => m.to && pos.has(m.from) && pos.has(m.to)).map(m => {
    const key = [m.from, m.to].sort().join('|'); const n = (pairIndex.get(key) ?? 0); pairIndex.set(key, n + 1)
    const a = pos.get(m.from)!, b = pos.get(m.to)!
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1
    const off = (n % 2 ? -1 : 1) * (12 + 14 * Math.floor(n / 2)) * (m.from < m.to ? 1 : -1)
    const c = { x: mx + (-dy / len) * off, y: my + (dx / len) * off }
    return { m, d: `M ${a.x} ${a.y} Q ${c.x} ${c.y} ${b.x} ${b.y}`, color: KIND_COLOR[m.kind] ?? '#888' }
  })
  const channelMsgs = messages.filter(m => !m.to)
  return <svg className="commgraph" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Communication graph">
    <defs>{Object.entries(KIND_COLOR).map(([k, c]) => <marker key={k} id={`arr-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill={c} /></marker>)}</defs>
    {topos.flatMap(t => (t.channels as Channel[]).filter(c => c.kind === 'pair' || c.kind === 'report').map(c => { const [a, b] = c.members; const p = pos.get(a!), q = pos.get(b!); return p && q ? <line key={`${t.project_id}/${c.id}`} className={`topo ${c.kind}`} x1={p.x} y1={p.y} x2={q.x} y2={q.y}><title>{c.name}</title></line> : null }))}
    {hubs.map(c => { const h = hubPos.get(`${c.project_id}/${c.id}`)!; const n = channelMsgs.filter(m => m.channel_id === c.id && m.project_id === c.project_id).length; return <g key={`${c.project_id}/${c.id}`} className={`hub ${c.kind}`}>{c.members.map(m => { const p = pos.get(m); return p ? <line key={m} x1={h.x} y1={h.y} x2={p.x} y2={p.y} /> : null })}<rect x={h.x - 44} y={h.y - 10} width={88} height={20} rx={3} /><text x={h.x} y={h.y + 4} textAnchor="middle">{c.name.length > 14 ? c.name.slice(0, 13) + '…' : c.name}{n ? ` (${n})` : ''}</text><title>{c.name} ({c.kind}) · {c.project_id} · {n} channel message{n === 1 ? '' : 's'}</title></g> })}
    {arrows.map(({ m, d, color }) => <g key={m.id} className={`msg ${selected === m.id ? 'sel' : selected ? 'dim' : ''}`} onClick={() => onSelect(m.id)}><path d={d} fill="none" stroke="transparent" strokeWidth={10} /><path d={d} fill="none" stroke={color} strokeWidth={selected === m.id ? 2.4 : 1.2} markerEnd={`url(#arr-${m.kind})`} /><title>{m.kind}: {name(m.from)} → {name(m.to)} · {m.text.slice(0, 120)}</title></g>)}
    {actors.map(a => { const p = pos.get(a)!; const l = labelAt(p); const pid = projectOf(a); return <g key={a} className={`node ${a === 'human' ? 'human' : ''}`}><circle cx={p.x} cy={p.y} r={a === 'human' ? 9 : 7} fill={a === 'human' ? '#fff' : projectColor(pid)} />{a !== 'human' ? <a href={`#/persona/${a}`}><text x={l.x} y={l.y} textAnchor={l.anchor as never}>{name(a)}</text></a> : <text x={l.x} y={l.y} textAnchor={l.anchor as never}>{name(a)}</text>}{pid ? <text className="pid" x={l.x} y={l.y + 12} textAnchor={l.anchor as never}>{pid}</text> : null}</g> })}
  </svg>
}
