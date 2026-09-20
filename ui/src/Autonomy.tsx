/** Autonomy: what the company is doing on its own — the projects it drives, and what it last decided. */
import { useState } from 'react'
import { call, fmtDate } from './api.ts'
import { State, useAction, useAsync } from './App.tsx'
import { plain } from './ui.tsx'

type Any = Record<string, any>

interface AutonomyState {
  enabled: boolean
  idle: boolean
  policy: { tickSeconds: number; gateGraceMs: number; maxRunResumes: number; maxCapRaises: number; capStepUsd: number; maxRunsPerDay: number }
  projects: { id: string; display_name: string; goal: string; monthly_cap_usd: number | null; month_spent_usd: number; live_runs: { id: string; process_id: string; state: string; stage_id: string | null }[] }[]
  recent: { ts: number; action: string; detail: string; project_id?: string; run_id?: string }[]
}

/**
 * What the company is doing on its own, as one line above the project list: whether it is working, what it last
 * decided, and which projects it drives. Autonomy is a property of the projects, so it lives with them.
 */
export function AutonomyBar({ tick }: { tick: number }) {
  const q = useAsync(() => call<AutonomyState>('autonomy.state'), [tick])
  const [open, setOpen] = useState(false)
  const act = useAction()
  const d = q.data
  if (!d) return null
  const last = d.recent[0]
  return <div className="panel" style={{ marginBottom: 10 }}>
    <div className="row between">
      <div className="small">
        <b>{d.enabled ? 'The company runs itself' : 'Autonomy is off'}</b>
        {' · '}{d.idle ? 'nothing executing' : 'work in flight'}
        {' · '}{d.projects.length ? `${d.projects.length} project${d.projects.length === 1 ? '' : 's'} with a goal` : 'no project has a goal yet'}
        {last ? <> · last: <span title={last.detail}>{plain(last.detail).slice(0, 110)}{plain(last.detail).length > 110 ? '…' : ''}</span></> : null}
      </div>
      <div className="row">
        <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('autonomy.tick'), q.reload)}>Look now</button>
        <button className="quiet" onClick={() => setOpen(o => !o)}>{open ? 'Hide' : 'What it did'}</button>
      </div>
    </div>
    {act.error ? <div className="error">{act.error}</div> : null}
    {open ? <table style={{ marginTop: 6 }}><thead><tr><th>When</th><th>What</th><th>Detail</th></tr></thead>
      <tbody>{d.recent.length ? d.recent.map((e, i) => <tr key={i}>
        <td className="muted">{fmtDate(e.ts)}</td>
        <td><State v={e.action} /></td>
        <td>{e.run_id ? <a href={`#/run/${e.run_id}`}>{e.detail}</a> : e.project_id ? <a href={`#/project/${e.project_id}`}>{e.detail}</a> : e.detail}</td>
      </tr>) : <tr><td colSpan={3} className="muted small">Nothing yet. A project with a goal is worked on whenever the company has free hands.</td></tr>}</tbody></table> : null}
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
        ? <><div className="wrap">{current}</div><div className="muted small">When nothing is running here, the company asks management what comes next and starts it — a gate nobody decides is settled after the grace, a failed run is resumed, a spent cap is raised once or twice. Every one of those is a line in “What happened here”.</div></>
        : <div className="muted small">No goal: the company does not start work here on its own.</div>}
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}
