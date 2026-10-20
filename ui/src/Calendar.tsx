import React, { useEffect, useId, useRef, useState } from 'react'
import { call } from './api.ts'
import { go, projectColor, useAsync, usePersisted } from './App.tsx'

type Any = Record<string, any>
interface Timeline { from: number; to: number; now: number; projects: Any[]; lanes: Any[]; meetings: Any[]; scheduled?: Any[] }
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
  // How far the rows are scrolled under the fixed axis, in user units. The company calendar has more projects than fit a
  // screen, so the rows pan vertically inside their own viewport instead of making the page grow.
  const [scrollY, setScrollY] = useState(0)
  // Drag to pan in both directions. A pointer that moves more than a few pixels becomes a drag and swallows the click that
  // would otherwise open a mark. The pointer is captured only once it is a drag: capturing on pointerdown retargets the
  // click to the <svg>, and the gates and meetings under the cursor then never see it.
  const svgRef = useRef<SVGSVGElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x0: number; y0: number; from: number; to: number; sy: number; moved: boolean; id: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => { if (e.button !== 0) return; drag.current = { x0: e.clientX, y0: e.clientY, from: win.from, to: win.to, sy: scrollY, moved: false, id: e.pointerId } }
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const g = drag.current; if (!g) return
    const dx = e.clientX - g.x0, dy = e.clientY - g.y0
    if (!g.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return
    if (!g.moved) { g.moved = true; setDragging(true); e.currentTarget.setPointerCapture(e.pointerId) }
    const r = e.currentTarget.getBoundingClientRect()
    const ms = -(dx / r.width * W) / (W - LX - 10) * (g.to - g.from)
    setWin({ from: g.from + ms, to: g.to + ms })
    if (r.height) setScrollY(clampY(g.sy - dy / r.height * viewH))
  }
  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => { const g = drag.current; drag.current = null; if (g?.moved) { setDragging(false); setTimeout(() => { suppressClick.current = false }, 0); suppressClick.current = true; e.currentTarget.releasePointerCapture?.(g.id) } }
  const suppressClick = useRef(false)
  // Wheel zooms around the cursor; a horizontal wheel or shift + wheel pans. React registers wheel listeners as passive, so
  // attach natively to be able to prevent page scroll. A scoped calendar sits inside a scrolling page and takes no wheel at
  // all: swallowing the page's scroll to zoom a strip the reader is scrolling past is worse than having no wheel zoom.
  useEffect(() => {
    const el = svgRef.current; if (!el || scope) return
    const onWheel = (e: WheelEvent) => {
      const rect = el.getBoundingClientRect()
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { e.preventDefault(); pan((e.deltaX || e.deltaY) / 800); return }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        e.preventDefault()
        const fx = Math.max(0, Math.min(1, ((e.clientX - rect.left) / rect.width * W - LX) / (W - LX - 10)))
        zoom(e.deltaY > 0 ? 1.15 : 1 / 1.15, fx)
        return
      }
      // A plain wheel moves the rows, which is what a wheel does everywhere else. Once the last row is on screen the
      // event is left to the page, so the window still scrolls at the end of the list.
      if (maxScroll.current <= 0) return
      e.preventDefault()
      setScrollY(y => clampYRef.current(y + e.deltaY / rect.height * viewHRef.current))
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
  // The svg keeps its 900-unit coordinate width and scales to the pane; the viewport's height in those units follows the
  // pane's aspect ratio, so a row is the same size however wide the pane is.
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 900, h: 460 })
  useEffect(() => {
    const el = wrapRef.current; if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) setBox({ w: r.width, h: r.height }) })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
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
  type Row = { kind: 'run'; lane: Any; y: number; first: boolean; group: { project_id: string | null; lanes: Any[] } } | { kind: 'meetings'; y: number } | { kind: 'scheduled'; y: number }
  const rows: Row[] = []
  let cursor = H0
  for (const g of groups) {
    const h = Math.max(LH, g.lanes.length * SUB + 8)
    g.lanes.forEach((l, i) => rows.push({ kind: 'run', lane: l, y: cursor + (h - g.lanes.length * SUB) / 2 + i * SUB + SUB / 2, first: i === 0, group: g }))
    cursor += h
  }
  if (loose.length) { rows.push({ kind: 'meetings', y: cursor + LH / 2 }); cursor += LH }
  // What a Timetable will start, ahead of today: one row, so the future is never mistaken for a run that exists.
  const scheduled = d?.scheduled ?? []
  if (scheduled.length) { rows.push({ kind: 'scheduled', y: cursor + LH / 2 }); cursor += LH }
  // With nothing to draw the calendar is still tall enough for the line that says so.
  const contentH = rows.length ? cursor + PAD : H0 + 34
  // Scoped, the calendar is a strip inside a scrolling page and is exactly as tall as its rows. On Home it is a viewport:
  // as tall as the pane, with the rows panning under a fixed axis.
  const viewH = scope ? contentH : Math.max(H0 + 2 * LH, Math.round(900 * box.h / Math.max(1, box.w)))
  const maxScrollY = Math.max(0, contentH - viewH)
  const clampY = (y: number) => Math.max(0, Math.min(maxScrollY, y))
  const viewHRef = useRef(viewH); viewHRef.current = viewH
  const clampYRef = useRef(clampY); clampYRef.current = clampY
  const maxScroll = useRef(maxScrollY); maxScroll.current = maxScrollY
  // A window that shrank (fewer runs, a taller pane) must not leave the rows scrolled past their end.
  useEffect(() => { setScrollY(y => Math.max(0, Math.min(maxScrollY, y))) }, [maxScrollY])
  const height = viewH
  const x = (t: number) => LX + ((t - from) / (to - from)) * (W - LX - 10)
  const clampX = (t: number) => Math.max(LX, Math.min(W - 10, x(t)))
  // A run's line is clamped to the edges so a run that started before the window still reads as running through it. A point
  // mark is not: a gate from three months ago drawn on the left edge claims a date it does not have — it is left out instead,
  // which is also what keeps the drawing small when the window is zoomed in far.
  const inWindow = (t: number) => t >= from - (to - from) * 0.02 && t <= to + (to - from) * 0.02
  // Only the rows inside the viewport are drawn: the company calendar has more projects than one screen holds.
  const visibleRows = rows.filter(r => r.y - scrollY > H0 - 40 && r.y - scrollY < viewH + 40)
  const clipId = useId()
  // The scrollbar: press it to jump, drag it to run through the rows.
  const barTop = H0, barH = Math.max(1, viewH - H0 - 4)
  const toScroll = (clientY: number, el: SVGGElement) => { const r = el.ownerSVGElement!.getBoundingClientRect(); const f = ((clientY - r.top) / r.height * viewH - barTop) / barH; return clampY(f * contentH - viewH / 2) }
  const onBarDown = (e: React.PointerEvent<SVGGElement>) => {
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    setScrollY(toScroll(e.clientY, el))
    const move = (ev: PointerEvent) => setScrollY(toScroll(ev.clientY, el))
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up) }
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up)
  }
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
      <div className={`calwrap${scope ? '' : ' tall'}`} ref={wrapRef}>
      <button className="iconbtn" onClick={() => pan(-0.5)} title="Earlier" aria-label="Earlier">‹</button>
      <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" role="img" aria-label="Runs and gates over time" ref={svgRef} className={dragging ? 'dragging' : undefined} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onClickCapture={e => { if (suppressClick.current) { e.stopPropagation(); e.preventDefault() } }} style={{ touchAction: 'none' }}>
        <defs><clipPath id={clipId}><rect x={0} y={H0 - 6} width={W} height={Math.max(0, height - H0 + 6)} /></clipPath></defs>
        <g className="grid axis">
          {axis.map(a => <g key={a.t}><line x1={x(a.t)} y1={H0 - 6} x2={x(a.t)} y2={height} />{a.ctx ? <text className="ctx" x={x(a.t) + 3} y={13}>{a.ctx}</text> : null}<text className="val" x={x(a.t) + 3} y={H0 - 10}>{a.val}</text></g>)}
          {d ? <line className="today" x1={x(d.now)} y1={H0 - 6} x2={x(d.now)} y2={height} /> : null}
        </g>
        <g clipPath={`url(#${clipId})`}><g transform={`translate(0 ${-scrollY})`}>
        {visibleRows.map(r => {
          const y = r.y
          if (r.kind === 'scheduled') return <g key="scheduled"><text className="lanelabel" x={8} y={y + 4}>scheduled</text>{scheduled.filter(o => inWindow(o.due)).map(o => <OccurrenceMark key={`${o.process_id}:${o.project_id ?? ''}:${o.entry_id ?? o.booking_id}:${o.due}`} o={o} cx={x(o.due)} cy={y} color={projectColor(o.project_id)} />)}</g>
          if (r.kind === 'meetings') return <g key="loose"><text className="lanelabel" x={8} y={y + 4}>meetings</text>{loose.filter(m => inWindow(m.at)).map(m => <MeetingMark key={m.meeting_id} m={m} cx={x(m.at)} cy={y} color={projectColor(m.project_id)} />)}</g>
          const l = r.lane
          const color = projectColor(l.project_id)
          const end = l.end ?? d!.now
          const groupTop = r.y - SUB / 2 - (r.group.lanes.length > 1 ? 0 : (LH - SUB) / 2)
          // Three states a reader acts on, told in colour: waiting for you (red halo), still working (full colour),
          // finished (the same colour, faded). The run's own colour stays its project's, so the grouping still reads.
          const done = l.end !== null && l.end !== undefined
          const live = l.state === 'running' || l.state === 'executing'
          return (
            <g key={l.run_id}>
              {r.first ? <GroupLabel name={projectName(l.project_id)} runs={r.group.lanes.length} color={color} y={groupTop} height={Math.max(LH, r.group.lanes.length * SUB + 8)} width={LX - 16} /> : null}
              <text className="lanelabel p" x={Math.min(clampX(l.start) + 2, W - 120)} y={y - 7} style={{ fontSize: 10, pointerEvents: 'none' }}>{l.process_id}{showHk && l.housekeeping?.length ? ` · ${l.housekeeping.length} housekeeping` : ''}</text>
              {l.needs_you ? <line className="needshalo" x1={clampX(l.start)} y1={y} x2={clampX(end)} y2={y} /> : null}
              <line className={`run ${l.needs_you ? 'needs' : done ? 'done' : 'active'}`} x1={clampX(l.start)} y1={y} x2={clampX(end)} y2={y} stroke={color} strokeDasharray={done || live ? undefined : '2 3'} onClick={() => go(`run/${l.run_id}`)} style={{ cursor: 'pointer' }}><title>{l.process_id} · {l.state}{l.needs_you ? ' · waits for you (see the inbox)' : ''} · {l.current_stage_id ?? 'completed'}</title></line>
              {live ? <circle className="livedot" cx={clampX(end)} cy={y} r={3.5} fill={color} /> : null}
              {l.hold_until && inWindow(l.hold_until) ? <g className="holdmark" onClick={() => go(`run/${l.run_id}`)} style={{ cursor: 'pointer' }}><line x1={clampX(end)} y1={y} x2={x(l.hold_until)} y2={y} stroke={color} strokeDasharray="1 4" /><line x1={x(l.hold_until)} y1={y - 6} x2={x(l.hold_until)} y2={y + 6} stroke={color} strokeWidth={2} /><title>{l.process_id} · held until {new Date(l.hold_until).toLocaleString()}, then {l.current_stage_id} starts</title></g> : null}
              {l.gates.filter((g: Any) => inWindow(g.decided_at ?? g.at)).map((g: Any) => <g key={g.proposal_id} className={`gate ${g.status === 'pending' ? 'pending' : ['approved', 'amended', 'auto_approved'].includes(g.status) ? 'approved' : g.status === 'withdrawn' ? 'withdrawn' : 'rejected'}${g.needs_you ? ' needs' : ''}`} onClick={() => go(`proposal/${g.proposal_id}`)}><rect x={x(g.decided_at ?? g.at) - 7} y={y - 7} width={14} height={14} rx={2} /><title>{g.stage_id} · {g.gate_type} · {g.status}{g.needs_you ? ' · waits for your decision' : ''}</title></g>)}
              {(showHk ? (l.housekeeping ?? []) : []).filter((h: Any) => inWindow(h.at)).map((h: Any) => <g key={h.run_id} className={`housekeeping ${h.state}${h.needs_you ? ' needs' : ''}`} onClick={() => go(`run/${h.run_id}`)} style={{ cursor: 'pointer' }}><line x1={x(h.at)} y1={y + 5} x2={x(h.at)} y2={y + 10} stroke={h.needs_you ? 'var(--bad)' : color} strokeWidth={h.needs_you || h.state === 'failed' ? 2.5 : 1.5} opacity={h.state === 'completed' ? 0.45 : 0.9} /><title>{h.process_id} · {h.state}{h.needs_you ? ' · waits for you' : ''} (housekeeping of {l.process_id})</title></g>)}
              {(meetingsByLane.get(l.run_id) ?? []).filter((m: Any) => inWindow(m.at)).map((m: Any) => <MeetingMark key={m.meeting_id} m={m} cx={x(m.at)} cy={y} color={color} />)}
            </g>
          )
        })}
        </g></g>
        {rows.length === 0 ? <text x={LX} y={H0 + 16} className="lanelabel" style={{ fill: 'var(--ink-3)', pointerEvents: 'none' }}>{scope ? 'Nothing here yet.' : 'No runs in this window. Start one from Projects, or schedule a meeting with the button above.'}</text> : null}
        {maxScrollY > 0 ? <g className="vbar" onPointerDown={onBarDown}>
          <rect className="track" x={W - 7} y={H0} width={5} height={height - H0 - 4} rx={2.5} />
          <rect className="thumb" x={W - 7} y={H0 + (height - H0 - 4) * (scrollY / contentH)} width={5} height={Math.max(14, (height - H0 - 4) * (viewH / contentH))} rx={2.5} />
        </g> : null}
      </svg>
      <button className="iconbtn" onClick={() => pan(0.5)} title="Later" aria-label="Later">›</button>
      </div>
      <div className="legend"><span><i className="sw needs" />waits for you</span><span><i className="sw active" />working</span><span><i className="sw done" />finished</span><span><i style={{ background: 'var(--ok)' }} />gate approved</span><span><i style={{ background: 'var(--warn)' }} />gate waiting</span><span><i style={{ background: 'var(--bad)' }} />gate rejected</span><span><i style={{ borderRadius: '50%', border: '2px solid var(--ink-2)', width: 8, height: 8 }} />meeting</span>{scheduled.length ? <span><i style={{ transform: 'rotate(45deg)', border: '2px solid var(--ink-2)', width: 7, height: 7, background: 'none' }} />scheduled</span> : null}{showHk ? <span><i style={{ width: 2, height: 8, background: 'var(--ink-2)', borderRadius: 0 }} />housekeeping</span> : null}<span>click a mark to open it · drag to move in time and through the rows{scope ? '' : ' · ctrl + wheel zooms'}</span></div>
    </div>
  )
}

/** A moment a Timetable or a booking will start a run: a hollow diamond, because nothing exists there yet. */
function OccurrenceMark({ o, cx, cy, color }: { o: Any; cx: number; cy: number; color: string }) {
  return <g className="occurrence" onClick={() => go(`process/${o.process_id}`)} style={{ cursor: 'pointer' }}><rect x={cx - 5} y={cy - 5} width={10} height={10} transform={`rotate(45 ${cx} ${cy})`} fill="var(--paper)" stroke={color} strokeWidth={2} /><title>{o.display_name} · {o.what} · {new Date(o.due).toLocaleString()}</title></g>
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
