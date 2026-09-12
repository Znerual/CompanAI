import { call } from './api.ts'
import { go, useAsync } from './App.tsx'

type Task = { id: string; kind: string; title: string; detail: string; project_id?: string; ref_kind: string; ref_id: string; created_at: number; due_at?: number; priority: number; parent_run_id?: string; focus_id?: string }

export function Inbox({ tick, full }: { tick: number; full: boolean }) {
  const q = useAsync(() => call<Task[]>('inbox.list'), [tick])
  const projects = useAsync(() => call<{ id: string; display_name: string }[]>('projects.list'), [tick])
  const items = q.data ?? []
  const name = (id: string | undefined) => id ? projects.data?.find(p => p.id === id)?.display_name ?? id : 'Company'
  // Grouped by project, groups ordered by their most urgent item; inside a group the order stays priority, due, recency.
  const groups: { project_id: string | undefined; items: Task[] }[] = []
  for (const t of items) { const g = groups.find(x => x.project_id === t.project_id); if (g) g.items.push(t); else groups.push({ project_id: t.project_id, items: [t] }) }
  const shown = full ? groups : (() => { let n = 0; const out: typeof groups = []; for (const g of groups) { if (n >= 12) break; const take = g.items.slice(0, 12 - n); out.push({ ...g, items: take }); n += take.length } return out })()
  const shownCount = shown.reduce((a, g) => a + g.items.length, 0)
  const openTask = (t: Task) => {
    if (t.kind === 'question' && t.ref_kind === 'run') go(`run/${t.ref_id}`, { questions: '1' })
    else if (t.ref_kind === 'proposal') go(`proposal/${t.ref_id}`)
    else if (t.ref_kind === 'run') go(`run/${t.ref_id}`)
    else if (t.ref_kind === 'meeting') go(`meeting/${t.ref_id}`)
    else if (t.ref_kind === 'persona') go(`persona/${t.ref_id}`)
    // A held write is decided on the project page: open it with that request in view, not with the page's top.
    else if (t.kind === 'write' && t.focus_id) go(`project/${t.ref_id}`, { write: t.focus_id })
    else if (t.ref_kind === 'project') go(`project/${t.ref_id}`)
    else go('audit')
  }
  return (
    <div className={`inbox ${full ? 'full' : ''}`}>
      <div className="pane-head"><h2 style={{ margin: 0 }}>Inbox <span className="count">{items.length ? `${items.length} item${items.length === 1 ? '' : 's'} need you` : 'nothing needs you right now'}</span></h2></div>
      {shown.map(g => <div key={g.project_id ?? '-'} className="taskgroup">
        {groups.length > 1 || g.project_id ? <div className="taskgroup-head"><a onClick={() => g.project_id && go(`project/${g.project_id}`)}>{name(g.project_id)}</a><span className="faint"> · {g.items.length}</span></div> : null}
        {g.items.map(t => (
          <div key={t.id} className={`task ${t.parent_run_id ? 'housekeeping' : ''}`} onClick={() => openTask(t)}>
            <span className={`pri p${t.priority}`} title={`priority ${t.priority}`} />
            <div><div className="t">{t.title}</div><div className="d">{t.detail}</div></div>
            <div className="when">{t.due_at ? due(t.due_at) : ago(t.created_at)}</div>
          </div>
        ))}
      </div>)}
      {!full && items.length > shownCount ? <div className="faint small" style={{ paddingTop: 6 }}>{items.length - shownCount} more in the project views</div> : null}
    </div>
  )
}

export function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}
export function due(ts: number): string {
  const s = (ts - Date.now()) / 1000
  if (s < 0) return 'overdue'
  if (s < 3600) return `due in ${Math.ceil(s / 60)} min`
  if (s < 86400) return `due in ${Math.ceil(s / 3600)} h`
  return `due ${new Date(ts).toLocaleDateString()}`
}
