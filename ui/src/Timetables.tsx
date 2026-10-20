/**
 * Timetables in the console (ADR 0042): what a project has scheduled, where a process is armed, and what was skipped.
 * The calendar draws the moments ahead; these panels are where a person arms, pauses and books.
 */
import { useState } from 'react'
import { call } from './api.ts'
import { go, useAction, useAsync } from './App.tsx'
import { Fold, plural, rel, until } from './ui.tsx'

type Any = Record<string, any>

const SKIP_WORDS: Record<string, string> = { overlap: 'the previous one was still open', missed: 'the company was down', nothing_due: 'nothing was due', not_idle: 'the company was never idle', start_failed: 'its run could not be created' }
/** One entry in words, the same way the library writes it: `every day at 09:00`, `once on 2026-10-24T09:00`. */
const entryWords = (e: Any) => e.what ?? `${e.every ? `every ${e.every}` : e.at ? `once on ${e.at}` : `cron ${e.cron}`}${e.time_zone ? ` (${e.time_zone})` : ''}`
const skipWords = (s: Any) => `${SKIP_WORDS[s.reason] ?? s.reason}${s.also_missed ? ` (and ${plural(s.also_missed, 'earlier one')})` : ''}`

/** Tier two of a project: every project process with a timetable, armed here or not, and the one-offs booked. */
export function ProjectTimetables({ projectId, processes, tick }: { projectId: string; processes: Any[]; tick: number }) {
  const q = useAsync(() => call<Any[]>('timetables.list', { project_id: projectId }), [projectId, tick])
  const act = useAction()
  const [booking, setBooking] = useState(false)
  const rows = q.data ?? []
  const timetabled = processes.filter(p => p.kind === 'project' && p.timetable?.length)
  const pending = rows.flatMap(r => r.bookings.filter((b: Any) => b.state === 'pending').map((b: Any) => ({ ...b, row: r })))
  if (!timetabled.length && !pending.length && !booking) return <div className="sect">
    <div className="sect-h"><h2>Timetables</h2><a className="small" onClick={() => setBooking(true)}>Run a process once, later</a></div>
    <div className="muted small">No process here starts itself.</div>
  </div>
  return <div className="sect">
    <div className="sect-h"><h2>Timetables</h2>{booking ? null : <a className="small" onClick={() => setBooking(true)}>Run a process once, later</a>}</div>
    {timetabled.map(p => {
      const row = rows.find(r => r.process_id === p.id)
      const armed = Boolean(row?.armed)
      const next = armed ? Math.min(...(row!.timetable as Any[]).map(e => e.next_due ?? Infinity)) : Infinity
      return <div key={p.id} className="rowitem" style={{ cursor: 'default' }}>
        <div>
          <div className="t"><a href={`#/process/${p.id}`}>{p.display_name}</a></div>
          <div className="d">{(row?.timetable ?? p.timetable).map(entryWords).join(' · ')}{armed ? (Number.isFinite(next) ? ` · next ${until(next)}` : ' · nothing more is due') : ' · not armed here'}</div>
        </div>
        <div className="row">
          <span className={`state ${armed ? 'running' : ''}`}>{armed ? 'armed' : 'paused'}</span>
          <button disabled={act.busy} onClick={() => act.run(() => call(armed ? 'timetables.pause' : 'timetables.arm', { process_id: p.id, project_id: projectId }), q.reload)}>{armed ? 'Pause' : 'Arm'}</button>
        </div>
      </div>
    })}
    {pending.map(b => <div key={b.id} className="rowitem" style={{ cursor: 'default' }}>
      <div><div className="t">{b.row.display_name}, once</div><div className="d" title={new Date(b.due).toLocaleString()}>{until(b.due)}{b.brief ? ` · ${b.brief}` : ''} · booked by {String(b.booked_by).replace(/^human:/, '')}</div></div>
      <button disabled={act.busy} onClick={() => act.run(() => call('timetables.cancel', { process_id: b.row.process_id, project_id: projectId, booking_id: b.id }), q.reload)}>Cancel</button>
    </div>)}
    {booking ? <BookOnce processes={processes.filter(p => p.kind === 'project' && p.auto_execute)} projectId={projectId} onDone={() => { setBooking(false); q.reload() }} /> : null}
    {act.error ? <div className="error small">{act.error}</div> : null}
  </div>
}

function BookOnce({ processes, projectId, onDone }: { processes: Any[]; projectId?: string; onDone: () => void }) {
  const [pid, setPid] = useState(processes[0]?.id ?? '')
  const [when, setWhen] = useState('4h')
  const [brief, setBrief] = useState('')
  const act = useAction()
  if (!processes.length) return <div className="small muted">No process here runs without a click, so none can be booked. <a onClick={onDone}>Close</a></div>
  // A duration (4h) counts from now; anything else is a date-time in the company time zone.
  const args = /^\d/.test(when) && !/^\d{4}-/.test(when) ? { in: when } : { due: when }
  return <div className="form" style={{ margin: '8px 0', maxWidth: 560 }}>
    <label>Process<select value={pid} onChange={e => setPid(e.target.value)}>{processes.map(p => <option key={p.id} value={p.id}>{p.display_name}</option>)}</select></label>
    <label>When <span className="faint small">4h, 1d, or 2026-10-24T09:00 in the company time zone</span><input value={when} onChange={e => setWhen(e.target.value)} /></label>
    <label>What it is about<input value={brief} onChange={e => setBrief(e.target.value)} placeholder="optional" /></label>
    <div className="row"><button className="primary" disabled={act.busy || !pid} onClick={() => act.run(() => call('timetables.book', { process_id: pid, ...(projectId ? { project_id: projectId } : {}), ...args, ...(brief ? { brief } : {}) }), onDone)}>Book</button><button onClick={onDone}>Cancel</button></div>
    {act.error ? <div className="error small">{act.error}</div> : null}
  </div>
}

/** Tier three: the Occurrences that started no run, newest first. */
export function SkippedFold({ projectId, processId, tick }: { projectId?: string; processId?: string; tick: number }) {
  // A company timetable that fans out over projects keeps its skips on the company row, each naming its project.
  const q = useAsync(() => call<Any[]>('timetables.list', { ...(processId ? { process_id: processId } : {}) }), [processId, tick])
  const skips = (q.data ?? []).flatMap(r => r.skips.map((s: Any) => ({ ...s, display_name: r.display_name, place: s.project_id ?? r.project_id ?? 'company' })))
    .filter(s => !projectId || s.place === projectId).sort((a, b) => b.at - a.at)
  if (!skips.length) return null
  return <Fold label="Skipped occurrences" count={skips.length} hint={<>last: {skipWords(skips[0])}, {rel(skips[0].at)}</>}>
    <div className="rows">{skips.map((s, i) => <div key={i} className="rowitem" style={{ cursor: s.run_id ? 'pointer' : 'default' }} onClick={() => { if (s.run_id) go(`run/${s.run_id}`) }}>
      <div><div className="t">{s.display_name} · {s.entry_id.startsWith('booking:') ? 'one-off' : `entry ${s.entry_id}`}{processId ? ` · ${s.place}` : ''}</div><div className="d">due {new Date(s.due).toLocaleString()} · {skipWords(s)}{s.run_id ? <> · open run <span className="mono">{s.run_id}</span></> : null}</div></div>
    </div>)}</div>
  </Fold>
}

/** On a process's own page: its timetable in words, where it is armed, and the company switch for a company process. */
export function ProcessTimetable({ process: p, tick }: { process: Any; tick: number }) {
  const q = useAsync(() => call<Any[]>('timetables.list', { process_id: p.id }), [p.id, tick])
  const act = useAction()
  const [booking, setBooking] = useState(false)
  const rows = q.data ?? []
  const armedAt = rows.filter(r => r.armed)
  const company = rows.find(r => !r.project_id)
  if (!p.timetable?.length) return p.auto_execute ? <p className="small muted" style={{ margin: '4px 0' }}>Starts only when something starts it. {p.kind === 'company' ? (booking ? null : <a onClick={() => setBooking(true)}>Run it once, later</a>) : null}{booking ? <BookOnce processes={[p]} onDone={() => { setBooking(false); q.reload() }} /> : null}</p> : null
  return <div className="small" style={{ margin: '4px 0 8px' }}>
    <b>Starts itself</b> {p.timetable.map(entryWords).join(' · ')}
    <span className="muted"> · {p.kind === 'company' ? (company?.armed ? 'armed for the company' : 'paused for the company') : armedAt.length ? `armed in ${armedAt.map(r => r.project_id).join(', ')}` : 'armed in no project yet (arm it on a project page)'}</span>
    {p.kind === 'company' && company ? <button style={{ marginLeft: 8 }} disabled={act.busy} onClick={() => act.run(() => call(company.armed ? 'timetables.pause' : 'timetables.arm', { process_id: p.id }), q.reload)}>{company.armed ? 'Pause' : 'Arm'}</button> : null}
    {act.error ? <span className="error"> {act.error}</span> : null}
  </div>
}
