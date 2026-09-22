import { call } from './api.ts'
import { State, go, projectColor, useAsync, useAction, usePersisted, useScopedTick, type EventSink } from './App.tsx'
import { Clip, Fold, NeedsYou, Pill, housekeepingWords, money, none, plain, plural, rel, runStateWords, stageOf } from './ui.tsx'

type Any = Record<string, any>
import { useMe } from './Operator.tsx'

export type Option = { id: string; label: string; consequence: string; op: string; args: Record<string, unknown>; needs_reason?: boolean; confirm?: string }
export type Task = { id: string; kind: string; title: string; detail: string; project_id?: string; ref_kind: string; ref_id: string; created_at: number; due_at?: number; priority: number; parent_run_id?: string; focus_id?: string; stage_id?: string; step_id?: string
  summary?: string; where?: { project?: { id: string; name: string }; process?: { id: string; name: string }; stage?: { id: string; name: string }; parent?: { run_id: string; process: string } }
  options?: Option[]; recommended?: string; deadline?: { at: number; then: string } }

/** The word the option's reason field asks for: an answer for a question, a reason for a decision. */
const reasonPrompt = (o: Option) => o.op === 'runs.answer_question' ? 'Your answer (it is binding for the run and is messaged to the persona that asked):' : `${o.label}: your reason, one line (recorded in the audit chain):`
/** A `runs.answer_question` option needs the question id; the entry carries the run, the run page carries the questions. */
const needsPage = (o: Option) => o.op === 'runs.answer_question'

/** `onChanged` fires when this pane acted on something: the calendar beside it redraws from the same fact, rather than
 * keeping the old colours until the next event from the server. */
export function Inbox({ tick, onEvent, onChanged }: { tick: number; onEvent: EventSink; onChanged?: () => void }) {
  const me = useMe().data
  // Which projects this Operator follows. Per-Operator, so it is the server's, not this browser's; the toggle below
  // is the opposite — a view preference that belongs to the device (ADR 0019).
  const [all, setAll] = usePersisted('inbox.all', false)
  const watching = useAsync(() => call<string[]>('projects.watching'), [tick])
  // Only events in a watched project (or in none) move this list — with "show all" on, every event does.
  const follows = watching.data ?? []
  const itick = useScopedTick(onEvent, e => all || !e.project_id || follows.includes(e.project_id))
  const q = useAsync(() => call<Task[]>('inbox.list', all ? { all: true } : {}), [itick, all])
  const projects = useAsync(() => call<Any[]>('projects.list'), [tick])
  // Work only: nine of ten runs are housekeeping, and the ledger says what they were from the project counts.
  const runs = useAsync(() => call<Any[]>('runs.list', { limit: 200, housekeeping: false }), [tick])
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const pending = useAsync(() => call<Any[]>('proposals.pending', { brief: true }), [tick])
  const autonomy = useAsync(() => call<Any>('autonomy.state'), [tick])
  const act = useAction()
  const items = q.data ?? []
  const identified = Boolean(me?.identity_enabled && me.operator)
  const name = (id: string | undefined) => id ? projects.data?.find(p => p.id === id)?.display_name ?? id : 'Company'
  const proc = (id: string) => processes.data?.find(p => p.id === id)
  const visible = (r: Any) => all || !identified || !r.project_id || follows.includes(r.project_id)
  const rows = (runs.data ?? []).filter(visible)
  const working = rows.filter(r => !r.housekeeping && !r.finished && r.state !== 'failed').sort((a, b) => b.updated_at - a.updated_at)
  const finished = rows.filter(r => !r.housekeeping && r.finished).sort((a, b) => b.updated_at - a.updated_at)
  const failed = rows.filter(r => !r.housekeeping && r.state === 'failed')
  // Housekeeping is counted on the project rows; its runs are never listed here.
  const hkProjects = (projects.data ?? []).filter(visible)
  const hkTotal = hkProjects.reduce((n, p) => n + ((p.runs?.total ?? 0) - (p.runs?.work ?? 0)), 0)
  const hkActive = hkProjects.reduce((n, p) => n + (p.runs?.housekeeping_active ?? 0), 0)
  const hkByProcess: Record<string, number> = {}
  for (const p of hkProjects) for (const [k, v] of Object.entries((p.runs?.housekeeping_by_process ?? {}) as Record<string, number>)) hkByProcess[k] = (hkByProcess[k] ?? 0) + v
  const day = Date.now() - 86400_000
  const gates = (pending.data ?? []).filter(p => visible(p))
  const forYou = items.filter(t => t.kind === 'decide').length
  const spent = (projects.data ?? []).filter(visible).reduce((n, p) => n + (p.spent_usd ?? 0), 0)
  const recent: Any[] = (autonomy.data?.recent ?? []).filter((e: Any) => visible(e))
  const needsRun = new Set(items.map(t => t.ref_kind === 'run' ? t.ref_id : t.ref_kind === 'proposal' ? (pending.data ?? []).find(p => p.id === t.ref_id)?.run_id : undefined).filter(Boolean))
  return (
    <section className="inbox">
      <div className="pane-head">
        <h2 style={{ margin: 0 }}>Needs you <span className="count">{items.length ? <span className="bad" style={{ color: 'var(--bad)', fontWeight: 600 }}>{items.length}</span> : 'nothing right now'}</span></h2>
        {identified ? <button className="quiet small" onClick={() => setAll(!all)} title={all ? 'Show only the projects you watch' : 'Show every project, watched or not'}>{all ? 'Watched only' : 'Show all'}</button> : null}
      </div>
      {identified && !all && watching.data !== undefined && !follows.length ? <div className="watchempty">
        <div className="small muted">You are not watching any project yet, so this list holds only what belongs to the whole company. Follow one, or act in it and it follows you.</div>
        {(projects.data ?? []).map(p => <div key={p.id} className="row between">
          <a onClick={() => go(`project/${p.id}`)}>{p.display_name}</a>
          <button className="quiet small" disabled={act.busy} onClick={() => act.run(() => call('operators.watch', { project_id: p.id }), () => { watching.reload(); onChanged?.() })}>Watch</button>
        </div>)}
      </div> : null}
      <NeedsYou items={items} onDone={() => { q.reload(); onChanged?.() }} title={null} where={t => <>{name(t.project_id)}{t.where?.process ? ` · ${t.where.process.name}` : ''}</>} />

      <div className="sect">
        <div className="sect-h"><h2>Company now</h2></div>
        <div className="strip4">
          <div><span className="k">Working</span><span className="v">{plural(working.length, 'run')}</span><span className="s">{plural(new Set(working.map(r => r.project_id)).size, 'project')}{failed.length ? ` · ${plural(failed.length, 'failed run')}` : ''}</span></div>
          <div><span className="k">Waiting at a gate</span><span className="v">{gates.length}</span><span className="s">{forYou ? `${forYou} for you` : 'none for you'}{gates.length - forYou > 0 ? ` · ${gates.length - forYou} for the jury` : ''}</span></div>
          <div><span className="k">Spent</span><span className="v">{money(spent)}</span><span className="s">all projects, all time</span></div>
          <div><span className="k">Housekeeping</span><span className="v">{plural(hkActive, 'run')}</span><span className="s">running now · {hkTotal} all time</span></div>
        </div>
      </div>

      <div className="sect">
        <div className="sect-h"><h2>In flight <span className="muted">{working.length ? plural(working.length, 'run') : ''}</span></h2><a href="#/projects" className="small">All projects</a></div>
        {working.length === 0 ? <div className="muted small">Nothing is running{failed.length ? `; ${plural(failed.length, 'run')} failed and waits for you above` : ''}.</div> : null}
        {working.slice(0, 8).map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} needsYou={needsRun.has(r.id)} project={name(r.project_id)} />)}
        {working.length > 8 ? <Fold label="More in flight" count={working.length - 8} hint={working.slice(8).map(r => proc(r.process_id)?.display_name ?? r.process_id).slice(0, 3).join(', ')}>{working.slice(8).map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} needsYou={needsRun.has(r.id)} project={name(r.project_id)} />)}</Fold> : null}
      </div>

      <div className="ledger">
        <Fold label="Recently finished" count={finished.filter(r => r.updated_at > day).length ? `${finished.filter(r => r.updated_at > day).length} today` : finished.length} hint={finished[0] ? <>last: {proc(finished[0].process_id)?.display_name ?? finished[0].process_id}, {finished[0].state === 'aborted' ? 'stopped' : 'completed'} {rel(finished[0].updated_at)}</> : none}>
          {finished.slice(0, 30).map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} project={name(r.project_id)} />)}
        </Fold>
        <Fold label="What the company did on its own" count={recent.length} hint={recent[0] ? <>last: <Clip text={recent[0].detail} /></> : none}>
          {recent.length ? <table><tbody>{recent.slice(0, 40).map((e: Any, i: number) => <tr key={i}><td className="muted" style={{ whiteSpace: 'nowrap' }}>{rel(e.ts)}</td><td><State v={e.action} /></td><td>{e.run_id ? <a href={`#/run/${e.run_id}`}>{e.detail}</a> : e.project_id ? <a href={`#/project/${e.project_id}`}>{e.detail}</a> : e.detail}</td></tr>)}</tbody></table> : <div className="muted small">Nothing yet. A project with a goal is worked on whenever the company has free hands.</div>}
        </Fold>
        <Fold label="Housekeeping" count={hkTotal} hint={hkTotal ? housekeepingWords(hkByProcess) : none}>
          <p className="small muted">Reflections after every gate, and the questions agents asked that were answered inside the company. They hang off the run they were spawned by and are listed on its page and on the project's; only what escalates reaches you.</p>
          <div className="rows">{hkProjects.filter(p => (p.runs?.total ?? 0) > (p.runs?.work ?? 0)).map(p => <div key={p.id} className="rowitem" onClick={() => go(`project/${p.id}`)}><div><div className="t"><span className="swatch" style={{ background: projectColor(p.id) }} />{p.display_name}</div><div className="d">{housekeepingWords(p.runs.housekeeping_by_process ?? {})}{p.runs.housekeeping_active ? ` · ${p.runs.housekeeping_active} running now` : ''}</div></div></div>)}</div>
        </Fold>
      </div>
    </section>
  )
}

/** One run on a list: the process, where it stands in words, its state beside it. */
export function RunLine({ r, process, needsYou, project }: { r: Any; process: Any | undefined; needsYou?: boolean; project?: string }) {
  const st = runStateWords(r, { needsYou: Boolean(needsYou), gate: process?.stages?.find((s: Any) => s.id === r.current_stage_id)?.gate?.type })
  const where = stageOf(r, process)
  return <div className="runrow" onClick={() => go(`run/${r.id}`)}>
    <span className="sw" style={{ background: projectColor(r.project_id) }} title={project} />
    <span className="runrow-t" title={project}>{process?.display_name ?? r.process_id}</span>
    <span className="runrow-d" title={plain(r.topic)}>{[where, r.finished || r.state === 'failed' ? rel(r.updated_at) : `since ${rel(r.updated_at).replace(' ago', '')}`, r.topic ? plain(r.topic) : ''].filter(Boolean).join(' · ')}</span>
    <Pill text={st.text} cls={st.cls} />
  </div>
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

/**
 * The buttons of one inbox entry: what a person can do about it, in the entry's own words. Shared with the run page,
 * which opens on the same entry so the click on the row and the page it lands on say the same thing.
 */
export function TaskActions({ task: t, open, onDone, act }: { task: Task; open: (t: Task) => void; onDone: () => void; act: ReturnType<typeof useAction> }) {
  if (!t.options?.length) return null
  return <div className="row actions" onClick={e => e.stopPropagation()}>
    {t.options.map(o => <button key={o.id} className={`small ${o.id === t.recommended ? 'primary' : o.id === 'reject' || o.id === 'remove' ? 'danger' : ''}`} disabled={act.busy} title={o.consequence}
      onClick={() => {
        if (needsPage(o)) { open(t); return }
        if (o.confirm && !confirm(o.confirm)) return
        let reason: string | undefined
        if (o.needs_reason) { const r = prompt(reasonPrompt(o)); if (r === null) return; if (!r.trim()) { alert('A decision needs a reason. It is what the audit chain keeps and what the personas read.'); return } reason = r.trim() }
        void act.run(() => call(o.op, { ...o.args, ...(reason !== undefined ? { reason } : {}) }), onDone)
      }}>{o.label}</button>)}
    <a className="small faint" onClick={() => open(t)}>details</a>
  </div>
}

/** Where an inbox entry opens: the run at its questions or failed step, the gate, the meeting, the held write. */
export function openTask(t: Task): void {
  if (t.kind === 'question' && t.ref_kind === 'run') go(`run/${t.ref_id}`, { questions: '1' })
  else if (t.ref_kind === 'proposal') go(`proposal/${t.ref_id}`)
  else if (t.kind === 'claim' && t.focus_id) go(`claim/${t.focus_id}`)
  else if (t.ref_kind === 'run') go(`run/${t.ref_id}`, { ...(t.step_id ? { step: t.step_id } : {}), ...(t.stage_id ? { stage: t.stage_id } : {}) })
  else if (t.ref_kind === 'meeting') go(`meeting/${t.ref_id}`)
  else if (t.ref_kind === 'persona') go(`persona/${t.ref_id}`)
  else if (t.ref_kind === 'message') go(`message/${t.ref_id}`, { ...(t.project_id ? { project: t.project_id } : {}) })
  else if (t.kind === 'write' && t.focus_id) go(`write/${t.focus_id}`)
  else if (t.ref_kind === 'project') go(`project/${t.ref_id}`)
  else go('audit')
}
