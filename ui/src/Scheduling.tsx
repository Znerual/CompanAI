/** Scheduling: who is Busy, what the Endpoints make turns wait, what the drain cap holds back, and whether the company is still writing down how it works. */
import { call, fmtWait } from './api.ts'
import { useAsync } from './App.tsx'

interface Busy { actor: string; kind: 'step' | 'reply'; label: string; since: number }
interface PersonaLoad { actor: string; steps: number; waited_steps: number; queued_steps: number; waited_ms: number; queued_ms: number; worst_wait_ms: number; last_at: number }
interface Load {
  endpoints: Record<string, { limit: number; in_use: number; waiting: number; waiting_background: number }>
  busy: Busy[]
  personas: PersonaLoad[]
  parked: Record<string, number>
  floor_ms: number
  drain_per_gap: number
  measured_steps: number
}

interface CaptureHealth { capturing: boolean; failures: number; unplaced: number; traces: number }

export function Scheduling({ tick }: { tick: number }) {
  const load = useAsync(() => call<Load>('schedule.load'), [tick])
  const capture = useAsync(() => call<CaptureHealth>('traces.health'), [tick])
  const d = load.data
  if (!d) return <div className="empty">{load.error ? String(load.error) : 'Reading the schedule…'}</div>
  const parked = Object.entries(d.parked)
  return <div className="panel">
    <p className="muted small">One persona does one thing at a time. Project work is foreground; what the company runs on itself is background and yields, until it has waited {fmtWait(d.floor_ms)}. A persona inside a stage answers at most {d.drain_per_gap} message{d.drain_per_gap === 1 ? '' : 's'} per gap between step groups.</p>

    <h3>Endpoints</h3>
    {Object.keys(d.endpoints).length === 0 ? <div className="muted small">No Endpoint has taken a turn yet.</div> :
      <table><thead><tr><th>Endpoint</th><th>Turns</th><th>In use</th><th>Waiting</th><th>Of those background</th></tr></thead>
        <tbody>{Object.entries(d.endpoints).map(([key, p]) => <tr key={key}>
          <td>{key.replace(/#worker$/, '')}</td>
          <td className="muted">{key.endsWith('#worker') ? 'workers' : 'steps, replies, meeting turns'}</td>
          <td>{p.in_use} / {p.limit}</td><td>{p.waiting}</td><td className="muted">{p.waiting_background}</td>
        </tr>)}</tbody></table>}

    <h3>Working now</h3>
    {d.busy.length === 0 ? <div className="muted small">Nobody is working.</div> :
      <table><thead><tr><th>Persona</th><th>Busy</th><th>Doing</th><th>Since</th></tr></thead>
        <tbody>{d.busy.map(b => <tr key={b.actor}>
          <td><a href={`#/persona/${b.actor}`}>{b.actor}</a></td>
          <td className="muted">{b.kind === 'step' ? 'yes, in a step' : 'no, answering'}</td>
          <td>{b.label}</td>
          <td className="muted">{fmtWait(Date.now() - b.since)}</td>
        </tr>)}</tbody></table>}

    <h3>Waiting, by persona</h3>
    {d.personas.length === 0 ? <div className="muted small">No step has been measured yet.</div> :
      <table><thead><tr><th>Persona</th><th>Steps</th><th>Turn wait (total)</th><th>Worst</th><th>Endpoint queue (total)</th><th>Last step</th></tr></thead>
        <tbody>{d.personas.map(p => <tr key={p.actor}>
          <td><a href={`#/persona/${p.actor}`}>{p.actor}</a></td>
          <td>{p.steps}</td>
          <td>{p.waited_steps ? fmtWait(p.waited_ms) : '—'}</td>
          <td>{p.waited_steps ? fmtWait(p.worst_wait_ms) : '—'}</td>
          <td>{p.queued_steps ? fmtWait(p.queued_ms) : '—'}</td>
          <td className="muted">{p.last_at ? `${fmtWait(Date.now() - p.last_at)} ago` : '—'}</td>
        </tr>)}</tbody></table>}

    <h3>Trace capture</h3>
    {!capture.data ? <div className="muted small">Reading capture…</div>
      : !capture.data.capturing
        ? <div className="warn small">No model call is being recorded. This company cannot learn from its own work until a traces directory is configured.</div>
        : <table><thead><tr><th>Traces kept</th><th>Writes that failed</th><th>Calls with no work behind them</th></tr></thead>
          <tbody><tr>
            <td>{capture.data.traces}</td>
            <td className={capture.data.failures ? 'warn' : 'muted'}>{capture.data.failures}</td>
            <td className="muted">{capture.data.unplaced}</td>
          </tr></tbody></table>}

    {parked.length ? <><h3>Parked by the drain cap</h3>
      <table><thead><tr><th>Persona</th><th>Messages waiting for the next gap</th></tr></thead>
        <tbody>{parked.map(([actor, n]) => <tr key={actor}><td><a href={`#/persona/${actor}`}>{actor}</a></td><td>{n}</td></tr>)}</tbody></table></> : null}
  </div>
}
