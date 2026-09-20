import React, { useEffect, useRef, useState } from 'react'
import { call } from './api.ts'
import { go, projectColor, useAsync, usePersisted } from './App.tsx'

type Any = Record<string, any>
interface Timeline { from: number; to: number; now: number; projects: Any[]; lanes: Any[]; meetings: Any[] }
const DAY = 86400_000

export interface CalendarScope { project_id?: string; run_id?: string }
/**
 * Calendar: one group per project, one thin line per run coloured by project, gates as squares (green/amber/red), meetings as
 * circles, housekeeping runs as ticks under their parent. With a `scope` it draws one project or one run instead of the
 * company, and fits its window around what that entity actually did rather than around today.
 */
export function Calendar({ tick, scope, heading = 'Calendar' }: { tick: number; scope?: CalendarScope; heading?: string | null }) {
  const [spanEdit, setSpanEdit] = useState<string | null>(null)
  // Window in ms; zoom keeps the point under the cursor fixed, pan moves the window.
  const [win, setWin] = useState<{ from: number; to: number }>(() => { const f = startOfDay(Date.now()) - 9 * DAY; return { from: f, to: f + 14 * DAY } })
  const from = win.from, to = win.to
  const days = (to - from) / DAY
  const zoom = (factor: number, anchor = 0.65) => setWin(w => { const span = Math.min(365 * DAY, Math.max(6 * 3600_000, (w.to - w.from) * factor)); const pivot = w.from + (w.to - w.from) * anchor; return { from: pivot - span * anchor, to: pivot + span * (1 - anchor) } })
  const pan = (fraction: number) => setWin(w => { const d = (w.to - w.from) * fraction; return { from: w.from + d, to: w.to + d } })
  const setSpan = (ms: number) => setWin(w => { const pivot = w.from + (w.to - w.from) * 0.65; return { from: pivot - ms * 0.65, to: pivot + ms * 0.35 } })
  // Fetch for a debounced copy of the window so dragging and wheel zooming do not fire a request per frame.
  const [qwin, setQwin] = useState(win)
  useEffect(() => { const h = setTimeout(() => setQwin(win), 120); return () => clearTimeout(h) }, [win.from, win.to])
  // Unscoped, the calendar shows the projects this Operator watches — the same toggle the Inbox uses, so the two
  // halves of Home never disagree about what "yours" means. A calendar already scoped to a project ignores it.
  const [all] = usePersisted('inbox.all', false)
  // Housekeeping ticks (reflections, question triage) are hidden by default: on the box they were 300 marks under 12 runs.
  const [showHk, setShowHk] = usePersisted('cal.housekeeping', false)
  const q = useAsync(() => call<Timeline>('timeline.list', { from: qwin.from, to: qwin.to, ...(scope?.project_id ? { project_id: scope.project_id } : {}), ...(scope?.run_id ? { run_id: scope.run_id } : {}), ...(all ? { all: true } : {}) }), [tick, qwin.from, qwin.to, scope?.project_id, scope?.run_id, all])
  // Drag to pan. A pointer that moves more than a few pixels becomes a drag and swallows the click that would otherwise open a mark.
  const svgRef = useRef<SVGSVGElement>(null)
  const drag = useRef<{ x0: number; from: number; to: number; moved: boolean } | null>(null)
  const [dragging, setDragging] = useState(false)
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => { if (e.button !== 0) return; drag.current = { x0: e.clientX, from: win.from, to: win.to, moved: false }; e.currentTarget.setPointerCapture(e.pointerId) }
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const g = drag.current; if (!g) return
    const dx = e.clientX - g.x0
    if (!g.moved && Math.abs(dx) < 4) return
    if (!g.moved) { g.moved = true; setDragging(true) }
    const r = e.currentTarget.getBoundingClientRect(); const ms = -(dx / r.width * W) / (W - LX - 10) * (g.to - g.from)
    setWin({ from: g.from + ms, to: g.to + ms })
  }
  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => { const g = drag.current; drag.current = null; if (g?.moved) { setDragging(false); setTimeout(() => { suppressClick.current = false }, 0); suppressClick.current = true }; e.currentTarget.releasePointerCapture?.(e.pointerId) }
  const suppressClick = useRef(false)
  // Wheel zooms around the cursor; a horizontal wheel or shift + wheel pans. React registers wheel listeners as passive, so
  // attach natively to be able to prevent page scroll. A scoped calendar sits inside a scrolling page and takes no wheel at
  // all: swallowing the page's scroll to zoom a strip the reader is scrolling past is worse than having no wheel zoom.
  useEffect(() => {
    const el = svgRef.current; if (!el || scope) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { pan((e.deltaX || e.deltaY) / 800); return }
      const fx = Math.max(0, Math.min(1, ((e.clientX - rect.left) / rect.width * W - LX) / (W - LX - 10)))
      zoom(e.deltaY > 0 ? 1.15 : 1 / 1.15, fx)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [scope])
  const d = q.data
  // A scoped calendar fits itself around its entity once, then leaves the window to the reader: a run that ran last month
  // would otherwise open on an empty fortnight around today.
  const fitted = useRef('')
  useEffect(() => {
    const key = `${scope?.project_id ?? ''}|${scope?.run_id ?? ''}`
    if (!scope || !d || fitted.current === key) return
    const marks = [...d.lanes.flatMap(l => [l.start as number, (l.end ?? d.now) as number, ...(l.housekeeping ?? []).map((h: Any) => h.at as number)]), ...d.meetings.map(m => m.at as number)]
    if (!marks.length) return
    fitted.current = key
    const lo = Math.min(...marks), hi = Math.max(...marks)
    const pad = Math.max(3600_000, (hi - lo) * 0.12)
    setWin({ from: lo - pad, to: hi + pad })
  }, [d, scope?.project_id, scope?.run_id])
  const W = 900, LX = 160, H0 = 46, LH = 44, PAD = 12
  const lanes = d?.lanes ?? []
  const hkTotal = lanes.reduce((n, l) => n + ((l.housekeeping as Any[] | undefined)?.length ?? 0), 0)
  const meetingsByLane = new Map<string, Any[]>()
  const loose: Any[] = []
  for (const m of d?.meetings ?? []) {
    // `lane_run_id` comes with the meeting; a lane filtered out of this view leaves the meeting loose.
    const lane = lanes.find(l => l.run_id === m.lane_run_id)
    if (lane) meetingsByLane.set(lane.run_id, [...(meetingsByLane.get(lane.run_id) ?? []), m]); else loose.push(m)
  }
  // One group per project (label written once), each of its runs on its own thin line; housekeeping runs sit as ticks on their parent.
  const groups: { project_id: string | null; lanes: Any[] }[] = []
  for (const l of lanes) { const g = groups.find(x => x.project_id === (l.project_id ?? null)); if (g) g.lanes.push(l); else groups.push({ project_id: l.project_id ?? null, lanes: [l] }) }
  const SUB = 30
  type Row = { kind: 'run'; lane: Any; y: number; first: boolean; group: { project_id: string | null; lanes: Any[] } } | { kind: 'meetings'; y: number }
  const rows: Row[] = []
  let cursor = H0
  for (const g of groups) {
    const h = Math.max(LH, g.lanes.length * SUB + 8)
    g.lanes.forEach((l, i) => rows.push({ kind: 'run', lane: l, y: cursor + (h - g.lanes.length * SUB) / 2 + i * SUB + SUB / 2, first: i === 0, group: g }))
    cursor += h
  }
  if (loose.length) { rows.push({ kind: 'meetings', y: cursor + LH / 2 }); cursor += LH }
  const height = cursor + PAD
  const x = (t: number) => LX + ((t - from) / (to - from)) * (W - LX - 10)
  const clampX = (t: number) => Math.max(LX, Math.min(W - 10, x(t)))
  const step = days > 120 ? 30 * DAY : days > 45 ? 7 * DAY : days > 3 ? DAY : days > 0.5 ? 6 * 3600_000 : 3600_000
  const ticks: number[] = []
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) ticks.push(t)
  // Two-row axis: the context row (month, or weekday + day when zoomed below a day) is written only when it changes;
  // the value row (day of month, or hour) is repeated at every tick and can therefore be set large.
  const ctxKey = (t: number) => { const dt = new Date(t); return step >= DAY ? `${dt.getFullYear()}-${dt.getMonth()}` : `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}` }
  const fmtCtx = (t: number) => { const dt = new Date(t); return step >= DAY ? dt.toLocaleDateString(undefined, { month: 'long', ...(dt.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) }) : dt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) }
  const fmtVal = (t: number) => { const dt = new Date(t); return step >= DAY ? String(dt.getDate()) : dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) }
  const axis = ticks.map((t, i) => ({ t, val: fmtVal(t), ctx: i === 0 || ctxKey(t) !== ctxKey(ticks[i - 1]) ? fmtCtx(t) : null }))
  const projectName = (id: string | null) => d?.projects.find(p => p.id === id)?.display_name ?? id ?? 'no project'
  return (
    <div className={`cal${scope ? ' scoped' : ''}`}>
      <div className="row between" style={{ marginBottom: 6 }}>
        <div className="row">{heading ? <h2>{heading}</h2> : null}</div>
        <div className="toolbar">
          <label className="small muted" style={{ display: 'flex', gap: 5, alignItems: 'center', marginRight: 6 }} title="Reflections and question triages, as ticks under the run they belong to"><input type="checkbox" style={{ width: 'auto', margin: 0 }} checked={showHk} onChange={e => setShowHk(e.target.checked)} />housekeeping{hkTotal ? ` (${hkTotal})` : ''}</label>
          <button className="quiet" onClick={() => { const f = startOfDay(Date.now()) - (to - from) * 0.65; setWin({ from: f, to: f + (to - from) }) }}>Today</button>
          <span className="sep" />
          <button className="iconbtn" onClick={() => zoom(2)} title="Zoom out">−</button>
          <input className="spaninput" aria-label="Visible range in days" value={spanEdit ?? fmtSpan(days)} onFocus={() => setSpanEdit(fmtSpan(days))} onChange={e => setSpanEdit(e.target.value)} onBlur={() => { const v = parseFloat(spanEdit ?? ''); if (v > 0) setSpan(Math.min(365, Math.max(0.25, v)) * DAY); setSpanEdit(null) }} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} /><span className="small muted">days</span>
          <button className="iconbtn" onClick={() => zoom(0.5)} title="Zoom in (or wheel over the calendar)">+</button>
          <span className="sep" />
          <button onClick={() => go('meeting/new', { at: String(Date.now()), ...(scope?.project_id ? { project: scope.project_id } : {}), ...(scope?.run_id ? { run: scope.run_id } : {}) })}>Schedule a meeting</button>
        </div>
      </div>
      <div className="calwrap">
      <button className="iconbtn" onClick={() => pan(-0.5)} title="Earlier" aria-label="Earlier">‹</button>
      <svg viewBox={`0 0 ${W} ${height}`} role="img" aria-label="Runs and gates over time" ref={svgRef} className={dragging ? 'dragging' : undefined} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onClickCapture={e => { if (suppressClick.current) { e.stopPropagation(); e.preventDefault() } }} style={{ touchAction: 'none' }}>
        <g className="grid axis">
          {axis.map(a => <g key={a.t}><line x1={x(a.t)} y1={H0 - 6} x2={x(a.t)} y2={height - PAD} />{a.ctx ? <text className="ctx" x={x(a.t) + 3} y={13}>{a.ctx}</text> : null}<text className="val" x={x(a.t) + 3} y={H0 - 10}>{a.val}</text></g>)}
          {d ? <line className="today" x1={x(d.now)} y1={H0 - 6} x2={x(d.now)} y2={height - PAD} /> : null}
        </g>
        {rows.map(r => {
          const y = r.y
          if (r.kind === 'meetings') return <g key="loose"><text className="lanelabel" x={8} y={y + 4}>meetings</text>{loose.map(m => <MeetingMark key={m.meeting_id} m={m} cx={clampX(m.at)} cy={y} color={projectColor(m.project_id)} />)}</g>
          const l = r.lane
          const color = projectColor(l.project_id)
          const end = l.end ?? d!.now
          const groupTop = r.y - SUB / 2 - (r.group.lanes.length > 1 ? 0 : (LH - SUB) / 2)
          return (
            <g key={l.run_id}>
              {r.first ? <GroupLabel name={projectName(l.project_id)} runs={r.group.lanes.length} color={color} y={groupTop} height={Math.max(LH, r.group.lanes.length * SUB + 8)} width={LX - 16} /> : null}
              <text className="lanelabel p" x={Math.min(clampX(l.start) + 2, W - 120)} y={y - 7} style={{ fontSize: 10, pointerEvents: 'none' }}>{l.process_id}{showHk && l.housekeeping?.length ? ` · ${l.housekeeping.length} housekeeping` : ''}</text>
              <line className="run" x1={clampX(l.start)} y1={y} x2={clampX(end)} y2={y} stroke={color} strokeDasharray={l.end ? undefined : l.state === 'running' || l.state === 'executing' ? undefined : '2 3'} onClick={() => go(`run/${l.run_id}`)} style={{ cursor: 'pointer' }}><title>{l.process_id} · {l.state} · {l.current_stage_id ?? 'completed'}</title></line>
              {l.gates.map((g: Any) => <g key={g.proposal_id} className={`gate ${g.status === 'pending' ? 'pending' : ['approved', 'amended', 'auto_approved'].includes(g.status) ? 'approved' : g.status === 'withdrawn' ? 'withdrawn' : 'rejected'}`} onClick={() => go(`proposal/${g.proposal_id}`)}><rect x={clampX(g.decided_at ?? g.at) - 7} y={y - 7} width={14} height={14} rx={2} /><title>{g.stage_id} · {g.gate_type} · {g.status}</title></g>)}
              {(showHk ? (l.housekeeping ?? []) : []).map((h: Any) => <g key={h.run_id} className={`housekeeping ${h.state}`} onClick={() => go(`run/${h.run_id}`)} style={{ cursor: 'pointer' }}><line x1={clampX(h.at)} y1={y + 5} x2={clampX(h.at)} y2={y + 10} stroke={color} strokeWidth={h.state === 'failed' ? 2.5 : 1.5} opacity={h.state === 'completed' ? 0.45 : 0.9} /><title>{h.process_id} · {h.state} (housekeeping of {l.process_id})</title></g>)}
              {(meetingsByLane.get(l.run_id) ?? []).map((m: Any) => <MeetingMark key={m.meeting_id} m={m} cx={clampX(m.at)} cy={y} color={color} />)}
            </g>
          )
        })}
        {rows.length === 0 ? <text x={LX} y={H0 + 16} className="lanelabel" style={{ fill: 'var(--ink-3)', pointerEvents: 'none' }}>{scope ? 'Nothing here yet.' : 'No runs in this window. Start one from Projects, or schedule a meeting with the button above.'}</text> : null}
      </svg>
      <button className="iconbtn" onClick={() => pan(0.5)} title="Later" aria-label="Later">›</button>
      </div>
      <div className="legend"><span><i style={{ background: 'var(--ok)' }} />gate approved</span><span><i style={{ background: 'var(--warn)' }} />gate waiting</span><span><i style={{ background: 'var(--bad)' }} />gate rejected</span><span><i style={{ borderRadius: '50%', border: '2px solid var(--ink-2)', width: 8, height: 8 }} />meeting</span>{showHk ? <span><i style={{ width: 2, height: 8, background: 'var(--ink-2)', borderRadius: 0 }} />housekeeping</span> : null}<span>click a line to open it · drag to move{scope ? '' : ' · wheel to zoom'}</span></div>
    </div>
  )
}

function MeetingMark({ m, cx, cy, color }: { m: Any; cx: number; cy: number; color: string }) {
  return <g className={`meeting ${m.status}`} onClick={() => go(`meeting/${m.meeting_id}`)}><circle cx={cx} cy={cy - 14} r={7} stroke={color} /><title>{m.title} · {m.purpose} · {m.status}</title></g>
}
/** One label per project group: colour bar spanning the group's runs, the name, the run count. */
function GroupLabel({ name, runs, color, y, height, width }: { name: string; runs: number; color: string; y: number; height: number; width: number }) {
  const lines = wrap(name, Math.max(6, Math.floor((width - 14) / 7.4)), 2)
  const mid = y + height / 2
  const two = lines.length > 1
  return (
    <g className="lanelabel">
      <rect x={8} y={y + 4} width={4} height={Math.max(14, height - 8)} fill={color} rx={1} />
      {lines.map((ln, i) => <text key={i} className="name" x={18} y={two ? mid - 6 + i * 15 : mid + 1}>{ln}</text>)}
      {runs > 1 ? <text className="p" x={18} y={two ? mid + 22 : mid + 15}>{runs} runs</text> : null}
      <title>{name} · {runs} run{runs === 1 ? '' : 's'}</title>
    </g>
  )
}
function wrap(s: string, perLine: number, maxLines: number): string[] {
  const out: string[] = []
  let cur = ''
  for (const w of s.split(/\s+/).filter(Boolean)) {
    if (!cur) cur = w
    else if ((cur + ' ' + w).length <= perLine) cur += ' ' + w
    else { out.push(cur); cur = w }
    if (out.length === maxLines) break
  }
  if (out.length < maxLines && cur) out.push(cur)
  else if (out.length === maxLines && cur !== out[maxLines - 1]) out[maxLines - 1] = trunc(out[maxLines - 1] + ' ' + cur, perLine)
  return out.map(l => trunc(l, perLine))
}
function fmtSpan(days: number): string { return days >= 1 ? String(Math.round(days * 10) / 10) : String(Math.round(days * 100) / 100) }
function startOfDay(t: number): number { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
function trunc(s: string, n: number): string { return s.length > n ? s.slice(0, n - 1) + '…' : s }
