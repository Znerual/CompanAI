/** Autonomy: what the company is doing on its own — the projects it drives, and what it last decided. */
import { useState } from 'react'
import { call, fmtDate, fmtUsd } from './api.ts'
import { State, go, useAction, useAsync } from './App.tsx'

type Any = Record<string, any>

interface AutonomyState {
  enabled: boolean
  idle: boolean
  policy: { tickSeconds: number; gateGraceMs: number; maxRunResumes: number; maxCapRaises: number; capStepUsd: number; maxRunsPerDay: number }
  projects: { id: string; display_name: string; goal: string; monthly_cap_usd: number | null; month_spent_usd: number; live_runs: { id: string; process_id: string; state: string; stage_id: string | null }[] }[]
  recent: { ts: number; action: string; detail: string; project_id?: string; run_id?: string }[]
}

const MIN = 60_000

export function AutonomyView({ tick }: { tick: number }) {
  const q = useAsync(() => call<AutonomyState>('autonomy.state'), [tick])
  const act = useAction()
  const d = q.data
  if (!d) return <div className="empty">{q.error ? String(q.error) : 'Reading what the company is up to…'}</div>
  return <div className="panel">
    <h2>Autonomy</h2>
    <p className="muted small">
      {d.enabled ? 'The company runs itself' : 'Autonomy is off: nothing runs without a click'} · {d.idle ? 'nothing executing right now' : 'work in flight'} ·
      {' '}a gate nobody decides is settled by the chairman after {Math.round(d.policy.gateGraceMs / MIN)} min · a failed run is resumed up to {d.policy.maxRunResumes} times ·
      {' '}a spent cap is raised {d.policy.maxCapRaises}× by {fmtUsd(d.policy.capStepUsd)} · at most {d.policy.maxRunsPerDay} runs started per project per day.
    </p>
    <div className="toolbar"><button disabled={act.busy} onClick={() => act.run(() => call('autonomy.tick'), q.reload)}>Look at the company now</button></div>
    {act.error ? <div className="error">{act.error}</div> : null}

    <h3>Projects the company drives</h3>
    {d.projects.length === 0
      ? <div className="muted small">No project has a goal yet. Give one a goal on its page and the company works on it whenever it has free hands.</div>
      : <div className="rows">{d.projects.map(p => <div key={p.id} className="rowitem" onClick={() => go(`project/${p.id}`)}>
        <div>
          <div className="t">{p.display_name}</div>
          <div className="d">{p.goal}</div>
          <div className="d faint">{p.live_runs.length ? p.live_runs.map(r => `${r.process_id} (${r.state}${r.stage_id ? ` · ${r.stage_id}` : ''})`).join(', ') : 'nothing running — the next tick decides what comes next'}{p.monthly_cap_usd !== null ? ` · ${fmtUsd(p.month_spent_usd)} of ${fmtUsd(p.monthly_cap_usd)} this month` : ''}</div>
        </div>
      </div>)}</div>}

    <h3>What it did</h3>
    {d.recent.length === 0 ? <div className="muted small">Nothing yet.</div> :
      <table><thead><tr><th>When</th><th>What</th><th>Detail</th></tr></thead>
        <tbody>{d.recent.map((e, i) => <tr key={i}>
          <td className="muted">{fmtDate(e.ts)}</td>
          <td><State v={e.action} /></td>
          <td>{e.run_id ? <a href={`#/run/${e.run_id}`}>{e.detail}</a> : e.detail}</td>
        </tr>)}</tbody></table>}
  </div>
}

/** The goal a project is driven towards, editable in place. Empty goal = the company leaves it alone. */
export function GoalPanel({ project, reload }: { project: Any; reload: () => void }) {
  const [goal, setGoal] = useState<string | null>(null)
  const act = useAction()
  const current = project.goal ?? ''
  const editing = goal !== null
  return <div className="panel" style={{ marginBottom: 10 }}>
    <div className="row between"><h3 style={{ margin: 0 }}>Goal</h3>
      {editing ? null : <button className="quiet" onClick={() => setGoal(current)}>{current ? 'Change it' : 'Give this project a goal'}</button>}
    </div>
    {editing
      ? <>
        <textarea rows={3} style={{ width: '100%' }} value={goal} onChange={e => setGoal(e.target.value)} placeholder="What this project must achieve. The company picks its next process from this whenever it has free hands." />
        <div className="toolbar">
          <button className="primary" disabled={act.busy} onClick={() => act.run(() => call('projects.update', { id: project.id, goal }), () => { setGoal(null); reload() })}>Save</button>
          <button className="quiet" onClick={() => setGoal(null)}>Cancel</button>
          {current ? <button className="quiet" disabled={act.busy} title="The company stops starting work on this project" onClick={() => act.run(() => call('projects.update', { id: project.id, goal: null }), () => { setGoal(null); reload() })}>Drop the goal</button> : null}
        </div>
      </>
      : current
        ? <><div className="wrap">{current}</div><div className="muted small">When nothing is running here, the company asks management what comes next and starts it. <a href="#/autonomy">What it did</a>.</div></>
        : <div className="muted small">No goal: the company does not start work here on its own.</div>}
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}
