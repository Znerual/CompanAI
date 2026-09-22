import { useMemo, useState } from 'react'
import { call, fmtTime } from './api.ts'
import { projectColor, useAsync, usePersisted } from './App.tsx'
import { Clip, none, plain, plural, rel } from './ui.tsx'

type Any = Record<string, any>
type Channel = { id: string; name: string; kind: string; members: string[]; purpose?: string }

const KIND_COLOR: Record<string, string> = { info: '#8a94a6', finding: '#2c5282', request: '#b7791f', answer: '#2f7d4f', handoff: '#7b4ea3' }
const KINDS = ['finding', 'request', 'answer', 'handoff', 'info'] as const
const WINDOWS: { id: string; label: string; ms: number | null }[] = [{ id: '24h', label: '24 h', ms: 86400_000 }, { id: '7d', label: '7 d', ms: 7 * 86400_000 }, { id: 'all', label: 'All', ms: null }]

/**
 * Communication: personas as nodes, the project topology as grey structure (pairs and report lines as lines, groups
 * and broadcasts as hubs), messages as arrows. The filters sit in a panel on the left, each option with its count;
 * the graph draws one arrow per pair of personas, its width the number of messages, its colour the kind most of
 * them are — one arrow per message only while there are few. Clicking an arrow lists its messages on the right,
 * clicking a persona keeps only the arrows that touch it.
 */
export function Communication({ tick, query }: { tick: number; query: Record<string, string> }) {
  const [project, setProject] = useState<string>(query.project ?? '')
  const [runId, setRunId] = useState<string>(query.run ?? '')
  const [stage, setStage] = useState<string>(query.stage ?? '')
  const [win, setWin] = usePersisted('comm.window', '7d')
  // `info` is bookkeeping between personas (seen, noted): 200 of 600 messages on the box, and never the one somebody looks for.
  const [kinds, setKinds] = usePersisted<Record<string, boolean>>('comm.kinds', { info: false, finding: true, request: true, answer: true, handoff: true })
  const [channelKinds, setChannelKinds] = usePersisted<Record<string, boolean>>('comm.channels', { pair: true, report: true, hub: false })
  // Draw: one arrow per pair, or one per message. Until the operator picks, the page decides from the count: few
  // messages read best one by one, hundreds only as bundles.
  const [draw, setDraw] = usePersisted<'auto' | 'pair' | 'message'>('comm.draw', 'auto')
  const [fade, setFade] = usePersisted('comm.fade', true)
  const [who, setWho] = useState<string>(query.who ?? '')
  const [pair, setPair] = useState<string | null>(null)
  const [openMsg, setOpenMsg] = useState<string | null>(null)
  const projects = useAsync(() => call<Any[]>('projects.list'), [tick])
  const personas = useAsync(() => call<Any[]>('personas.list'), [tick])
  const topologies = useAsync(() => call<Any[]>('collab.topologies_all'), [tick])
  const runs = useAsync(() => project ? call<Any[]>('runs.list', { project_id: project, limit: 200, housekeeping: false, brief: true }) : Promise.resolve([] as Any[]), [project, tick])
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const scopeArgs = { ...(project ? { project_id: project } : {}), ...(runId ? { run_id: runId } : {}), ...(stage ? { stage_id: stage } : {}), text_chars: 200 }
  const msgs = useAsync(() => call<Any[]>('collab.messages_all', { ...scopeArgs, limit: 1000 }), [project, runId, stage, tick])
  // The newest thousand is one project's chatter on a busy box; the picked persona's own messages come in a second
  // query so its list is complete even when none of them made the thousand.
  const whoMsgs = useAsync(() => who ? call<Any[]>('collab.messages_all', { ...scopeArgs, actor: who, limit: 1000 }) : Promise.resolve([] as Any[]), [who, project, runId, stage, tick])
  const name = (a: string) => a === 'human' ? 'You' : personas.data?.find(p => p.id === a)?.display_name ?? a.split(':')[0]
  const projectOf = (a: string) => a === 'human' ? null : (a.split(':')[1] ?? null)
  const since = WINDOWS.find(w => w.id === win)?.ms
  // A message sent on a channel, not to a person, has no `to`. On a two-member channel (a pair, a report line) the
  // other member is the addressee all the same; without this the report traffic drew as a dashed line and nowhere else.
  const channelOf = useMemo(() => { const map = new Map<string, Channel>(); for (const t of topologies.data ?? []) for (const c of t.channels as Channel[]) map.set(`${t.project_id}/${c.id}`, c); return map }, [topologies.data])
  const merged = useMemo(() => { const seen = new Set<string>(); return [...(msgs.data ?? []), ...(whoMsgs.data ?? [])].filter(m => !seen.has(m.id) && seen.add(m.id)) }, [msgs.data, whoMsgs.data])
  const all = useMemo(() => merged.map(m => { if (m.to) return m; const c = channelOf.get(`${m.project_id}/${m.channel_id}`); const other = c && c.members.length === 2 ? c.members.find(x => x !== m.from) : undefined; return other ? { ...m, to: other, to_implied: true, channel_name: c!.name } : { ...m, channel_name: c?.name } }), [merged, channelOf])
  const inWindow = useMemo(() => all.filter(m => !since || m.created_at >= Date.now() - since), [all, since])
  const byKind = useMemo(() => Object.fromEntries(KINDS.map(k => [k, inWindow.filter(m => m.kind === k).length])), [inWindow])
  const kindOk = inWindow.filter(m => kinds[m.kind] !== false)
  // A channel message reaches every member; a persona that only listens on a group is still touched by it.
  const touches = (m: Any, a: string) => m.from === a || m.to === a || (!m.to && (channelOf.get(`${m.project_id}/${m.channel_id}`)?.members.includes(a) ?? false))
  const list = who ? kindOk.filter(m => touches(m, who)) : kindOk
  const stages = useMemo(() => [...new Set(all.map(m => m.stage_id).filter(Boolean))] as string[], [all])
  const topos = (topologies.data ?? []).filter(t => !project || t.project_id === project)
  // Nodes: every persona of the selected projects' topologies, plus senders and recipients of shown messages, plus the human.
  const actors = useMemo(() => {
    const set = new Set<string>()
    for (const t of topos) for (const c of t.channels as Channel[]) for (const m of c.members) set.add(m)
    for (const m of kindOk) { set.add(m.from); if (m.to) set.add(m.to) }
    if (!project) for (const p of personas.data ?? []) set.add(p.id)
    return [...set].sort((a, b) => (projectOf(a) ?? '').localeCompare(projectOf(b) ?? '') || a.localeCompare(b))
  }, [topos, kindOk, personas.data, project])
  const active = useMemo(() => { const s = new Set<string>(); for (const m of list) { s.add(m.from); if (m.to) s.add(m.to) } return s }, [list])
  // Pairs: one arrow per (from → to), counted, coloured by its commonest kind.
  const pairs = useMemo(() => {
    type Agg = { from: string; to: string; n: number; kinds: Record<string, number>; last: number; messages: Any[] }
    const map = new Map<string, Agg>()
    for (const m of list) {
      if (!m.to) continue
      const key = `${m.from}→${m.to}`
      const p: Agg = map.get(key) ?? { from: m.from, to: m.to, n: 0, kinds: {} as Record<string, number>, last: 0, messages: [] as Any[] }
      p.n++; p.kinds[m.kind] = (p.kinds[m.kind] ?? 0) + 1; p.last = Math.max(p.last, m.created_at); p.messages.push(m)
      map.set(key, p)
    }
    return [...map.entries()].map(([key, p]) => ({ key, ...p, kind: Object.entries(p.kinds).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'info' }))
  }, [list])
  const perMessage = draw === 'message' || (draw === 'auto' && list.length <= 80)
  const selectedPair = pair ? pairs.find(p => p.key === pair) ?? null : null
  const channelMsgs = list.filter(m => !m.to)
  const shown = selectedPair ? [...selectedPair.messages].sort((a, b) => b.created_at - a.created_at) : who ? [...list].sort((a, b) => b.created_at - a.created_at) : [...list].sort((a, b) => b.created_at - a.created_at).slice(0, 40)
  const reset = () => { setProject(''); setRunId(''); setStage(''); setWho(''); setPair(null); setWin('7d'); setDraw('auto'); setKinds({ info: false, finding: true, request: true, answer: true, handoff: true }) }
  const runLabel = (r: Any) => `${processes.data?.find(p => p.id === r.process_id)?.display_name ?? r.process_id} · ${String(r.state).replace(/_/g, ' ')} · ${rel(r.created_at)}`
  return <div className="comm">
    <div className="comm3">
      <aside className="commfilters">
        <div className="row between" style={{ marginTop: 2 }}><h2>Communication</h2><a className="small" onClick={reset}>Reset</a></div>
        <div className="muted">Showing <b style={{ color: 'var(--ink)' }}>{list.length}</b> of {all.length} messages · {actors.length} personas{selectedPair ? <> · <a onClick={() => setPair(null)}>clear the arrow</a></> : null}</div>
        <div>
          <div className="lbl">WHEN</div>
          <div className="seg">{WINDOWS.map(w => <button key={w.id} className={win === w.id ? 'on' : ''} onClick={() => { setWin(w.id); setPair(null) }}>{w.label}</button>)}</div>
          <Histogram messages={kindOk} since={since ?? null} />
        </div>
        <div>
          <div className="lbl">SCOPE</div>
          <select value={project} onChange={e => { setProject(e.target.value); setRunId(''); setStage(''); setPair(null) }}><option value="">All projects</option>{(projects.data ?? []).map(p => <option key={p.id} value={p.id}>{p.display_name}</option>)}</select>
          {project ? <select value={runId} onChange={e => { setRunId(e.target.value); setStage(''); setPair(null) }}><option value="">All runs</option>{(runs.data ?? []).filter(r => !r.housekeeping).map(r => <option key={r.id} value={r.id}>{runLabel(r)}</option>)}</select> : null}
          {project ? <select value={stage} onChange={e => { setStage(e.target.value); setPair(null) }}><option value="">All stages</option>{stages.map(s => <option key={s} value={s}>{s}</option>)}</select> : null}
        </div>
        <div>
          <div className="lbl">KIND</div>
          <div className="chips">{KINDS.map(k => <button key={k} className={kinds[k] !== false ? 'on' : ''} style={{ color: kinds[k] !== false ? KIND_COLOR[k] : undefined, borderColor: kinds[k] !== false ? KIND_COLOR[k] : undefined, background: kinds[k] !== false ? '#fff' : undefined }} onClick={() => { setKinds({ ...kinds, [k]: kinds[k] === false }); setPair(null) }}>{k} <span className="faint">{byKind[k]}</span></button>)}</div>
        </div>
        <div>
          <div className="lbl">WHO</div>
          {who ? <div className="who"><span className="swatch" style={{ background: who === 'human' ? '#fff' : projectColor(projectOf(who)), border: who === 'human' ? '1px solid var(--ink)' : undefined, margin: 0 }} />{name(who)}<a onClick={() => { setWho(''); setPair(null) }} title="Clear">×</a></div>
            : <select value="" onChange={e => { setWho(e.target.value); setPair(null) }}><option value="">Pick a persona, or click a node</option>{actors.map(a => <option key={a} value={a}>{name(a)}{projectOf(a) ? ` · ${projectOf(a)}` : ''}</option>)}</select>}
          <label className="ck"><input type="checkbox" checked={fade} onChange={e => setFade(e.target.checked)} /> fade personas with no shown message</label>
        </div>
        <div>
          <div className="lbl">CHANNELS DRAWN</div>
          <label className="ck"><input type="checkbox" checked={channelKinds.pair !== false} onChange={e => setChannelKinds({ ...channelKinds, pair: e.target.checked })} /> pairs <span className="faint">solid</span></label>
          <label className="ck"><input type="checkbox" checked={channelKinds.report !== false} onChange={e => setChannelKinds({ ...channelKinds, report: e.target.checked })} /> report lines <span className="faint">dashed</span></label>
          <label className="ck"><input type="checkbox" checked={channelKinds.hub === true} onChange={e => setChannelKinds({ ...channelKinds, hub: e.target.checked })} /> groups, all hands <span className="faint">boxes{channelMsgs.length ? ` · ${channelMsgs.length} channel messages` : ''}</span></label>
        </div>
        <div style={{ marginTop: 'auto' }}>
          <div className="lbl">DRAW {draw === 'auto' ? <span className="faint">chosen by count</span> : <a className="faint" onClick={() => setDraw('auto')} title="Let the page choose: one arrow per message up to 80, bundles above">auto</a>}</div>
          <label className="ck"><input type="radio" name="draw" checked={!perMessage} onChange={() => setDraw('pair')} /> one arrow per pair, width = messages</label>
          <label className="ck" title={list.length > 300 ? `${list.length} arrows: slow to draw, dense to read; narrow the window or kinds` : undefined}><input type="radio" name="draw" checked={perMessage} onChange={() => setDraw('message')} /> one arrow per message{list.length > 300 ? <span className="faint"> ({list.length}, dense)</span> : null}</label>
        </div>
      </aside>
      <section className="commmain">
        {topologies.data && !topos.length ? <p className="small muted">No message topology yet{project ? ` for ${project}` : ''}: a project gets its channels with its first persona (default) or when project-start decides them.</p> : null}
        <CommGraph actors={actors} topos={topos} pairs={pairs} messages={perMessage ? list : null} channelMsgs={channelMsgs} channelKinds={channelKinds} name={name} projectOf={projectOf} active={active} fade={fade} who={who} onWho={a => { setWho(who === a ? '' : a); setPair(null) }} selected={pair} onSelect={k => { setPair(pair === k ? null : k); setOpenMsg(null) }} />
        <div className="legend-inline">{KINDS.filter(k => k !== 'info').map(k => <span key={k}><i style={{ background: KIND_COLOR[k] }} />{k}</span>)}<span><i style={{ background: 'var(--rule)', height: 1 }} />topology</span><span>width = messages in the window · click an arrow to list them · click a persona to keep only its arrows</span></div>
      </section>
      <aside className="commlist">
        <div className="commlist-h">
          {selectedPair ? <><div className="t">{name(selectedPair.from)} → {name(selectedPair.to)} <span className="muted" style={{ fontWeight: 400 }}>{plural(selectedPair.n, 'message')}</span></div><div className="small muted">{Object.entries(selectedPair.kinds).map(([k, n]) => `${n} ${k}`).join(' · ')} · newest first</div></>
            : who ? <><div className="t">{name(who)} <span className="muted" style={{ fontWeight: 400 }}>{plural(list.length, 'message')}</span></div><div className="small muted">sent or received in the window · newest first</div></>
            : <><div className="t">Newest messages <span className="muted" style={{ fontWeight: 400 }}>{Math.min(40, list.length)} of {list.length}</span></div><div className="small muted">click an arrow or a persona to narrow</div></>}
        </div>
        <div style={{ overflow: 'auto', minHeight: 0, flex: '1 1 auto' }}>
          {shown.length ? shown.map(m => <MessageRow key={m.id} m={m} name={name} open={openMsg === m.id} onOpen={() => setOpenMsg(openMsg === m.id ? null : m.id)} thread={list.filter(x => x.id === m.in_reply_to || x.in_reply_to === m.id)} onPick={setOpenMsg} />)
            : who && whoMsgs.loading ? <div className="small muted" style={{ padding: '10px 0' }}>Loading {name(who)}'s messages…</div>
            : who ? <div className="small muted" style={{ padding: '10px 0' }}>{name(who)} sent and received {(whoMsgs.data ?? []).length ? `${plural((whoMsgs.data ?? []).length, 'message')} in this scope, none in the ${WINDOWS.find(w => w.id === win)?.label ?? ''} window with the kinds ticked` : 'no message in this scope yet'}. Its dashed and solid lines are the topology: channels it may use, drawn whether or not a message went through.</div>
            : <div className="small muted" style={{ padding: '10px 0' }}>{all.length ? 'No message matches the filters.' : 'No messages yet. Agents message each other from inside their steps; every message and delivery is audited.'}</div>}
        </div>
      </aside>
    </div>
  </div>
}

/** One message in the list: kind, time, where; the text on click, with the thread it sits in. */
function MessageRow({ m, name, open, onOpen, thread, onPick }: { m: Any; name: (a: string) => string; open: boolean; onOpen: () => void; thread: Any[]; onPick: (id: string) => void }) {
  // The list carries the first 200 characters; the whole text comes when the row is opened.
  const full = useAsync(() => open && m.text_cut ? call<Any>('collab.message', { id: m.id }).then(x => String(x.message.text)) : Promise.resolve(undefined), [open, m.id])
  const text = full.data ?? m.text
  return <div className={`msgrow ${open ? 'open' : ''}`} onClick={onOpen}>
    <div className="m"><span><span style={{ color: KIND_COLOR[m.kind] }}>{m.kind}</span> · {name(m.from)} → {m.to ? name(m.to) : m.channel_name ?? 'channel'}{m.to_implied ? <span className="faint" title={`sent on the channel "${m.channel_name}", not addressed`}> via {m.channel_name}</span> : null} · {rel(m.created_at)}</span>{m.run_id ? <a href={`#/run/${m.run_id}`} onClick={e => e.stopPropagation()}>{m.stage_id ?? 'run'}</a> : null}</div>
    {open ? <div className="txt">{text}{m.text_cut && full.data === undefined ? <span className="faint"> … loading the rest</span> : null}</div> : <div className="t"><Clip text={m.text} /></div>}
    {open ? <div className="small faint" style={{ marginTop: 6 }}>{fmtTime(m.created_at)}{m.artefact_ids?.length ? <> · artefacts: {m.artefact_ids.map((a: string, i: number) => <span key={a}>{i ? ', ' : ''}<a href={`#/artefact/${a}`} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}>{a}</a></span>)}</> : null} · seen by {(m.read_by ?? []).filter((x: string) => x !== m.from).map(name).join(', ') || 'nobody yet'} · <a href={`#/message/${m.id}?project=${encodeURIComponent(m.project_id)}`} onClick={e => e.stopPropagation()}>open</a></div> : null}
    {open && thread.length ? <div style={{ marginTop: 8 }}><div className="small muted">Thread</div>{thread.map(x => <div key={x.id} className="small" style={{ padding: '4px 0', borderTop: '1px solid var(--rule-2)', cursor: 'pointer' }} onClick={e => { e.stopPropagation(); onPick(x.id) }}><span style={{ color: KIND_COLOR[x.kind] }}>{x.kind}</span> {name(x.from)}: {plain(x.text).slice(0, 160)}</div>)}</div> : null}
  </div>
}

/** Message volume over the window, one bar per bucket, so a quiet day is seen before the graph is read. */
function Histogram({ messages, since }: { messages: Any[]; since: number | null }) {
  const now = Date.now()
  const lo = since ? now - since : Math.min(now - 86400_000, ...messages.map(m => m.created_at))
  const n = 24
  const step = (now - lo) / n || 1
  const bins = new Array<number>(n).fill(0)
  for (const m of messages) { const i = Math.min(n - 1, Math.max(0, Math.floor((m.created_at - lo) / step))); bins[i]!++ }
  const max = Math.max(1, ...bins)
  const fmt = (t: number) => since && since <= 86400_000 ? new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  return <div style={{ marginTop: 6 }}>
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: 24 }} title={`${messages.length} messages in the window`}>{bins.map((b, i) => <div key={i} style={{ flex: 1, height: `${Math.max(b ? 8 : 3, (b / max) * 100)}%`, background: b ? 'var(--accent)' : 'var(--rule)', opacity: b ? 0.35 + 0.65 * (b / max) : 1 }} />)}</div>
    <div className="faint" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5 }}><span>{fmt(lo)}</span><span>now</span></div>
  </div>
}

type Pair = { key: string; from: string; to: string; n: number; kind: string; last: number }
function CommGraph({ actors, topos, pairs, messages, channelMsgs, channelKinds, name, projectOf, active, fade, who, onWho, selected, onSelect }: { actors: string[]; topos: Any[]; pairs: Pair[]; messages: Any[] | null; channelMsgs: Any[]; channelKinds: Record<string, boolean>; name: (a: string) => string; projectOf: (a: string) => string | null; active: Set<string>; fade: boolean; who: string; onWho: (a: string) => void; selected: string | null; onSelect: (key: string) => void }) {
  const W = 1000, H = Math.max(480, 220 + actors.length * 26), cx = W / 2, cy = H / 2, RX = W / 2 - 200, RY = H / 2 - 50
  const pos = new Map(actors.map((a, i) => { const ang = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, actors.length); return [a, { x: cx + RX * Math.cos(ang), y: cy + RY * Math.sin(ang), cos: Math.cos(ang), sin: Math.sin(ang) }] as const }))
  const hubs = channelKinds.hub ? topos.flatMap(t => (t.channels as Channel[]).filter(c => c.kind === 'group' || c.kind === 'broadcast').map(c => ({ ...c, project_id: t.project_id as string }))) : []
  const hubPos = new Map(hubs.map((c, i) => { const n = hubs.length; const r = Math.min(RX, RY) * 0.42; const ang = Math.PI / 6 + (2 * Math.PI * i) / Math.max(1, n); return [`${c.project_id}/${c.id}`, n === 1 ? { x: cx, y: cy } : { x: cx + r * Math.cos(ang), y: cy + r * Math.sin(ang) }] as const }))
  const labelAt = (p: { x: number; y: number; cos: number; sin: number }) => p.cos > 0.35 ? { x: p.x + 12, y: p.y + 4, anchor: 'start' } : p.cos < -0.35 ? { x: p.x - 12, y: p.y + 4, anchor: 'end' } : { x: p.x, y: p.y + (p.sin < 0 ? -14 : 22), anchor: 'middle' }
  const curve = (a: { x: number; y: number }, b: { x: number; y: number }, off: number) => { const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1; const c = { x: mx + (-dy / len) * off, y: my + (dx / len) * off }; return `M ${a.x} ${a.y} Q ${c.x} ${c.y} ${b.x} ${b.y}` }
  const maxN = Math.max(1, ...pairs.map(p => p.n))
  // Bundled: one path per direction, bowed to one side so A→B and B→A do not overlap.
  const bundled = pairs.filter(p => pos.has(p.from) && pos.has(p.to)).map(p => ({ p, d: curve(pos.get(p.from)!, pos.get(p.to)!, 18 * (p.from < p.to ? 1 : -1)), w: 1.5 + 6 * Math.sqrt(p.n / maxN), color: KIND_COLOR[p.kind] ?? '#888' }))
  // Per message: fanned out per pair, as before.
  // Per message: fanned out per pair inside a band of at most 240 px, so a pair with 500 messages stays on the canvas.
  const drawn = (messages ?? []).filter(m => m.to && pos.has(m.from) && pos.has(m.to))
  const perPair = new Map<string, number>(); for (const m of drawn) { const k = [m.from, m.to].sort().join('|'); perPair.set(k, (perPair.get(k) ?? 0) + 1) }
  const pairIndex = new Map<string, number>()
  const single = drawn.map(m => { const key = [m.from, m.to].sort().join('|'); const n = pairIndex.get(key) ?? 0; pairIndex.set(key, n + 1); const total = perPair.get(key)!; const step = Math.min(14, 240 / Math.max(1, total)); const off = (n - (total - 1) / 2) * step + (m.from < m.to ? 8 : -8); return { m, d: curve(pos.get(m.from)!, pos.get(m.to)!, off), color: KIND_COLOR[m.kind] ?? '#888', key: `${m.from}→${m.to}` } })
  const dimmed = (key: string, from: string, to: string) => (selected && selected !== key) || (who && from !== who && to !== who)
  return <svg className="commgraph" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Communication graph">
    <defs>{Object.entries(KIND_COLOR).map(([k, c]) => <marker key={k} id={`arr-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill={c} /></marker>)}</defs>
    {topos.flatMap(t => (t.channels as Channel[]).filter(c => (c.kind === 'pair' && channelKinds.pair !== false) || (c.kind === 'report' && channelKinds.report !== false)).map(c => { const [a, b] = c.members; const p = pos.get(a!), q = pos.get(b!); return p && q ? <line key={`${t.project_id}/${c.id}`} className={`topo ${c.kind}`} x1={p.x} y1={p.y} x2={q.x} y2={q.y}><title>{c.name}</title></line> : null }))}
    {hubs.map(c => { const h = hubPos.get(`${c.project_id}/${c.id}`)!; const n = channelMsgs.filter(m => m.channel_id === c.id && m.project_id === c.project_id).length; return <g key={`${c.project_id}/${c.id}`} className={`hub ${c.kind}`}>{c.members.map(m => { const p = pos.get(m); return p ? <line key={m} x1={h.x} y1={h.y} x2={p.x} y2={p.y} /> : null })}<rect x={h.x - 44} y={h.y - 10} width={88} height={20} rx={3} /><text x={h.x} y={h.y + 4} textAnchor="middle">{c.name.length > 14 ? c.name.slice(0, 13) + '…' : c.name}{n ? ` (${n})` : ''}</text><title>{c.name} ({c.kind}) · {c.project_id} · {n} channel message{n === 1 ? '' : 's'}</title></g> })}
    {messages ? single.map(({ m, d, color, key }) => <g key={m.id} className={`pair ${selected === key ? 'sel' : dimmed(key, m.from, m.to) ? 'dim' : ''}`} onClick={() => onSelect(key)}><path d={d} fill="none" stroke="transparent" strokeWidth={10} /><path className="line" d={d} fill="none" stroke={color} strokeWidth={1.4} markerEnd={`url(#arr-${m.kind})`} /><title>{m.kind}: {name(m.from)} → {name(m.to)} · {plain(m.text).slice(0, 120)}</title></g>)
      : bundled.map(({ p, d, w, color }) => <g key={p.key} className={`pair ${selected === p.key ? 'sel' : dimmed(p.key, p.from, p.to) ? 'dim' : ''}`} onClick={() => onSelect(p.key)}><path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(12, w + 8)} /><path className="line" d={d} fill="none" stroke={color} strokeWidth={selected === p.key ? w + 1.5 : w} markerEnd={`url(#arr-${p.kind})`} /><title>{name(p.from)} → {name(p.to)} · {plural(p.n, 'message')}, mostly {p.kind} · last {rel(p.last)}</title></g>)}
    {actors.map(a => { const p = pos.get(a)!; const l = labelAt(p); const pid = projectOf(a); const quiet = fade && !active.has(a) && a !== who; return <g key={a} className={`node ${a === 'human' ? 'human' : ''} ${quiet ? 'quiet' : ''} ${who === a ? 'picked' : ''}`} onClick={() => onWho(a)}><circle cx={p.x} cy={p.y} r={who === a ? 10 : a === 'human' ? 9 : 7} fill={a === 'human' ? '#fff' : projectColor(pid)} /><text x={l.x} y={l.y} textAnchor={l.anchor as never} style={{ cursor: 'pointer' }}>{name(a)}</text>{pid ? <text className="pid" x={l.x} y={l.y + 12} textAnchor={l.anchor as never}>{pid}</text> : null}<title>{name(a)}{pid ? ` · ${pid}` : ''} · click to keep only its messages</title></g> })}
    {actors.length === 0 ? <text x={cx} y={cy} textAnchor="middle" className="pid">{none ? 'Nobody to draw yet.' : ''}</text> : null}
  </svg>
}
