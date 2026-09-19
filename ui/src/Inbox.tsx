import { call } from './api.ts'
import { go, useAsync, useAction, usePersisted } from './App.tsx'
import { useMe } from './Operator.tsx'

type Option = { id: string; label: string; consequence: string; op: string; args: Record<string, unknown>; needs_reason?: boolean; confirm?: string }
type Task = { id: string; kind: string; title: string; detail: string; project_id?: string; ref_kind: string; ref_id: string; created_at: number; due_at?: number; priority: number; parent_run_id?: string; focus_id?: string; stage_id?: string; step_id?: string
  summary?: string; where?: { project?: { id: string; name: string }; process?: { id: string; name: string }; stage?: { id: string; name: string }; parent?: { run_id: string; process: string } }
  options?: Option[]; recommended?: string; deadline?: { at: number; then: string } }

/** The word the option's reason field asks for: an answer for a question, a reason for a decision. */
const reasonPrompt = (o: Option) => o.op === 'runs.answer_question' ? 'Your answer (it is binding for the run and is messaged to the persona that asked):' : `${o.label}: your reason, one line (recorded in the audit chain):`
/** A `runs.answer_question` option needs the question id; the entry carries the run, the run page carries the questions. */
const needsPage = (o: Option) => o.op === 'runs.answer_question'

export function Inbox({ tick }: { tick: number }) {
  const me = useMe().data
  // Which projects this Operator follows. Per-Operator, so it is the server's, not this browser's; the toggle below
  // is the opposite — a view preference that belongs to the device (ADR 0019).
  const [all, setAll] = usePersisted('inbox.all', false)
  const q = useAsync(() => call<Task[]>('inbox.list', all ? { all: true } : {}), [tick, all])
  const projects = useAsync(() => call<{ id: string; display_name: string }[]>('projects.list'), [tick])
  const watching = useAsync(() => call<string[]>('projects.watching'), [tick])
  const act = useAction()
  const items = q.data ?? []
  const identified = Boolean(me?.identity_enabled && me.operator)
  const follows = watching.data ?? []
  const name = (id: string | undefined) => id ? projects.data?.find(p => p.id === id)?.display_name ?? id : 'Company'
  // Grouped by project, groups ordered by their most urgent item; inside a group the order stays priority, due, recency.
  const groups: { project_id: string | undefined; items: Task[] }[] = []
  for (const t of items) { const g = groups.find(x => x.project_id === t.project_id); if (g) g.items.push(t); else groups.push({ project_id: t.project_id, items: [t] }) }
  const openTask = (t: Task) => {
    if (t.kind === 'question' && t.ref_kind === 'run') go(`run/${t.ref_id}`, { questions: '1' })
    else if (t.ref_kind === 'proposal') go(`proposal/${t.ref_id}`)
    // A failure opens the run at the step that died, or at its stage when only the stage is known.
    // A blocked write claim opens on the conversation about it: the useful question is why the jury did not settle it.
    else if (t.kind === 'claim' && t.focus_id) go(`claim/${t.focus_id}`)
    else if (t.ref_kind === 'run') go(`run/${t.ref_id}`, { ...(t.step_id ? { step: t.step_id } : {}), ...(t.stage_id ? { stage: t.stage_id } : {}) })
    else if (t.ref_kind === 'meeting') go(`meeting/${t.ref_id}`)
    else if (t.ref_kind === 'persona') go(`persona/${t.ref_id}`)
    else if (t.ref_kind === 'message') go(`message/${t.ref_id}`, { ...(t.project_id ? { project: t.project_id } : {}) })
    // A held write is its own decision: the path, the reason and the run that asked, on a page about nothing else.
    else if (t.kind === 'write' && t.focus_id) go(`write/${t.focus_id}`)
    else if (t.ref_kind === 'project') go(`project/${t.ref_id}`)
    else go('audit')
  }
  return (
    <section className="inbox">
      <div className="pane-head">
        <h2 style={{ margin: 0 }}>Inbox <span className="count">{items.length ? `${items.length} item${items.length === 1 ? '' : 's'} need you` : 'nothing needs you right now'}</span></h2>
        {identified ? <button className="quiet small" onClick={() => setAll(!all)} title={all ? 'Show only the projects you watch' : 'Show every project, watched or not'}>{all ? 'Watched only' : 'Show all'}</button> : null}
      </div>
      {identified && !all && watching.data !== undefined && !follows.length ? <div className="watchempty">
        <div className="small muted">You are not watching any project yet, so this list holds only what belongs to the whole company. Follow one, or act in it and it follows you.</div>
        {(projects.data ?? []).map(p => <div key={p.id} className="row between">
          <a onClick={() => go(`project/${p.id}`)}>{p.display_name}</a>
          <button className="quiet small" disabled={act.busy} onClick={() => act.run(() => call('operators.watch', { project_id: p.id }), () => watching.reload())}>Watch</button>
        </div>)}
      </div> : null}
      {groups.map(g => <div key={g.project_id ?? '-'} className="taskgroup">
        {groups.length > 1 || g.project_id ? <div className="taskgroup-head"><a onClick={() => g.project_id && go(`project/${g.project_id}`)}>{name(g.project_id)}</a><span className="faint"> · {g.items.length}</span></div> : null}
        {g.items.map(t => (
          <div key={t.id} className={`task ${t.parent_run_id ? 'housekeeping' : ''}`} onClick={() => openTask(t)}>
            <span className={`pri p${t.priority}`} title={`priority ${t.priority}`} />
            <div>
              <div className="t">{t.title}</div>
              <div className="d">{t.summary ?? t.detail}</div>
              {t.deadline ? <div className="faint small">If nobody decides by {new Date(t.deadline.at).toLocaleString()}, {t.deadline.then}.</div> : null}
              {t.options?.length ? <div className="row actions" onClick={e => e.stopPropagation()}>
                {t.options.map(o => <button key={o.id} className={`small ${o.id === t.recommended ? 'primary' : o.id === 'reject' || o.id === 'remove' ? 'danger' : ''}`} disabled={act.busy} title={o.consequence}
                  onClick={() => {
                    if (needsPage(o)) { openTask(t); return }
                    if (o.confirm && !confirm(o.confirm)) return
                    let reason: string | undefined
                    if (o.needs_reason) { const r = prompt(reasonPrompt(o)); if (r === null) return; if (!r.trim()) { alert('A decision needs a reason. It is what the audit chain keeps and what the personas read.'); return } reason = r.trim() }
                    act.run(() => call(o.op, { ...o.args, ...(reason !== undefined ? { reason, decided_by: 'human:you' } : {}) }), () => q.reload())
                  }}>{o.label}</button>)}
                <a className="small faint" onClick={() => openTask(t)}>details</a>
              </div> : null}
              {act.error ? <div className="error small">{act.error}</div> : null}
            </div>
            <div className="when">{t.due_at ? due(t.due_at) : ago(t.created_at)}</div>
          </div>
        ))}
      </div>)}
    </section>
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
