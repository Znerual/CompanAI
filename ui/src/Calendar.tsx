import { useMemo, useState } from 'react'
import { call } from './api.ts'
import { go, projectColor, useAsync, type Route } from './App.tsx'

type Any = Record<string, any>
interface Timeline { from: number; to: number; now: number; projects: Any[]; lanes: Any[]; meetings: Any[] }
const DAY = 86400_000

/** Calendar: one line per run coloured by project, gates as squares (green/amber/red), meetings as circles. */
export function Calendar({ tick, route }: { tick: number; route: Route }) {
  const [days, setDays] = useState(14)
  const [offset, setOffset] = useState(0)
  const from = useMemo(() => startOfDay(Date.now()) - Math.floor(days * 0.65) * DAY + offset * DAY, [days, offset])
  const to = from + days * DAY
  const q = useAsync(() => call<Timeline>('timeline.list', { from, to }), [tick, from, to])
  const d = q.data
  const focusProject = route.path[0] === 'project' ? route.path[1] : undefined
  const W = 900, LX = 150, H0 = 40, LH = 30, PAD = 12
  const lanes = (d?.lanes ?? []).filter(l => !focusProject || l.project_id === focusProject)
  const meetingsByLane = new Map<string, Any[]>()
  const loose: Any[] = []
  for (const m of d?.meetings ?? []) {
    if (focusProject && m.project_id !== focusProject) continue
    const lane = lanes.find(l => l.run_id === m.linked_run_id) ?? lanes.find(l => l.project_id && l.project_id === m.project_id)
    if (lane) meetingsByLane.set(lane.run_id, [...(meetingsByLane.get(lane.run_id) ?? []), m]); else loose.push(m)
  }
  const rows = [...lanes.map(l => ({ kind: 'run' as const, lane: l })), ...(loose.length ? [{ kind: 'meetings' as const, lane: null }] : [])]
  const height = H0 + Math.max(1, rows.length) * LH + PAD
  const x = (t: number) => LX + ((t - from) / (to - from)) * (W - LX - 10)
  const clampX = (t: number) => Math.max(LX, Math.min(W - 10, x(t)))
  const ticks: number[] = []
  for (let t = from; t <= to; t += DAY) ticks.push(t)
  const projectName = (id: string | null) => d?.projects.find(p => p.id === id)?.display_name ?? id ?? 'no project'
  return (
    <div className="cal">
      <div className="row between" style={{ marginBottom: 6 }}>
        <div className="row"><h2>Calendar</h2>{focusProject ? <span className="small muted">project {projectName(focusProject)} · <a href="#/">all</a></span> : null}</div>
        <div className="toolbar">
          <button className="quiet" onClick={() => setOffset(o => o - Math.ceil(days / 2))}>Earlier</button>
          <button className="quiet" onClick={() => setOffset(0)}>Today</button>
          <button className="quiet" onClick={() => setOffset(o => o + Math.ceil(days / 2))}>Later</button>
          <span className="sep" />
          {[7, 14, 30, 90].map(n => <button key={n} className={days === n ? 'primary' : ''} onClick={() => { setDays(n); setOffset(0) }}>{n}d</button>)}
          <span className="sep" />
          <button onClick={() => go('meeting/new', { at: String(Date.now()) })}>Schedule a meeting</button>
        </div>
      </div>
      <svg viewBox={`0 0 ${W} ${height}`} role="img" aria-label="Runs and gates over time">
        <g className="grid axis">
          {ticks.map((t, i) => (days <= 14 || i % Math.ceil(days / 14) === 0) ? <g key={t}><line x1={x(t)} y1={H0 - 6} x2={x(t)} y2={height - PAD} /><text x={x(t) + 3} y={14}>{new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text></g> : null)}
          {d ? <line className="today" x1={x(d.now)} y1={H0 - 14} x2={x(d.now)} y2={height - PAD} /> : null}
        </g>
        {rows.map((r, i) => {
          const y = H0 + i * LH + LH / 2
          if (r.kind === 'meetings') return <g key="loose"><text className="lanelabel" x={8} y={y + 4}>meetings</text>{loose.map(m => <MeetingMark key={m.meeting_id} m={m} cx={clampX(m.at)} cy={y} color={projectColor(m.project_id)} />)}</g>
          const l = r.lane
          const color = projectColor(l.project_id)
          const end = l.end ?? d!.now
          const active = l.run_id === route.path[1] || (route.path[0] === 'run' && route.path[1] === l.run_id)
          return (
            <g key={l.run_id}>
              <text className="lanelabel" x={8} y={y + 4}><tspan style={{ fill: color }}>■ </tspan>{trunc(projectName(l.project_id), 12)} <tspan className="p">{trunc(l.process_id, 14)}</tspan></text>
              <rect className="hit" x={LX} y={y - LH / 2} width={W - LX - 10} height={LH} onClick={e => { const t = from + ((e.nativeEvent.offsetX / (e.currentTarget.ownerSVGElement?.clientWidth ?? W)) * W - LX) / (W - LX - 10) * (to - from); go('meeting/new', { project: l.project_id ?? undefined, run: l.run_id, at: String(Math.max(Date.now(), t)) }) }}><title>Click to schedule a meeting for this run</title></rect>
              <line className={`run ${active ? '' : route.path[0] === 'run' ? 'dim' : ''}`} x1={clampX(l.start)} y1={y} x2={clampX(end)} y2={y} stroke={color} strokeDasharray={l.end ? undefined : l.state === 'running' || l.state === 'executing' ? undefined : '2 3'} onClick={() => go(`run/${l.run_id}`)} style={{ cursor: 'pointer' }}><title>{l.process_id} · {l.state} · {l.current_stage_id ?? 'completed'}</title></line>
              {l.gates.map((g: Any) => <g key={g.proposal_id} className={`gate ${g.status === 'pending' ? 'pending' : ['approved', 'amended', 'auto_approved'].includes(g.status) ? 'approved' : g.status === 'withdrawn' ? 'withdrawn' : 'rejected'}`} onClick={() => go(`proposal/${g.proposal_id}`)}><rect x={clampX(g.decided_at ?? g.at) - 5} y={y - 5} width={10} height={10} rx={1.5} /><title>{g.stage_id} · {g.gate_type} · {g.status}</title></g>)}
              {(meetingsByLane.get(l.run_id) ?? []).map((m: Any) => <MeetingMark key={m.meeting_id} m={m} cx={clampX(m.at)} cy={y} color={color} />)}
            </g>
          )
        })}
        {rows.length === 0 ? <text x={LX} y={H0 + 16} className="lanelabel" style={{ fill: 'var(--ink-3)' }}>No runs in this window. Start one from Projects, or click a row to schedule a meeting.</text> : null}
      </svg>
      <div className="legend"><span><i style={{ background: 'var(--ok)' }} />gate approved</span><span><i style={{ background: 'var(--warn)' }} />gate waiting</span><span><i style={{ background: 'var(--bad)' }} />gate rejected</span><span><i style={{ borderRadius: '50%', border: '2px solid var(--ink-2)', width: 8, height: 8 }} />meeting</span><span>line colour = project · click a row to schedule a meeting there</span></div>
    </div>
  )
}

function MeetingMark({ m, cx, cy, color }: { m: Any; cx: number; cy: number; color: string }) {
  return <g className={`meeting ${m.status}`} onClick={() => go(`meeting/${m.meeting_id}`)}><circle cx={cx} cy={cy - 11} r={5} stroke={color} /><title>{m.title} · {m.purpose} · {m.status}</title></g>
}
function startOfDay(t: number): number { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
function trunc(s: string, n: number): string { return s.length > n ? s.slice(0, n - 1) + '…' : s }
