import type React from 'react'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call, elapsed, fmtDate, fmtTime, fmtUsd, short } from './api.ts'
import { State, SubNav, go, projectColor, useAction, useAsync, usePersisted, type EventSink, type Route } from './App.tsx'
import { ArtefactBody, Markdown } from './Markdown.tsx'
import { RunDetail } from './RunDetail.tsx'
import { StageGraph, type Selection } from './StageGraph.tsx'
import { GateDetail } from './GateDetail.tsx'
import { Rate } from './Rating.tsx'
import { Collaboration, Memories, MessagePage } from './Collaboration.tsx'
import { ClaimChatPage, GuidelineList, GuidelineView, TemplateList, TemplateView, WorkspacePanel, WriteChatPage, WriteRequestPage } from './Guidelines.tsx'
import { Communication } from './Communication.tsx'
import { RunLine, ago } from './Inbox.tsx'
import { AllClear, Clip, Fold, LazyFold, NeedsYou, PageHeader, Pill, firstSentence, housekeepingWords, money, none, plain, plural, rel, until, useAttention } from './ui.tsx'
import { useMe } from './Operator.tsx'
import { Index, LeitPanel, NewLeitprojekt } from './Index.tsx'
import { Settings } from './Settings.tsx'
import { Usage } from './Usage.tsx'
import { Scheduling } from './Scheduling.tsx'
import { AutonomyBar, GoalPanel } from './Autonomy.tsx'
import { Calendar } from './Calendar.tsx'

type Any = Record<string, any>
interface P { route: Route; tick: number; onEvent: EventSink }

/** Operational panel: one level at a time, breadcrumbs to go back up. */
export function Ops({ route, tick, onEvent }: P) {
  const [top, id, sub, subId] = route.path
  if (top === 'projects') return <Projects tick={tick} />
  if (top === 'people') return <People tick={tick} />
  if (top === 'index') return <Index tick={tick} />
  if (top === 'library') return <LibraryTab page={id ?? 'processes'} tick={tick} {...(sub ? { hash: sub } : {})} />
  if (top === 'process' && id) return <ProcessDefinition id={id} tick={tick} stage={sub === 'stage' || sub === 'gate' ? { kind: sub, id: subId! } : undefined} {...(route.query.v ? { version: route.query.v } : {})} {...(route.query.run ? { runId: route.query.run } : {})} />
  if (top === 'meetings') return <Meetings tick={tick} />
  if (top === 'usage') return <Usage tick={tick} />
  if (top === 'audit') return <AuditTab page={id ?? 'log'} tick={tick} onEvent={onEvent} {...(route.query.run ? { runId: route.query.run } : {})} />
  if (top === 'settings') return <Settings page={id ?? 'endpoints'} tick={tick} />
  if (top === 'communication') return <Communication tick={tick} query={route.query} />
  if (top === 'project' && id) return <Project id={id} tick={tick} {...(route.query.write ? { focusWrite: route.query.write } : {})} />
  if (top === 'claim' && id) return <ClaimChatPage id={id} tick={tick} />
  if (top === 'write' && id && sub === 'chat') return <WriteChatPage id={id} tick={tick} />
  if (top === 'write' && id) return <WriteRequestPage id={id} tick={tick} />
  if (top === 'message' && id) return <MessagePage id={id} tick={tick} />
  if (top === 'run' && id) return <><Crumbs runId={id} tick={tick} /><RunDetail id={id} tick={tick} onEvent={onEvent} {...(sub === 'gate' && subId ? { gateStage: subId } : {})} {...(route.query.proposal ? { proposalId: route.query.proposal } : {})} {...(route.query.stage ? { focusStage: route.query.stage } : {})} {...(route.query.step ? { focusStep: route.query.step } : {})} {...(route.query.questions ? { focusQuestions: true } : {})} /></>
  if (top === 'proposal' && id) return <Proposal id={id} tick={tick} />
  if (top === 'persona' && id) return <Persona id={id} tick={tick} />
  if (top === 'role' && id) return <RoleView role={id} tick={tick} />
  if (top === 'artefact' && id) return <ArtefactView id={id} tick={tick} />
  if (top === 'guideline' && id) return <GuidelineView id={id} tick={tick} />
  if (top === 'template' && id) return <TemplateView id={id} tick={tick} {...(route.query.project ? { projectId: route.query.project } : {})} {...(route.query.version ? { version: route.query.version } : {})} />
  if (top === 'meeting' && id === 'new') return <ScheduleMeeting query={route.query} />
  if (top === 'meeting' && id) return <MeetingRoom id={id} tick={tick} onEvent={onEvent} />
  return <div className="empty">Nothing here. <a href="#/">Back to the inbox</a></div>
}

const LIBRARY_PAGES = [{ id: 'processes', label: 'Processes' }, { id: 'guidelines', label: 'Guidelines' }, { id: 'templates', label: 'Templates' }]
/**
 * What the company wrote down for itself: the processes it runs, the doctrine it runs them by, the shape of what they
 * produce. `library/guidelines/<hash>` is one version of the guidelines as a whole, which is why the hash hangs off the
 * page that lists them rather than off a single guideline.
 */
function LibraryTab({ page, hash, tick }: { page: string; hash?: string; tick: number }) {
  return <div>
    <h2>Library</h2>
    <SubNav tab="library" pages={LIBRARY_PAGES} active={page} />
    {page === 'guidelines' ? (hash ? <GuidelinesView hash={hash} tick={tick} /> : <GuidelineList tick={tick} />)
      : page === 'templates' ? <TemplateList tick={tick} />
      : <ProcessList tick={tick} />}
  </div>
}

/** What the company did, and what it is doing: the hash-chained log, and the turns being waited on right now. */
function AuditTab({ page, tick, onEvent, runId }: { page: string; tick: number; onEvent: EventSink; runId?: string }) {
  if (page === 'scheduling') return <div><h2 style={{ marginBottom: 10 }}>Scheduling</h2><Scheduling tick={tick} /></div>
  return <Audit tick={tick} onEvent={onEvent} {...(runId ? { runId } : {})} />
}

function Crumbs({ runId, extra }: { runId?: string; tick?: number; extra?: { label: string }[] }) {
  // A run's project and process never change, so the crumbs read the run once — not on every event like the page under them.
  const run = useAsync(() => runId ? call<Any>('runs.get', { id: runId }) : Promise.resolve(undefined), [runId])
  const r = run.data?.run
  return <div className="crumbs"><span><a href="#/projects">Projects</a></span>{r?.project_id ? <span><a href={`#/project/${r.project_id}`}>{r.project_id}</a></span> : null}{r ? <span><a href={`#/run/${r.id}`}>{run.data?.process.display_name}</a></span> : null}{extra?.map((e, i) => <span key={i}>{e.label}</span>)}</div>
}

// ---- home: projects -------------------------------------------------------------------
function Projects({ tick }: { tick: number }) {
  const projects = useAsync(() => call<Any[]>('projects.list'), [tick])
  const runs = useAsync(() => call<Any[]>('runs.list'), [tick])
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const [filter, setFilter] = useState('')
  const [showNew, setShowNew] = useState<'' | 'run' | 'leit'>('')
  // Watching is the Operator's own; the list shows every project either way, because it hides and never forbids (ADR 0019).
  const me = useMe().data
  const watching = useAsync(() => call<string[]>('projects.watching'), [tick])
  const watch = useAction()
  const follows = watching.data ?? []
  const all = runs.data ?? []
  const orphanRuns = all.filter(r => !r.project_id)
  const list = (projects.data ?? []).filter(p => !filter || p.id.includes(filter) || p.display_name.toLowerCase().includes(filter.toLowerCase()))
  // `housekeeping` and `finished` come with the row: reflection and question triage are not "work in progress" to a
  // human reading the list, and what counts as either is the company's rule, not the console's.
  // Counts come with the project, over every run; `runs.list` stops at the newest 200 and counting from it lied.
  const row = (p: Any) => { const c = p.runs ?? { total: 0, work: 0, active: 0, housekeeping_active: 0, stages: [] }; return <div key={p.id} className="rowitem" onClick={() => go(`project/${p.id}`)}><div><div className="t"><span className="swatch" style={{ background: projectColor(p.id) }} />{p.display_name}{p.kind === 'leit' ? <span className="state" style={{ marginLeft: 6 }}>Leitprojekt{p.default_booking ? ' · default booking' : ''}</span> : null}</div><div className="d">{c.active} active run{c.active === 1 ? '' : 's'}{c.housekeeping_active ? ` · ${c.housekeeping_active} housekeeping` : ''} · {c.work} total{p.spent_usd ? ` · spent ${fmtUsd(p.spent_usd)}` : ''}{p.kind === 'leit' && p.monthly_cap_usd !== undefined ? ` · this month ${fmtUsd(p.month_spent_usd)} of ${fmtUsd(p.monthly_cap_usd)}` : ''}{p.description ? ` · ${p.description}` : p.charter?.mission ? ` · ${p.charter.mission}` : ''}</div></div><div className="small muted">{(c.stages as string[]).slice(0, 2).join(', ')}</div>{me?.identity_enabled && me.operator ? <button className="quiet small" disabled={watch.busy} title={follows.includes(p.id) ? 'Stop following this project' : 'Follow this project in your inbox and calendar'} onClick={e => { e.stopPropagation(); watch.run(() => call(follows.includes(p.id) ? 'operators.unwatch' : 'operators.watch', { project_id: p.id }), () => watching.reload()) }}>{follows.includes(p.id) ? 'Watching' : 'Watch'}</button> : null}</div> }
  const leit = list.filter(p => p.kind === 'leit')
  const delivery = list.filter(p => p.kind !== 'leit')
  return <div>
    <div className="row between"><h2>Projects</h2><div className="row"><button onClick={() => go('meeting/new', { purpose: 'new_project' })}>Plan a new project in a meeting</button><button onClick={() => setShowNew(s => s === 'leit' ? '' : 'leit')}>{showNew === 'leit' ? 'Cancel' : 'New Leitprojekt'}</button><button className="primary" onClick={() => setShowNew(s => s === 'run' ? '' : 'run')}>{showNew === 'run' ? 'Cancel' : 'Start a process'}</button></div></div>
    <AutonomyBar tick={tick} />
    {showNew === 'run' && processes.data ? <StartRun processes={processes.data} projects={projects.data ?? []} onDone={id => { setShowNew(''); go(`run/${id}`) }} /> : null}
    {showNew === 'leit' ? <NewLeitprojekt onDone={id => { setShowNew(''); go(`project/${id}`) }} /> : null}
    <div className="filter"><input placeholder="Filter projects" value={filter} onChange={e => setFilter(e.target.value)} /></div>
    <div className="rows">
      {delivery.map(row)}
      {leit.length ? <><h3 style={{ marginTop: 14 }}>Leitprojekte <span className="faint">umbrella work without a deliverable</span></h3>{leit.map(row)}</> : null}
      {orphanRuns.length ? <div className="rowitem" onClick={() => go('project/-')}><div><div className="t"><span className="swatch" style={{ background: projectColor(null) }} />Runs without a project</div><div className="d">{orphanRuns.length} run{orphanRuns.length === 1 ? '' : 's'}</div></div></div> : null}
      {list.length === 0 && !orphanRuns.length ? <div className="empty">No projects yet. Start a process with a project name, or plan one in a meeting.</div> : null}
    </div>
    <p className="small muted" style={{ marginTop: 16 }}>{processes.data?.length ?? 0} process definitions under <a href="#/library/processes">Processes</a>.</p>
  </div>
}

function StartRun({ processes: all, projects, onDone, defaultProject, defaultProcess }: { processes: Any[]; projects: Any[]; onDone: (id: string) => void; defaultProject?: string; defaultProcess?: string }) {
  // Processes marked human_start: false (reflection, memory review, question triage, topology change) are only ever started by the company itself.
  const processes = all.filter(p => p.human_start !== false)
  const [pid, setPid] = useState(defaultProcess && processes.some(p => p.id === defaultProcess) ? defaultProcess : processes[0]?.id ?? '')
  const [brief, setBrief] = useState('')
  const [project, setProject] = useState(defaultProject ?? projects[0]?.id ?? '')
  const [cap, setCap] = useState('10')
  const act = useAction()
  return <div className="form" style={{ margin: '10px 0 16px' }}>
    <label>Process<select value={pid} onChange={e => setPid(e.target.value)}>{groupByCategory(processes).map(g => <optgroup key={g.category} label={g.category}>{g.items.map(p => <option key={p.id} value={p.id}>{p.display_name}</option>)}</optgroup>)}</select></label>
    <label>Brief — what should the specialists work on?<textarea value={brief} onChange={e => setBrief(e.target.value)} /></label>
    <div className="row"><label style={{ flex: 1 }}>Project<input list="projects" value={project} onChange={e => setProject(e.target.value)} placeholder="new or existing project id" /><datalist id="projects">{projects.map(p => <option key={p.id} value={p.id} />)}</datalist></label><label style={{ width: 120 }}>Budget cap (USD)<input value={cap} onChange={e => setCap(e.target.value)} /></label></div>
    <div className="row"><button className="primary" disabled={act.busy || !pid} onClick={() => act.run(async () => { const r = await call<Any>('runs.create', { process_id: pid, brief, ...(project ? { project_id: project.trim().toLowerCase().replace(/\s+/g, '-') } : {}), budget_cap_usd: Number(cap) || 10 }); onDone(r.id) })}>Start run</button>{act.error ? <span className="error">{act.error}</span> : null}</div>
  </div>
}

function Project({ id, tick, focusWrite }: { id: string; tick: number; focusWrite?: string }) {
  const isOrphans = id === '-'
  const act = useAction()
  const q = useAsync(() => isOrphans ? call<Any[]>('runs.list').then(rs => ({ project: { id: '-', display_name: 'Runs without a project' }, runs: rs.filter((r: Any) => !r.project_id), personas: [], meetings: [], pending: [], artefacts: [], spent_usd: 0 })) : call<Any>('projects.overview', { id }), [id, tick])
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const attention = useAttention(t => t.project_id === id, [id, tick])
  const [showStart, setShowStart] = useState(false)
  const d = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!d) return <div className="muted">Loading…</div>
  const proc = (pid: string) => processes.data?.find(p => p.id === pid)
  // The same split as the project list: work in progress, and the reflections and triages that run beside it.
  const runs: Any[] = d.runs
  const work = runs.filter(r => !r.housekeeping)
  const active = work.filter(r => !r.finished && r.state !== 'failed').sort((a, b) => b.updated_at - a.updated_at)
  const failed = work.filter(r => r.state === 'failed')
  const past = work.filter(r => r.finished).sort((a, b) => b.updated_at - a.updated_at)
  // The overview lists work and the housekeeping still running; the finished housekeeping is counts (`d.housekeeping`).
  const hkActive = runs.filter(r => r.housekeeping)
  const hk: { total: number; active: number; failed: number; by_process: Record<string, number> } = d.housekeeping ?? { total: hkActive.length, active: hkActive.length, failed: 0, by_process: {} }
  const isLeit = d.project.kind === 'leit'
  const needsRun = new Set(attention.items.map(t => t.ref_kind === 'run' ? t.ref_id : t.ref_kind === 'proposal' ? d.pending.find((p: Any) => p.id === t.ref_id)?.run_id : undefined).filter(Boolean))
  const juryGates: Any[] = d.pending.filter((p: Any) => !attention.items.some(t => t.ref_id === p.id))
  const pill = attention.items.length ? <Pill text={`${attention.items.length} ${attention.items.length === 1 ? 'decision waits' : 'decisions wait'} on you`} cls="rejected" /> : active.length ? <Pill text={`${plural(active.length, 'run')} working`} cls="running" /> : failed.length ? <Pill text={`${plural(failed.length, 'run')} failed`} cls="failed" /> : <Pill text="idle" cls="" />
  const goal: string = d.project.goal ?? ''
  const reload = () => { q.reload(); attention.reload() }
  return <div>
    <PageHeader
      crumbs={<div className="crumbs"><span><a href="#/projects">Projects</a></span><span>{d.project.display_name}</span></div>}
      title={<><span className="swatch" style={{ background: projectColor(isOrphans ? null : id) }} />{d.project.display_name}</>}
      pill={<>{pill}{isLeit ? <span className="state">Leitprojekt</span> : null}</>}
      meta={<>{plural(active.length, 'run')} working · {plural(work.length, 'run')} of work, {hk.total} housekeeping · {plural(d.personas.length, 'persona')} · spent {money(d.spent_usd)}{isLeit && d.month_spent_usd !== undefined ? ` · this month ${money(d.month_spent_usd)}${d.project.monthly_cap_usd ? ` of ${money(d.project.monthly_cap_usd)}` : ''}` : ''}{d.project.description ? ` · ${d.project.description}` : ''}</>}
      actions={<>{isLeit ? <button onClick={() => setShowStart(s => !s)}>{showStart ? 'Cancel' : 'Start a process'}</button> : null}<button onClick={() => go('meeting/new', { project: id })}>Schedule a meeting</button><button className="primary" onClick={() => go('meeting/new', { project: id, now: '1' })}>Meet now</button></>} />
    {isLeit && showStart && processes.data ? <StartRun processes={processes.data} projects={[d.project]} defaultProject={id} defaultProcess="knowledge-index" onDone={rid => { setShowStart(false); go(`run/${rid}`) }} /> : null}

    <NeedsYou items={attention.items} onDone={reload} where={t => t.where?.process ? <>{t.where.process.name}{t.where.parent ? ` · side task of ${t.where.parent.process}` : ''}</> : null} />
    {juryGates.length ? <p className="small muted" style={{ margin: '-8px 0 16px 17px' }}>Also waiting, not on you: {juryGates.map((p: Any, i: number) => <span key={p.id}>{i ? ', ' : ''}<a href={`#/proposal/${p.id}`}>{p.stage_display} {String(p.gate_type).replace('_', ' ')} gate</a> ({p.votes ? `jury: ${String(p.recommendation ?? 'voted').replace('_', ' ')}` : 'jury not run'}, due {until(p.deadline_at)})</span>)}.</p> : null}
    {!attention.items.length && !isOrphans ? <AllClear>{active.length ? <>{plural(active.length, 'run')} working, the newest moved {rel(active[0]!.updated_at)}.</> : goal ? 'Nothing is running; the company starts the next process from the goal when it has free hands.' : 'Nothing is running, and the project has no goal to work towards.'}</AllClear> : null}

    {isOrphans ? null : <div className="sect">
      <div className="sect-h"><h2>Goal</h2></div>
      {goal ? <p style={{ margin: 0, maxWidth: '90ch' }}>{firstSentence(goal)}{firstSentence(goal).length < plain(goal).length ? <span className="muted"> {plain(goal).slice(firstSentence(goal).length).trim().split(/(?<=[.!?])\s/)[0]}</span> : null}</p> : <p className="muted small" style={{ margin: 0 }}>No goal: the company does not start work here on its own.</p>}
      <Fold label={goal ? 'Full goal, and how the company drives it' : 'Give this project a goal'} hint={goal ? <>{plain(goal).length} characters · edit</> : none}><GoalPanel project={d.project} reload={q.reload} /></Fold>
    </div>}
    {isLeit ? <LeitPanel project={d.project} overview={d} reload={q.reload} /> : null}

    <div className="sect">
      <div className="sect-h"><h2>Work <span className="muted">{active.length ? plural(active.length, 'run') : ''}</span></h2>{!isLeit ? <a className="small" href="#/projects">Start a process</a> : null}</div>
      {active.map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} needsYou={needsRun.has(r.id)} />)}
      {failed.map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} needsYou={needsRun.has(r.id)} />)}
      {!active.length && !failed.length ? <div className="muted small">No process is running here.</div> : null}
    </div>

    <div className="ledger">
      <Fold label="Finished" count={past.length} hint={past.length ? <>{finishedWords(past, proc)} · last {rel(past[0]!.updated_at)}</> : none}>{past.map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} />)}</Fold>
      <Fold label="Housekeeping" count={hk.total} hint={hk.total ? <>{housekeepingWords(hk.by_process)}{hk.active ? ` · ${hk.active} running now` : ''}{hk.failed ? ` · ${hk.failed} failed` : ''}</> : none}>
        {hkActive.length ? hkActive.map(r => <RunLine key={r.id} r={r} process={proc(r.process_id)} />) : <div className="muted small">None running now. Finished housekeeping is on each run's page, under "This run over time".</div>}
      </Fold>
      <LazyFold label="What happened here" hint="who did what, newest first" tick={tick} load={() => call<{ rows: Any[] }>('projects.activity', { id })}>{x => <ActivityRows rows={x.rows} />}</LazyFold>
      <Fold label="This project over time" hint="runs, gates and meetings on one axis" lazy><Calendar tick={tick} scope={{ project_id: id }} heading={null} /></Fold>
      {d.meetings.length ? <Fold label="Meetings" count={d.meetings.length} hint={<>last: <Clip text={d.meetings[d.meetings.length - 1].title} /></>}><div className="rows">{d.meetings.map((m: Any) => <div key={m.id} className="rowitem" onClick={() => go(`meeting/${m.id}`)}><div><div className="t">{m.title}</div><div className="d">{m.purpose.replace('_', ' ')} · {m.participants.map((p: Any) => p.display_name).join(', ')}</div></div><State v={m.status} /></div>)}</div></Fold> : null}
      {d.personas.length ? <Fold label="Team" count={d.personas.length} hint={d.personas.map((p: Any) => p.role.replace(/_/g, ' ')).join(', ')}><div className="rows">{d.personas.map((p: Any) => <div key={p.id} className="rowitem" onClick={() => go(`persona/${p.id}`)}><div><div className="t">{p.display_name}</div><div className="d">{p.role} · seniority {p.seniority} · {p.memory_count} memories</div></div></div>)}</div></Fold> : null}
      {d.artefacts.length ? <Fold label="Artefacts" count={d.artefacts.length >= 50 ? '50 newest' : d.artefacts.length} hint={<>latest: <Clip text={d.artefacts[0].title} />, {rel(d.artefacts[0].created_at)}</>}><div className="rows">{d.artefacts.map((a: Any) => <div key={a.id} className="rowitem" onClick={() => go(`artefact/${a.id}`)}><div><div className="t"><Clip text={a.title} /></div><div className="d">{a.kind} · {a.stage_id} · {String(a.created_by).split(':')[0]} · {rel(a.created_at)}</div></div></div>)}</div></Fold> : null}
      {/* These panels fetch when they mount, and what they fetch is heavy (on the box: 560 KB of messages, 1.4 MB of
          memories): they mount when opened, unless the link that brought us here points inside one. */}
      {!isOrphans ? <Fold label="Workspace and writes" hint="the project folder, held writes, protected folders" lazy defaultOpen={Boolean(focusWrite)}><WorkspacePanel projectId={id} tick={tick} {...(focusWrite ? { focusWrite } : {})} /></Fold> : null}
      {!isOrphans ? <Fold label="Templates" hint="the company's, adapted for this project" lazy><TemplateList tick={tick} projectId={id} /></Fold> : null}
      {!isOrphans && !isLeit ? <Fold label="Collaboration" hint="who may talk to whom, and what was said" lazy><Collaboration projectId={id} tick={tick} /></Fold> : null}
      {!isOrphans ? <Fold label="Memories" hint="what the personas here remember" lazy><Memories projectId={id} tick={tick} /></Fold> : null}
    </div>
    {!isOrphans ? <p className="small muted" style={{ marginTop: 28 }}><a onClick={() => { const c = window.prompt(`Remove project ${id} with all its runs, meetings, artefacts, personas and memories? Audit, decisions and costs stay. Type the project id to confirm.`); if (c === id) act.run(() => call('projects.remove', { id, confirm: c, reason: 'removed from the console' }), () => go('projects')) }}>Remove this project…</a>{act.error ? <span className="error"> {act.error}</span> : null}</p> : null}
  </div>
}
/** "7 experiment series · 1 deliverable · 10 process changes": what a project's finished work was. */
function finishedWords(runs: Any[], proc: (id: string) => Any | undefined): string {
  const by = new Map<string, number>()
  for (const r of runs) by.set(r.process_id, (by.get(r.process_id) ?? 0) + 1)
  return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id, n]) => `${n} ${(proc(id)?.display_name ?? id).toLowerCase()}`).join(' · ')
}
/** The rows of "What happened here", each a click into the work behind it. */
function ActivityRows({ rows }: { rows: Any[] }) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, 25)
  const href = (r: Any) => r.meeting_id ? `#/meeting/${r.meeting_id}` : r.proposal_id ? `#/proposal/${r.proposal_id}` : r.artefact_id ? `#/artefact/${r.artefact_id}` : r.run_id ? `#/run/${r.run_id}${r.stage_id ? `?stage=${r.stage_id}` : ''}` : ''
  if (!rows.length) return <div className="muted small">Nothing has happened in this project yet. Give it a goal (or hold a meeting about it) and the company starts working.</div>
  return <><div className="rows">{shown.map((r, i) => { const to = href(r); return <div key={i} className={`rowitem${to ? '' : ' static'}`} onClick={to ? () => { location.hash = to.slice(1) } : undefined}>
    <div><div className="t"><Clip text={r.text} /></div><div className="d">{rel(r.at)} · <a href={`#/persona/${r.actor}`} onClick={e => e.stopPropagation()}>{String(r.actor).split(':')[0]}</a>{r.stage_id ? ` · ${r.stage_id}` : ''}</div></div>
    <State v={r.kind} />
  </div> })}</div>
  {rows.length > shown.length ? <button className="quiet" onClick={() => setAll(true)}>Show the other {rows.length - shown.length}</button> : null}</>
}

// ---- proposal ------------------------------------------------------------------------
/** A proposal has exactly one view: the run page with its gate selected. This route only resolves the run and forwards. */
function Proposal({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('proposals.get', { id }), [id, tick])
  useEffect(() => { if (q.data) location.replace(`#/run/${q.data.run_id}/gate/${q.data.stage_id}?proposal=${id}`) }, [q.data, id])
  if (q.error) return <div className="error">{q.error}</div>
  if (!q.data) return <div className="muted">Loading…</div>
  const p = q.data
  return <div><Crumbs runId={p.run_id} tick={tick} extra={[{ label: `gate after ${p.stage_id}` }]} /><div className="header" style={{ marginBottom: 8 }}><div><div className="title">Gate after {p.payload.stage_display}</div><div className="meta">{p.process_id} · <a href={`#/run/${p.run_id}/gate/${p.stage_id}`}>open in the run</a></div></div><State v={p.status} /></div><GateDetail proposal={p} reload={q.reload} onDecided={rid => go(`run/${rid}`)} /></div>
}

// ---- people --------------------------------------------------------------------------
function People({ tick }: { tick: number }) {
  const personas = useAsync(() => call<Any[]>('personas.list'), [tick])
  const roles = useAsync(() => call<Any[]>('roles.list'), [tick])
  const projects = useAsync(() => call<Any[]>('projects.list'), [tick])
  const [filter, setFilter] = useState('')
  const [showNew, setShowNew] = useState(false)
  const list = (personas.data ?? []).filter(p => !filter || [p.id, p.display_name, p.role, p.project_id].some(v => String(v).toLowerCase().includes(filter.toLowerCase())))
  return <div>
    <div className="row between"><h2>People</h2><button className="primary" onClick={() => setShowNew(s => !s)}>{showNew ? 'Cancel' : 'Add a persona'}</button></div>
    {showNew ? <NewPersona roles={roles.data ?? []} projects={projects.data ?? []} onDone={() => setShowNew(false)} /> : null}
    <div className="filter"><input placeholder="Filter by name, role or project" value={filter} onChange={e => setFilter(e.target.value)} /></div>
    <div className="rows">{list.map(p => <div key={p.id} className="rowitem" onClick={() => go(`persona/${p.id}`)}><div><div className="t">{p.display_name} <span className="faint">{p.role}</span></div><div className="d"><span className="swatch" style={{ background: projectColor(p.project_id) }} />{p.project_id} · seniority {p.seniority} · {p.tier ? `tier ${p.tier}` : p.model ?? 'default model'} · {p.memory_count} memories</div></div></div>)}{list.length === 0 ? <div className="empty">No personas yet. They are created automatically when a project run needs a role, or add one here.</div> : null}</div>
    <details className="disclosure" style={{ marginTop: 16 }}><summary>Roles ({roles.data?.length ?? 0})</summary><div>{(roles.data ?? []).map(r => <details key={r.role} className="disclosure"><summary>{r.display_name} <span className="faint">{r.tools.join(', ') || 'no harness tools'}</span></summary><div><pre className="small wrap" style={{ background: 'var(--paper-2)', padding: 8 }}>{r.persona_md}</pre></div></details>)}<button className="quiet" onClick={() => call('roles.reload')}>Reload role files and guidelines</button></div></details>
  </div>
}

function NewPersona({ roles, projects, onDone }: { roles: Any[]; projects: Any[]; onDone: () => void }) {
  const [f, setF] = useState({ role: 'scientific', project_id: projects[0]?.id ?? '', character_id: '', display_name: '', seniority: '2', character_md: '' })
  const act = useAction()
  return <div className="form" style={{ margin: '10px 0 16px' }}>
    <div className="row"><label style={{ flex: 1 }}>Role<select value={f.role} onChange={e => setF({ ...f, role: e.target.value })}>{roles.map(r => <option key={r.role} value={r.role}>{r.display_name}</option>)}</select></label><label style={{ flex: 1 }}>Project<input list="projects2" value={f.project_id} onChange={e => setF({ ...f, project_id: e.target.value })} /><datalist id="projects2">{projects.map(p => <option key={p.id} value={p.id} />)}</datalist></label></div>
    <div className="row"><label style={{ flex: 1 }}>Handle (used as @mention)<input value={f.character_id} onChange={e => setF({ ...f, character_id: e.target.value })} placeholder="dr-aris" /></label><label style={{ flex: 1 }}>Display name<input value={f.display_name} onChange={e => setF({ ...f, display_name: e.target.value })} /></label><label style={{ width: 110 }}>Seniority 1–5<input value={f.seniority} onChange={e => setF({ ...f, seniority: e.target.value })} /></label></div>
    <label>Character notes (optional)<textarea value={f.character_md} onChange={e => setF({ ...f, character_md: e.target.value })} /></label>
    <div className="row"><button className="primary" disabled={act.busy || !f.project_id || !f.character_id} onClick={() => act.run(() => call('personas.create', { ...f, seniority: Number(f.seniority) || 1 }), onDone)}>Add persona</button>{act.error ? <span className="error">{act.error}</span> : null}</div>
  </div>
}

function Persona({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('personas.activity', { id }), [id, tick])
  const [query, setQuery] = useState('')
  const [recall, setRecall] = useState<Any | null>(null)
  const [mem, setMem] = useState({ title: '', content: '' })
  const [showPrompt, setShowPrompt] = useState(false)
  const act = useAction()
  if (q.error) return <div className="error">{q.error}</div>
  if (!q.data) return <div className="muted">Loading…</div>
  const { persona: p, artefacts, steps, votes, turns, spent_usd, tiers, model_requests } = q.data as Any
  const tierIdx = (tiers as Any[]).findIndex((t: Any) => t.name === p.tier)
  return <div>
    <div className="crumbs"><span><a href="#/people">People</a></span><span>{p.display_name}</span></div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">{p.display_name}</div><div className="meta">Role <a href={`#/role/${p.role}`} title="What this role is, its tools and shared system prompt">{p.role}</a> · project <a href={`#/project/${p.project_id}`}>{p.project_id}</a> · seniority {p.seniority} · <a href="#prompt" onClick={e => { e.preventDefault(); setShowPrompt(x => !x) }} title="This persona's own system prompt">persona {p.id}</a> v{p.persona_version} · <a href={`#/library/guidelines/${p.guideline_hash}`} title="The company guidelines this persona was created with">guidelines {p.guideline_hash}</a>{p.model ? ` · ${p.provider}/${p.model}` : ''}</div></div><span className="small muted">spent {fmtUsd(spent_usd)}</span></div>
    {showPrompt ? <PersonaPrompt id={id} /> : null}
    <p className="small muted">{artefacts.length} artefacts · {steps.length} steps · {votes.length} votes · {turns.length} meeting turns · {p.memory_count} memories</p>
    <div className="section" style={{ paddingTop: 6 }}>
      <div className="row"><span className="small muted">Model tier</span>{(tiers as Any[]).map((t: Any, i: number) => <span key={t.name} className={`state ${t.name === p.tier ? 'approved' : ''}`} title={`${t.provider}/${t.model}${t.description ? ` — ${t.description}` : ''}`}>{t.name}{i < (tiers as Any[]).length - 1 ? '' : ''}</span>)}<span className="faint small">{p.provider}/{p.model} · set by {p.tier_source}</span></div>
      <div className="row" style={{ marginTop: 6 }}>
        <button disabled={act.busy || tierIdx <= 0} onClick={() => act.run(() => call('models.request', { id, direction: 'down', reason: 'human decision', actor: 'human' }), q.reload)}>Demote</button>
        <button disabled={act.busy || tierIdx < 0 || tierIdx >= (tiers as Any[]).length - 1} onClick={() => act.run(() => call('models.request', { id, direction: 'up', reason: 'human request', actor: 'human' }), q.reload)}>Request promotion</button>
        <select style={{ width: 160 }} value={p.tier ?? ''} onChange={e => act.run(() => call('models.set_tier', { id, tier: e.target.value, reason: 'set from console' }), q.reload)}><option value="" disabled>Set tier directly</option>{(tiers as Any[]).map((t: Any) => <option key={t.name} value={t.name}>{t.name} — {t.provider}/{t.model}</option>)}</select>
      </div>
      {act.error ? <div className="error" style={{ marginTop: 6 }}>{act.error}</div> : null}
      {(model_requests as Any[]).length ? <div style={{ marginTop: 8 }}>{(model_requests as Any[]).map((r: Any) => <div key={r.id} className="small" style={{ padding: '6px 0', borderTop: '1px solid var(--rule-2)' }}><State v={r.status} /> {r.direction === 'up' ? 'promotion' : 'demotion'} {r.from_tier} → {r.to_tier} by {r.requested_by}: {r.reason}<div className="faint">{r.budget_view}</div>{r.status === 'pending' ? <div className="row" style={{ marginTop: 4 }}><span className="muted">Waits for {r.decider}.</span><button className="primary" onClick={() => act.run(() => call('models.decide', { id: r.id, outcome: 'approved', decided_by: r.decider, reason: 'approved in console' }), q.reload)}>Approve as {r.decider}</button><button onClick={() => act.run(() => call('models.decide', { id: r.id, outcome: 'rejected', decided_by: r.decider, reason: 'rejected in console' }), q.reload)}>Reject</button></div> : r.decided_by ? <div className="faint">{r.decided_by}: {r.decision_reason}</div> : null}</div>)}</div> : null}
    </div>
    <Memories owner={id} tick={tick} />
    <details className="disclosure"><summary>Memory search and notes</summary><div>
      <div className="row"><input placeholder="What does this persona remember about…" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && query) act.run(async () => setRecall(await call('personas.recall', { id, query }))) }} /><button disabled={!query} onClick={() => act.run(async () => setRecall(await call('personas.recall', { id, query })))}>Recall</button></div>
      {recall ? <div className="small" style={{ marginTop: 8 }}>{(['instance', 'project', 'shared', 'global'] as const).map(k => recall[k].length ? <div key={k}><h3>{k}</h3>{recall[k].map((h: Any) => <div key={h.item.id} style={{ marginBottom: 6 }}><b>{h.item.title}</b> <span className="faint">{h.score.toFixed(2)}</span><div>{h.item.content.slice(0, 300)}</div>{k !== 'shared' ? <button className="quiet" onClick={() => act.run(() => call('personas.promote', { knowledge_id: h.item.id }))}>Promote to the role's shared pool</button> : null}</div>)}</div> : null)}</div> : null}
      <div className="form" style={{ marginTop: 10 }}><input placeholder="Title" value={mem.title} onChange={e => setMem({ ...mem, title: e.target.value })} /><textarea placeholder="Something this persona should remember" value={mem.content} onChange={e => setMem({ ...mem, content: e.target.value })} /><div><button disabled={!mem.title || !mem.content} onClick={() => act.run(() => call('personas.remember', { id, ...mem }), () => setMem({ title: '', content: '' }))}>Remember</button></div></div>
    </div></details>
    <details className="disclosure"><summary>Artefacts ({artefacts.length})</summary><div className="rows">{artefacts.map((a: Any) => <div key={a.id} className="rowitem" onClick={() => go(`artefact/${a.id}`)}><div><div className="t">{a.title}</div><div className="d">{a.kind} · {a.stage_id} · {fmtDate(a.created_at)}</div></div></div>)}</div></details>
    <details className="disclosure"><summary>Jury votes ({votes.length})</summary><div>{votes.map((v: Any, i: number) => <div key={i} className="small" style={{ marginBottom: 6 }}><State v={v.vote} /> <a href={`#/proposal/${v.proposal_id}`}>{v.stage_id}</a>: {v.rationale}</div>)}</div></details>
    <details className="disclosure"><summary>Work ({steps.length} steps)</summary><div>{steps.map((s: Any) => <div key={s.id} className="small" style={{ marginBottom: 8 }}><State v={s.state} /> <a href={`#/run/${s.run_id}?stage=${s.stage_id ?? ''}&step=${s.step_id}`} title="Open this step in its run">{s.step_id}</a> <span className="faint">in {s.process_id ?? 'run'} / {s.stage_id ?? '?'} · {fmtDate(s.started_at)} · {fmtUsd(s.cost_usd)}</span><div className="muted">{s.summary}</div>{s.artefacts?.length ? <div className="faint">Produced: {s.artefacts.map((a: Any, i: number) => <span key={a.id}>{i ? '; ' : ''}<a href={`#/artefact/${a.id}`}>{a.title}</a>{a.kind ? ` (${a.kind})` : ''}</span>)}</div> : null}</div>)}</div></details>
    <details className="disclosure"><summary>Meeting turns ({turns.length})</summary><div>{turns.map((t: Any) => <div key={t.id} className="small" style={{ marginBottom: 6 }}><a href={`#/meeting/${t.meeting_id}`}>{fmtDate(t.created_at)}</a>: {t.text}</div>)}</div></details>
  </div>
}

// ---- meetings ------------------------------------------------------------------------
function Meetings({ tick }: { tick: number }) {
  const q = useAsync(() => call<Any[]>('meetings.list'), [tick])
  const [filter, setFilter] = useState('')
  const list = (q.data ?? []).filter(m => !filter || [m.title, m.purpose, m.project_id, m.status].some(v => String(v ?? '').toLowerCase().includes(filter.toLowerCase())))
  return <div>
    <div className="row between"><h2>Meetings</h2><div className="row"><button onClick={() => go('meeting/new')}>Schedule</button><button className="primary" onClick={() => go('meeting/new', { now: '1' })}>Meet now</button></div></div>
    <div className="filter"><input placeholder="Filter by title, purpose, project or status" value={filter} onChange={e => setFilter(e.target.value)} /></div>
    <div className="rows">{list.map(m => <div key={m.id} className="rowitem" onClick={() => go(`meeting/${m.id}`)}><div><div className="t"><span className="swatch" style={{ background: projectColor(m.project_id) }} />{m.title}</div><div className="d">{m.purpose.replace('_', ' ')} · {m.participants.map((p: Any) => p.display_name).join(', ')} · {m.scheduled_at ? fmtDate(m.scheduled_at) : ago(m.created_at)}{m.status === 'preparing' && m.prep ? ` · prep round ${m.prep.round}/${m.prep.rounds}` : ''}</div></div><State v={m.status} /></div>)}{list.length === 0 ? <div className="empty">No meetings yet.</div> : null}</div>
  </div>
}

function ScheduleMeeting({ query }: { query: Record<string, string> }) {
  const roles = useAsync(() => call<Any[]>('roles.list'), [])
  const personas = useAsync(() => call<Any[]>('personas.list'), [])
  const projects = useAsync(() => call<Any[]>('projects.list'), [])
  const processes = useAsync(() => call<Any[]>('processes.list'), [])
  const [purpose, setPurpose] = useState(query.purpose ?? (query.proposal ? 'gate' : query.run ? 'status' : 'general'))
  const [project, setProject] = useState(query.project ?? '')
  const [processId, setProcessId] = useState(query.process ?? '')
  const [agenda, setAgenda] = useState(query.agenda ?? '')
  const [when, setWhen] = useState(query.at ? toLocalInput(Number(query.at)) : '')
  const purposes = useAsync(() => call<{ id: string; label: string; participants: string[]; agenda: string; needs: string | null }[]>('meetings.purposes'), [])
  const purposeDef = (id: string) => (purposes.data ?? []).find(x => x.id === id)
  const [parts, setParts] = useState<string[]>([])
  const [partsFor, setPartsFor] = useState('')
  // Default participants come from the purpose registry once it is loaded; the user's own edits are kept.
  useEffect(() => { const d = purposeDef(purpose); if (d && partsFor !== purpose) { setParts(d.participants); setPartsFor(purpose) } }, [purpose, purposes.data]) // eslint-disable-line react-hooks/exhaustive-deps
  const act = useAction()
  useEffect(() => { if (!agenda) setAgenda(defaultAgenda(purposeDef(purpose)?.agenda ?? '', processId, project)) }, [purpose, processId, project, purposes.data]) // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (a: string) => setParts(p => p.includes(a) ? p.filter(x => x !== a) : [...p, a])
  const payload = () => ({ agenda_md: agenda, participants: parts, purpose, ...(project ? { project_id: project } : {}), ...(query.run ? { linked_run_id: query.run } : {}), ...(query.proposal ? { linked_proposal_id: query.proposal } : {}), ...(processId ? { linked_process_id: processId } : {}), ...(query.guideline ? { linked_guideline_id: query.guideline } : {}), ...(query.template ? { linked_template_id: query.template } : {}), ...(when ? { scheduled_at: new Date(when).getTime() } : {}) })
  const projectPersonas = (personas.data ?? []).filter(p => p.project_id !== 'company' && (!project || p.project_id === project))
  return <div>
    <div className="crumbs"><span><a href="#/meetings">Meetings</a></span><span>New meeting</span></div>
    <h2>New meeting</h2>
    <div className="form" style={{ marginTop: 10 }}>
      <label>Purpose<select value={purpose} onChange={e => setPurpose(e.target.value)}>{(purposes.data ?? [{ id: purpose, label: purpose }]).map(x => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
      <div className="row">
        <label style={{ flex: 1 }}>Project<input list="projects3" value={project} onChange={e => setProject(e.target.value)} placeholder={purposeDef(purpose)?.needs === 'project' ? 'new project id' : 'optional'} /><datalist id="projects3">{(projects.data ?? []).map(p => <option key={p.id} value={p.id} />)}</datalist></label>
        {(purposeDef(purpose)?.needs ?? (purpose === 'process_change' ? 'process' : null)) === 'process' ? <label style={{ flex: 1 }}>Process<select value={processId} onChange={e => setProcessId(e.target.value)}><option value="">choose</option>{(processes.data ?? []).map(p => <option key={p.id} value={p.id}>{p.display_name} v{p.version}</option>)}</select></label> : null}
        <label style={{ width: 230 }}>When (empty = now)<input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label>
      </div>
      {query.guideline ? <div className="small muted">Linked to guideline {query.guideline} — the participants receive its current text.</div> : null}{query.template ? <div className="small muted">Linked to template {query.template} — the participants receive its current text.</div> : null}
      {query.run ? <div className="small muted">Linked to run {query.run}{query.proposal ? ` and proposal ${query.proposal}` : ''} — the participants receive its state and artefacts.</div> : null}
      {roles.error || personas.error ? <div className="error">Could not load who can be invited: {roles.error || personas.error}. <a onClick={() => { roles.reload(); personas.reload() }}>Retry</a></div> : null}
      {roles.loading && !roles.data ? <div className="small muted">Loading roles…</div> : null}
      <label>Company staff <span className="faint">one persona each, across all projects</span><div className="chips">{(roles.data ?? []).filter(r => r.scope === 'company').map(r => <button key={r.role} className={parts.includes(r.role) ? 'on' : ''} onClick={() => toggle(r.role)}>{r.display_name}</button>)}</div></label>
      <label>Roles <span className="faint">{project ? `inviting a role brings its persona on ${project}, created now if the project has none yet` : 'a persona of that role is created for the project once it exists; until then the role speaks as itself'}</span><div className="chips">{(roles.data ?? []).filter(r => r.scope !== 'company' && r.role !== 'general').map(r => <button key={r.role} className={parts.includes(r.role) ? 'on' : ''} onClick={() => toggle(r.role)}>{r.display_name}</button>)}</div></label>
      {projectPersonas.length ? <label>{project ? `People on ${project}` : 'Existing people'} <span className="faint">specific personas, with their memory</span><div className="chips">{projectPersonas.map(p => <button key={p.id} className={parts.includes(p.id) ? 'on' : ''} onClick={() => toggle(p.id)}>{p.display_name} <span className="faint">{p.role} · {p.project_id}</span></button>)}</div></label> : null}
      <label>Agenda<textarea style={{ minHeight: 120 }} value={agenda} onChange={e => setAgenda(e.target.value)} /></label>
      <div className="row">
        <button className="primary" disabled={act.busy || !agenda || !parts.length} onClick={() => act.run(async () => { const r = await call<Any>('meetings.meet_now', payload()); go(`meeting/${r.meeting.id}`) })}>Meet now</button>
        <button disabled={act.busy || !agenda || !parts.length} onClick={() => act.run(async () => { const r = await call<Any>('meetings.schedule', payload()); go(`meeting/${r.meeting.id}`) })}>Schedule{when ? ` for ${new Date(when).toLocaleString()}` : ''}</button>
        <span className="faint small">Meet now starts immediately; the participants prepare their pre-reads while you talk.</span>
      </div>
      {act.error ? <div className="error">{act.error}</div> : null}
    </div>
  </div>
}

function defaultAgenda(template: string, processId: string, project: string): string {
  return template.replace(' for {process}', processId ? ` for ${processId}` : '').replace(' "{project}"', project ? ` "${project}"` : '').replace('{process}', processId).replace('{project}', project)
}
function toLocalInput(ts: number): string { const d = new Date(ts); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16) }

interface LiveTurn { id: string; speaker: string; display_name?: string; text: string; streaming: boolean; private?: boolean }

interface TraceEvent { ts: number; label: string; kind: 'tool' | 'result'; name: string; detail: string }
interface JobTrace { streams: Record<string, string>; events: TraceEvent[]; sessions: Record<string, string> }

/** One background worker: who started it, the task, and on click exactly what it is doing right now. */
function WorkerRow({ job, who, onEvent }: { job: Any; who: string; onEvent: EventSink }) {
  const [open, setOpen] = useState(false)
  return <div className="worker">
    <div className="small" style={{ padding: '5px 0' }}>
      <b>{who}</b> <span className="muted">{job.kind === 'meeting-prepare' ? (job.status === 'done' ? 'prepared' : 'is preparing') : job.status === 'done' ? 'delegated, finished' : job.status === 'failed' ? 'delegated, failed' : 'delegated'} · {job.status === 'running' || job.status === 'queued' ? 'started' : 'ended'} {fmtTime(job.status === 'running' || job.status === 'queued' ? job.created_at : job.updated_at)}</span>{job.error ? <div className="error">{job.error}</div> : null}
      <div>{job.title}</div>
      {job.ref?.task && job.ref.task !== job.title ? <div className="muted wrap">{job.ref.task}</div> : null}
      <a onClick={() => setOpen(o => !o)}>{open ? 'Hide what it is doing' : 'Show what it is doing'}</a>
      {job.agent_session_id ? <> · <a href={`/?session=${job.agent_session_id}`} target="_blank" rel="noreferrer">harness session</a></> : null}
    </div>
    {open ? <WorkerTrace jobId={job.id} onEvent={onEvent} /> : null}
  </div>
}

/** Live view of a worker: streamed text per agent, tool calls with arguments, tool results. Loads the history, then follows `job/trace` events. */
function WorkerTrace({ jobId, onEvent }: { jobId: string; onEvent: EventSink }) {
  const [trace, setTrace] = useState<JobTrace>({ streams: {}, events: [], sessions: {} })
  const [status, setStatus] = useState('')
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let alive = true
    void call<{ job: Any; trace: JobTrace | null }>('jobs.trace', { id: jobId }).then(r => { if (!alive) return; setTrace(r.trace ?? { streams: {}, events: [], sessions: {} }); setStatus(r.job?.status ?? ''); setLoaded(true) }).catch(() => setLoaded(true))
    return () => { alive = false }
  }, [jobId])
  useEffect(() => onEvent(e => {
    if (e.type === 'job/trace' && e.payload.job_id === jobId) {
      const label = String(e.payload.label ?? 'worker')
      if (typeof e.payload.delta === 'string') setTrace(t => ({ ...t, streams: { ...t.streams, [label]: (t.streams[label] ?? '') + e.payload.delta } }))
      else if (e.payload.event) setTrace(t => ({ ...t, events: [...t.events, e.payload.event as TraceEvent].slice(-400) }))
    } else if ((e.type === 'job/done' || e.type === 'job/failed') && e.payload.job_id === jobId) setStatus(e.type === 'job/done' ? 'done' : 'failed')
  }), [jobId, onEvent])
  const labels = [...new Set([...Object.keys(trace.streams), ...trace.events.map(ev => ev.label)])]
  if (!loaded) return <div className="small muted">Loading…</div>
  if (!labels.length) return <div className="small muted" style={{ padding: '4px 0 8px' }}>Nothing yet: the worker has not produced text or called a tool.</div>
  return <div className="tracebox">
    {labels.map(label => <div key={label} className="tracelane">
      <div className="small muted">{label}{trace.sessions[label] ? <> · <a href={`/?session=${trace.sessions[label]}`} target="_blank" rel="noreferrer">session</a></> : null}{status && status !== 'running' ? ` · ${status}` : ''}</div>
      {trace.events.filter(ev => ev.label === label).map((ev, i) => <div key={i} className={`traceev ${ev.kind}`}><span className="state">{ev.kind === 'tool' ? 'calls' : 'got'}</span> <b>{ev.name}</b> <span className="mono wrap">{ev.detail}</span></div>)}
      {trace.streams[label] ? <div className={`text ${status === 'running' || !status ? 'streaming' : ''}`}><Markdown text={trace.streams[label]!} /></div> : null}
    </div>)}
  </div>
}

/** What a participant owes the room: a Pre-read artefact (`preparing`), or a message in this conversation. */
type WorkState = 'preparing' | 'thinking' | 'writing'
const workLabel = (s: WorkState): string => s === 'writing' ? 'is writing' : s === 'preparing' ? 'is preparing a pre-read' : 'is thinking'

function MeetingRoom({ id, onEvent }: { id: string; tick: number; onEvent: EventSink }) {
  // The room refetches on its own events only (turns, jobs, artefacts of this meeting), not on the console-wide tick:
  // a live round produces a durable event per turn and per ledger line across the company, and every one used to
  // reload the whole transcript, people and artefacts.
  const [mtick, setMtick] = useState(0)
  const d = useAsync(() => call<Any>('meetings.get', { id }), [id, mtick])
  const [live, setLive] = useState<Record<string, LiveTurn>>({})
  const [busy, setBusy] = useState(false)
  // Who is working on an answer right now, and since when: a live round is minutes of silence on a local model, and
  // the room must say "Jonas is thinking, 40 s" rather than look stale.
  const [working, setWorking] = useState<Record<string, { state: WorkState; since: number }>>({})
  const [clock, setClock] = useState(Date.now())
  // Direct-message mode: the actor selected in the people bar; null = the shared meeting channel.
  const [dm, setDm] = useState<string | null>(null)
  const people = useAsync(() => call<Any>('meetings.people', { id }), [id, mtick])
  // Seed from the server: the events that say who is working are ephemeral, so a console opened mid-round would
  // otherwise show a silent room until the next one.
  useEffect(() => {
    const rows = (d.data as { working?: { actor: string; state: WorkState; since: number }[] } | undefined)?.working
    if (rows) setWorking(Object.fromEntries(rows.map(w => [w.actor, { state: w.state, since: w.since }])))
  }, [d.data])
  const act = useAction()
  const bottom = useRef<HTMLDivElement>(null)
  useEffect(() => { setLive({}); setWorking({}); setDm(null) }, [id])
  // One tick a second, and only while somebody is working: the elapsed times move, nothing else re-renders.
  useEffect(() => {
    if (!Object.keys(working).length) return
    const t = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(t)
  }, [working])
  useEffect(() => {
    // Token deltas are coalesced per animation frame: one state update per frame instead of one per token.
    const pending = new Map<string, string>()
    let frame: number | undefined
    const flush = () => { frame = undefined; if (!pending.size) return; const add = new Map(pending); pending.clear(); setLive(l => { const next = { ...l }; for (const [tid, delta] of add) { const t = next[tid]; if (t) next[tid] = { ...t, text: t.text + delta } } return next }) }
    let reloadTimer: ReturnType<typeof setTimeout> | undefined
    const reload = () => { if (!reloadTimer) reloadTimer = setTimeout(() => { reloadTimer = undefined; setMtick(t => t + 1) }, 300) }
    const off = onEvent(e => {
      const mine = e.ref_id === id || e.payload.meeting_id === id
      if (!mine) return
      if (e.type === 'meeting/turn-start') {
        setLive(l => ({ ...l, [String(e.payload.turn_id)]: { id: String(e.payload.turn_id), speaker: String(e.payload.speaker), display_name: String(e.payload.display_name), text: '', streaming: true, private: Boolean(e.payload.private) } }))
        setWorking(w => ({ ...w, [String(e.payload.speaker)]: { state: 'writing', since: w[String(e.payload.speaker)]?.since ?? Date.now() } }))
      } else if (e.type === 'meeting/turn-delta') { pending.set(String(e.payload.turn_id), (pending.get(String(e.payload.turn_id)) ?? '') + String(e.payload.delta)); if (frame === undefined) frame = requestAnimationFrame(flush) }
      else if (e.type === 'meeting/turn') { setLive(l => { const { [String(e.payload.turn_id)]: _gone, ...rest } = l; return rest }); setWorking(w => { const { [e.actor]: _done, ...rest } = w; return rest }) }
      // A round says who it asked; preparation says who is writing a Pre-read. Both are minutes of work per person.
      else if (e.type === 'meeting/round' || e.type === 'meeting/prep-round-started') {
        // A round ends in a message; preparation ends in a Pre-read artefact. The room says which of the two it waits for.
        const state: WorkState = e.type === 'meeting/round' ? 'thinking' : 'preparing'
        const speakers = ((e.payload.speakers ?? e.payload.speaking) as string[] | undefined) ?? []
        setWorking(w => Object.fromEntries(speakers.map(a => [a, w[a] ?? { state, since: Date.now() }])))
      }
      else if (e.type === 'meeting/round-done' || e.type === 'meeting/prep-round-done' || e.type === 'meeting/ready') setWorking({})
      else if (e.type === 'meeting/pre-read-ready' || e.type === 'meeting/pre-read-unchanged' || e.type === 'meeting/pre-read-failed') setWorking(w => { const { [e.actor]: _done, ...rest } = w; return rest })
      if (!e.ephemeral) reload()
    })
    return () => { off(); if (frame !== undefined) cancelAnimationFrame(frame); if (reloadTimer) clearTimeout(reloadTimer) }
  }, [id, onEvent])
  // Scroll the transcript itself, not the page: the input under it must stay where it is.
  useEffect(() => { const el = bottom.current?.parentElement; if (el) el.scrollTop = el.scrollHeight }, [d.data, live])
  const data = d.data as { meeting: Any; turns: Any[]; deltas: Any[]; artefacts: Any[]; jobs: Any[] } | undefined
  // Derived lists are memoised on the data they come from, so a streaming frame or a click does not rebuild them.
  const artefactTitles = useMemo(() => {
    const map = new Map<string, string>((data?.artefacts ?? []).map(a => [a.id, a.title] as [string, string]))
    for (const t of data?.turns ?? []) for (const a of t.artefact_ids ?? []) if (!map.has(a)) map.set(a, a)
    return map
  }, [data?.artefacts, data?.turns])
  const mentionCandidates: MentionCandidate[] = useMemo(() => [
    ...(data?.meeting.participants ?? []).map((p: Any) => ({ kind: 'person' as const, insert: `@${participantHandle(p)} `, label: p.display_name, detail: `@${participantHandle(p)} · ${p.role}` })),
    ...[...artefactTitles].map(([aid, title]) => ({ kind: 'artefact' as const, insert: `${aid} `, label: title, detail: aid })),
  ], [data?.meeting.participants, artefactTitles])
  // The people who owe the room an answer, longest first: the one that has been at it for four minutes is the one
  // the human wonders about. A speaker whose text is already streaming is shown by its own turn, not here.
  const waiting = useMemo(() => Object.entries(working).filter(([, w]) => w.state !== 'writing').sort((a, b) => a[1].since - b[1].since), [working])
  // Everyone a turn can be addressed to, including the people who have left: memoised, so the blocks stay memoised.
  const allNames = useMemo(() => new Map<string, string>([...(data?.meeting.participants ?? []), ...(data?.meeting.former_participants ?? []), ...(data?.meeting.contributors ?? [])].map((p: Any) => [p.actor as string, p.display_name as string])), [data?.meeting.participants, data?.meeting.former_participants, data?.meeting.contributors])
  const commitments: Any[] = (data?.meeting.commitments ?? []) as Any[]
  const dmCounts = useMemo(() => { const c = new Map<string, number>(); for (const t of data?.turns ?? []) if (t.private) { for (const a of [t.addressed_to, t.speaker]) if (a) c.set(a, (c.get(a) ?? 0) + 1) } return c }, [data?.turns])
  if (d.error) return <div className="error">{d.error}</div>
  if (!data) return <div className="muted">Loading…</div>
  const { meeting: m, turns, deltas, artefacts, jobs } = data
  const name = (actor: string) => actor === 'facilitator' ? 'Facilitator' : m.participants.find((p: Any) => p.actor === actor)?.display_name ?? actor
  const turnNames = allNames
  const activeJobs = jobs.filter(j => j.status === 'running' || j.status === 'queued')
  // Finished workers stay listed for a while so what they did can still be opened.
  const recentJobs = jobs.filter(j => (j.status === 'done' || j.status === 'failed') && j.updated_at > Date.now() - 20 * 60_000).slice(0, 8)
  const listedJobs = [...activeJobs, ...recentJobs]
  const send = async (text: string): Promise<boolean> => { if (!text.trim()) return false; setBusy(true); try { await (dm ? call('meetings.dm', { id, to: dm, text }) : call('meetings.say', { id, text })); return true } catch (e) { void act.run(() => Promise.reject(e)); return false } finally { setBusy(false) } }
  const shown = dm ? turns.filter(t => t.private && (t.addressed_to === dm || t.speaker === dm)) : turns.filter(t => !t.private)
  // One speaker, several turns in a row — the facilitator starting three runs, a persona answering twice — is one
  // block with the name said once, instead of three headers of the same name.
  const groups = shown.reduce<Any[][]>((acc, t) => {
    const last = acc[acc.length - 1]
    if (last && last[0].speaker === t.speaker && Boolean(last[0].private) === Boolean(t.private)) last.push(t)
    else acc.push([t])
    return acc
  }, [])
  const shownLive = Object.values(live).filter(t => dm ? t.private && t.speaker === dm : !t.private)
  const dmPartner = dm ? m.participants.find((p: Any) => p.actor === dm) : null
  const canInvite = !['done', 'cancelled', 'closing'].includes(m.status)
  const invite = (ref: string) => act.run(() => call('meetings.invite', { id, participant: ref }), () => { d.reload(); people.reload() })
  const remove = (ref: string) => act.run(() => call('meetings.remove', { id, participant: ref }), () => { if (dm === ref) setDm(null); d.reload(); people.reload() })
  const canRemove = canInvite && m.participants.length > 1
  const dmCount = (actor: string) => dmCounts.get(actor) ?? 0
  return <div className="room"><div className="roommain">
    <div className="crumbs"><span><a href="#/meetings">Meetings</a></span>{m.project_id ? <span><a href={`#/project/${m.project_id}`}>{m.project_id}</a></span> : null}<span>{m.title}</span></div>
    <div className="header" style={{ marginBottom: 6 }}><div><div className="title">{m.title}</div><div className="meta">{m.purpose.replace('_', ' ')}{m.linked_run_id ? <> · <a href={`#/run/${m.linked_run_id}`}>linked run</a></> : null}{m.linked_proposal_id ? <> · <a href={`#/proposal/${m.linked_proposal_id}`}>proposal</a></> : null} · {m.participants.map((p: Any, i: number) => <span key={p.actor}>{i ? ' ' : ''}<a href={`#/persona/${p.actor}`} title={`${p.role} · open this person`}>@{p.display_name}</a></span>)}</div></div><div className="row"><State v={m.status} /><span className="small muted">{fmtUsd(m.cost_usd)}</span></div></div>
    <div className="toolbar" style={{ marginBottom: 8 }}>
      {m.status === 'scheduled' ? <button disabled={act.busy} onClick={() => act.run(() => call('meetings.prepare', { id }), d.reload)}>Prepare</button> : null}
      {['ready', 'scheduled'].includes(m.status) ? <button className="primary" disabled={act.busy} onClick={() => act.run(() => call('meetings.start', { id }), d.reload)}>Start</button> : null}
      {m.status === 'live' ? <button className="danger" disabled={act.busy} onClick={() => act.run(() => call('meetings.close', { id }), d.reload)}>Close and write minutes</button> : null}
      {!['done', 'cancelled'].includes(m.status) ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('meetings.cancel', { id }), d.reload)}>Cancel meeting</button> : null}
      {['done', 'cancelled'].includes(m.status) ? <button disabled={act.busy} onClick={() => act.run(() => call('meetings.reopen', { id }), d.reload)}>Reopen meeting</button> : null}
      {m.project_id && m.status === 'done' ? <button className="quiet" disabled={act.busy} title="Read the project's goal out of what this meeting said; the company then works towards it on its own" onClick={() => act.run(() => call('meetings.derive_goal', { id }), d.reload)}>Take the project goal from this meeting</button> : null}
      {['done', 'cancelled'].includes(m.status) ? <button className="quiet" disabled={act.busy} title="Deletes the meeting, its turns and its artefacts; it leaves the calendar. The audit, the decisions and the cost stay." onClick={() => { if (confirm(`Remove the meeting "${m.title}" for good? Its turns and artefacts go with it. What it cost stays counted.`)) act.run(() => call('meetings.delete', { id, confirm: id }), () => { location.hash = '#/meetings' }) }}>Remove meeting</button> : null}
    </div>
    {act.error ? <div className="error">{act.error}</div> : null}
    {commitments.length ? <details className="disclosure" open={m.status !== 'done'}><summary>{m.status === 'done' ? 'What this meeting started' : 'What this meeting will start when it closes'} ({commitments.length})</summary><div>
      {commitments.map((c: Any) => <div key={c.id} className="small" style={{ padding: '6px 0', borderBottom: '1px solid var(--rule-2)' }}>
        <State v={c.status} /> {c.kind === 'run'
          ? <>run <b>{c.process_id}</b>{c.budget_cap_usd !== undefined ? ` · cap ${fmtUsd(c.budget_cap_usd)}` : ''}{c.staffing?.length ? ` · ${c.staffing.join(', ')}` : ''} — {c.brief}{c.run_id ? <> · <a href={`#/run/${c.run_id}`}>open the run</a></> : null}</>
          : <><b>{name(c.to)}</b>: {c.task}{c.message_id ? ' · asked' : ''}</>}
        {c.error ? <div className="error">{c.error}</div> : null}
      </div>)}
    </div></details> : m.status === 'done' ? <div className="muted small" style={{ margin: '6px 0' }}>This meeting handed nothing on: no run was started and nobody was asked for anything.</div> : null}
    {listedJobs.length ? <details className="disclosure workers"><summary>{activeJobs.length ? <span className="pulse" /> : null}{activeJobs.length === 1 ? 'One background worker running' : activeJobs.length ? `${activeJobs.length} background workers running` : 'No background worker running'}{recentJobs.length ? ` · ${recentJobs.length} finished recently` : ''}</summary><div>{listedJobs.map(j => <WorkerRow key={j.id} job={j} who={name(j.requested_by)} onEvent={onEvent} />)}</div></details> : null}
    {dmPartner ? <div className="dmbar"><span>Direct message with <b>{dmPartner.display_name}</b>. The other participants do not see this.</span><button className="quiet" onClick={() => setDm(null)}>Back to the meeting</button></div> : null}
    <div className="chat">
      {dm && !shown.length ? <div className="turn system"><div className="who" /><div className="text">No messages yet. Whatever you write here goes only to {dmPartner?.display_name}.</div></div> : null}
      {groups.map(g => <Turn key={g[0].id} turns={g} who={g[0].kind === 'user' ? (g[0].speaker === 'human' ? 'You' : g[0].speaker) : name(g[0].speaker)} names={turnNames} titles={artefactTitles} />)}
      {shownLive.map(t => <div key={t.id} className="turn agent"><div className="who">{t.display_name ?? name(t.speaker)}</div><div className="text streaming plain">{t.text}</div></div>)}
      {!dm && waiting.length ? <div className="turn system"><div className="who" /><div className="text"><span className="pulse" />{waiting.map(([actor, wk]) => `${name(actor)} ${workLabel(wk.state)}, ${elapsed(clock - wk.since)}`).join(' · ')}</div></div> : null}
      <div ref={bottom} />
    </div>
    {m.status === 'live' ? <MentionInput onSubmit={send} disabled={busy} candidates={mentionCandidates} placeholder={dmPartner ? `Message ${dmPartner.display_name} privately` : undefined} /> : <div className="muted small" style={{ marginTop: 8 }}>{m.status === 'done' ? 'This meeting is closed. Reopen it to continue the conversation.' : m.status === 'cancelled' ? 'Cancelled. Reopen it to continue the conversation.' : 'Start the meeting: the room opens on this agenda and the participants speak to it, so you do not have to type it again.'}</div>}
    {deltas.length ? <details className="disclosure" open={m.status === 'done'} style={{ marginTop: 12 }}><summary>Outcomes; guideline changes go to management ({deltas.length})</summary><div>{deltas.map(dl => <div key={dl.id} className="small" style={{ padding: '6px 0', borderBottom: '1px solid var(--rule-2)' }}><span className="state">{dl.kind}</span> <State v={dl.status} /> {dl.content}{dl.run_id ? <> · <a href={`#/run/${dl.run_id}`}>run</a></> : null}</div>)}</div></details> : null}
    {artefacts.length ? <details className="disclosure"><summary>Briefs, deck, minutes and worker results ({artefacts.length})</summary><div>{artefacts.map(a => <LazyArtefact key={a.id} a={a} />)}</div></details> : null}
  </div>
  <aside className="people" aria-label="People">
    <h4>In this meeting</h4>
    <button className={`person ${dm === null ? 'sel' : ''}`} onClick={() => setDm(null)}><span className="pname">Everyone</span><span className="prole">shared channel</span></button>
    {m.participants.map((p: Any) => <button key={p.actor} className={`person ${dm === p.actor ? 'sel' : ''}`} onClick={() => setDm(p.actor)} title={m.status === 'live' ? `Message ${p.display_name} privately` : p.display_name}><span className="pname">{p.display_name}</span><span className="prole">{working[p.actor] ? `${working[p.actor]!.state} · ${elapsed(clock - working[p.actor]!.since)}` : p.role}{dmCount(p.actor) ? ` · ${dmCount(p.actor)} private` : ''}</span><span className="plinks">{p.brief_artefact_id ? <a className="plink" href={`#/artefact/${p.brief_artefact_id}`} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} title="Read this participant's pre-read brief (new tab)">brief</a> : null}<a className="plink" href={`#/persona/${p.actor}`} onClick={e => e.stopPropagation()} title="Open this person">profile</a>{canRemove ? <a className="plink" role="button" onClick={e => { e.stopPropagation(); remove(p.actor) }} title="Remove this person from the meeting; their earlier turns stay in the transcript">remove</a> : null}</span></button>)}
    {m.former_participants?.length ? <><h4>Left the meeting</h4>{m.former_participants.map((p: Any) => <div key={p.actor} className="person static"><span className="pname">{p.display_name}</span><span className="prole">{p.role}</span>{canInvite ? <button className="quiet plink" disabled={act.busy} onClick={() => invite(p.actor)}>Invite back</button> : null}</div>)}</> : null}
    {people.data?.project?.length ? <><h4>In the project, not here</h4>{people.data.project.map((p: Any) => <div key={p.actor} className="person static"><span className="pname">{p.display_name}</span><span className="prole">{p.role_name}</span>{canInvite ? <button className="quiet plink" disabled={act.busy} onClick={() => invite(p.actor)}>Invite</button> : null}</div>)}</> : null}
    {people.data?.company?.length ? <><h4>Elsewhere in the company</h4>{people.data.company.map((p: Any) => <div key={p.actor} className="person static"><span className="pname">{p.display_name}</span><span className="prole">{p.role}{m.project_id ? ' · joins the project' : ''}</span>{canInvite ? <button className="quiet plink" disabled={act.busy} onClick={() => invite(p.actor)}>Invite</button> : null}</div>)}</> : null}
  </aside></div>
}

/**
 * What one speaker said in a row: the name and the time once, then every turn of the block. Memoised, so the
 * transcript does not re-render while someone types or a colleague streams.
 */
const Turn = memo(function Turn({ turns, who, names, titles }: { turns: Any[]; who: string; names: Map<string, string>; titles: Map<string, string> }) {
  const first = turns[0]
  const session = turns.map(t => t.agent_session_id).find(Boolean)
  return <div className={`turn ${first.kind}`}>
    <div className="who">{who}<div className="faint">{fmtTime(first.created_at)}{turns.length > 1 ? ` · ${turns.length} messages` : ''}{session ? <> · <a href={`/?session=${session}`} target="_blank" rel="noreferrer">session</a></> : null}</div></div>
    {turns.map(t => <TurnText key={t.id} t={t} names={names} titles={titles} />)}
  </div>
})

/** One turn inside a block. A crosstalk turn says which colleague it answers, by name. */
const TurnText = memo(function TurnText({ t, names, titles }: { t: Any; names: Map<string, string>; titles: Map<string, string> }) {
  const text = useMemo(() => linkArtefacts(t.text, titles), [t.text, titles])
  const to = t.kind === 'crosstalk' && t.addressed_to ? names.get(t.addressed_to) ?? t.addressed_to : ''
  return <div className={`text ${t.kind}`}>{to ? <span className="to">to {to} ·</span> : null}<Markdown text={text} /></div>
})

/** An artefact of the meeting: the body is fetched and rendered when its row is opened, not with the room. */
function LazyArtefact({ a }: { a: Any }) {
  const [open, setOpen] = useState(false)
  const body = useAsync(() => open ? call<Any>('artefacts.get', { id: a.id }) : Promise.resolve(undefined), [a.id, open])
  return <details id={`art-${a.id}`} className="disclosure" onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
    <summary>{a.title} <span className="faint">{a.kind} · {a.created_by}{a.chars ? ` · ${a.chars.toLocaleString()} chars` : ''}</span></summary>
    <div>{!open ? null : body.error ? <div className="error">{body.error}</div> : body.data ? <ArtefactBody kind={body.data.kind} content={body.data.content} /> : <div className="muted small">Loading…</div>}</div>
  </details>
}

/** Mention handle as the server resolves it: the character id, or the role for the auto-created default character. */
function participantHandle(p: Any): string {
  const parts = String(p.actor).split(':')
  const character = parts.length >= 3 ? parts.slice(2).join(':') : undefined
  return character && character !== 'default' ? character : String(p.role)
}

/** Turn text with artefact ids turned into links that open the artefact in a new tab. */
/** Artefact ids in free text become markdown links (title as label) so the Markdown renderer shows them clickable. */
function linkArtefacts(text: string, artefacts: Map<string, string>): string {
  return (text ?? '').replace(/(^|[^\w/[(])(art_[0-9a-f]{6,})\b(?![^\]]*\]\()/g, (_m, pre: string, id: string) => `${pre}[${(artefacts.get(id) ?? id).replace(/[[\]]/g, '')}](#/artefact/${id})`)
}

interface MentionCandidate { kind: 'person' | 'artefact'; insert: string; label: string; detail: string }

/**
 * Chat input with @ completion: typing @ lists participants and artefacts; arrows move, Enter or Tab inserts, Escape closes.
 * Owns its draft: a keystroke re-renders this leaf, not the room and its transcript. `onSubmit` resolves true when the
 * message went out; the draft is cleared then.
 */
function MentionInput({ onSubmit, disabled, candidates, placeholder }: { onSubmit: (text: string) => Promise<boolean>; disabled: boolean; candidates: MentionCandidate[]; placeholder?: string }) {
  const ref = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState('')
  const [caret, setCaret] = useState(0)
  const [sel, setSel] = useState(0)
  const [closed, setClosed] = useState(false)
  const before = value.slice(0, caret)
  const m = /(^|\s)@([\w:.-]*)$/.exec(before)
  const q = m ? m[2].toLowerCase() : null
  const hits = q === null || closed ? [] : candidates.filter(c => !q || c.label.toLowerCase().includes(q) || c.detail.toLowerCase().includes(q) || c.insert.toLowerCase().includes(q)).slice(0, 8)
  const pick = (c: MentionCandidate) => {
    const start = caret - (m ? m[2].length + 1 : 0)
    const next = value.slice(0, start) + c.insert + value.slice(caret)
    setValue(next)
    const pos = start + c.insert.length
    requestAnimationFrame(() => { ref.current?.setSelectionRange(pos, pos); setCaret(pos) })
  }
  const submit = async () => { if (!value.trim() || disabled) return; if (await onSubmit(value)) { setValue(''); setCaret(0) } }
  useEffect(() => { setSel(0); setClosed(false) }, [q])
  return <div className="row" style={{ marginTop: 10 }}><div className="mention">
    <input ref={ref} autoFocus placeholder={placeholder ?? 'Ask or say something. Type @ to address a participant or point at an artefact.'} value={value} disabled={disabled}
      onChange={e => { setValue(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length) }}
      onSelect={e => setCaret((e.target as HTMLInputElement).selectionStart ?? 0)}
      onKeyDown={e => {
        if (hits.length) {
          if (e.key === 'ArrowDown') { e.preventDefault(); setSel(s => (s + 1) % hits.length); return }
          if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => (s - 1 + hits.length) % hits.length); return }
          if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(hits[sel]); return }
          if (e.key === 'Escape') { e.preventDefault(); setClosed(true); return }
        }
        if (e.key === 'Enter') void submit()
      }} />
    {hits.length ? <ul className="popup" role="listbox">{hits.map((c, i) => <li key={c.kind + c.insert} role="option" aria-selected={i === sel} className={i === sel ? 'sel' : ''} onMouseDown={e => { e.preventDefault(); pick(c) }}><span className="k">{c.kind}</span><span>{c.label}</span><span className="faint">{c.detail}</span></li>)}</ul> : null}
  </div><button className="primary" disabled={disabled || !value.trim()} onClick={() => void submit()}>Send</button></div>
}

// ---- audit ---------------------------------------------------------------------------
/**
 * One log of everything the company did: the audit chain (what happened) and the LLM traffic (what was actually sent
 * to a model and what came back, read from the harness's own session log). Per-kind toggles decide what is shown; an
 * LLM row opens into its messages, filtered by the same toggles.
 */
const LLM_KINDS = ['request', 'prompt', 'reasoning', 'answer', 'tool_call', 'tool_result', 'usage', 'approval', 'error'] as const
type LlmKind = (typeof LLM_KINDS)[number]
const KIND_LABEL: Record<LlmKind, string> = { request: 'request', prompt: 'prompt', reasoning: 'reasoning', answer: 'answer', tool_call: 'tool call', tool_result: 'tool result', usage: 'usage', approval: 'approval', error: 'error' }
/** Reuse the transcript's role styling: the kinds are ours, the look is the gate inspector's. */
const KIND_CLASS: Record<LlmKind, string> = { request: 'system', prompt: 'user', reasoning: 'reasoning', answer: 'assistant', tool_call: 'tool-call', tool_result: 'tool-result', usage: 'usage', approval: 'approval', error: 'error' }

const AUDIT_PAGE = 100
/**
 * The audit log, a page at a time. The newest page loads with the tab; a durable event fetches only what is newer
 * than the top row; "older" fetches the page below the bottom one. It used to reload the last 400 rows on every event.
 */
function useAuditLog(onEvent: EventSink): { rows: Any[]; error: string; older: () => void; more: boolean; loading: boolean } {
  const [rows, setRows] = useState<Any[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [more, setMore] = useState(true)
  const fetch = useCallback(async (params: Record<string, unknown>, place: 'newer' | 'older') => {
    setLoading(true)
    try {
      const got = await call<Any[]>('audit.list', { ...params, limit: AUDIT_PAGE, desc: true })
      setError('')
      if (place === 'older' && got.length < AUDIT_PAGE) setMore(false)
      setRows(cur => { const seen = new Set(cur.map(r => r.seq)); const fresh = got.filter(r => !seen.has(r.seq)); return place === 'newer' ? [...fresh, ...cur] : [...cur, ...fresh] })
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setLoading(false) }
  }, [])
  useEffect(() => { setRows([]); setMore(true); void fetch({}, 'newer') }, [fetch])
  const top = useRef<number>(0); top.current = rows.reduce((m, r) => Math.max(m, r.seq as number), 0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = onEvent(e => { if (e.ephemeral) return; if (!timer) timer = setTimeout(() => { timer = undefined; void fetch(top.current ? { since_seq: top.current } : {}, 'newer') }, 400) })
    return () => { off(); if (timer) clearTimeout(timer) }
  }, [onEvent, fetch])
  const bottom = rows.reduce((m, r) => Math.min(m, r.seq as number), Infinity)
  return { rows, error, more, loading, older: () => { if (Number.isFinite(bottom)) void fetch({ before_seq: bottom }, 'older') } }
}

type AuditRow = { key: string; at: number; kind: 'event' | 'user' | 'llm'; run_id?: string; actor: string; type: string; summary: string; event?: Any; session?: Any }
const AUDIT_WINDOWS: { id: string; label: string; ms: number | null }[] = [{ id: 'today', label: 'Today', ms: 86400_000 }, { id: '7d', label: '7 d', ms: 7 * 86400_000 }, { id: 'all', label: 'All loaded', ms: null }]
/** "process / step-done" → "process · step done". */
const typeWords = (t: string) => t.replace(/\//g, ' / ').replace(/[-_]/g, ' ')
/** The one line an event is summarised to: the field a person would read first, never key=value. */
function eventSummary(e: Any): string {
  const p = e.payload ?? {}
  for (const k of ['summary', 'detail', 'text', 'reason', 'headline', 'title', 'answer', 'question', 'error', 'message', 'instruction', 'action', 'status', 'outcome', 'vote']) {
    const v = p[k]
    if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim()
  }
  return summarize(p)
}
/** Payload keys whose value is a document, shown as a fold with its size rather than inline. */
const BIG_KEYS = new Set(['management_card', 'artefact_pack', 'abstract', 'process_overview', 'content', 'yaml', 'prompt', 'system'])

/**
 * The audit log in three depths, all by click. Depth 0: groups — one line per run (or actor, or hour) with a count, a
 * time span and what happened in words. Depth 1: one line per event. Depth 2: every field, the hash chain, the LLM
 * call behind it, what it relates to, the raw JSON. LLM calls and the human's own actions are toggles in the bar.
 */
function Audit({ tick, onEvent, runId }: { tick: number; onEvent: EventSink; runId?: string }) {
  const audit = useAuditLog(onEvent)
  const [showAudit, setShowAudit] = usePersisted('audit.show.events', true)
  // LLM calls are the harness's own session log: 4,000 rows against 300 events on the box, so they come only when asked.
  const [showLlm, setShowLlm] = usePersisted('audit.show.llm', false)
  const [showUser, setShowUser] = usePersisted('audit.show.user', true)
  const llm = useAsync(() => showLlm || runId ? call<Any[]>('llm.sessions', { limit: 300, ...(runId ? { run_id: runId } : {}) }) : Promise.resolve([] as Any[]), [tick, runId, showLlm])
  const budget = useAsync(() => call<Any>('budget.summary'), [tick])
  // Names for the groups, read once: a run's process and project never change, and a new run's group says the id until the next open.
  const runs = useAsync(() => call<Any[]>('runs.list', { limit: 500, brief: true }), [])
  const processes = useAsync(() => call<Any[]>('processes.list'), [])
  const [verify, setVerify] = useState<{ audit?: Any; decisions?: Any }>({})
  // Audit events are not filtered on the server, so a run arriving in the URL seeds the free-text box as well — and
  // leaving that run has to clear it again, since the route changes without this page being mounted anew.
  const [filter, setFilter] = useState(runId ?? '')
  useEffect(() => setFilter(runId ?? ''), [runId])
  const [win, setWin] = usePersisted('audit.window', 'today')
  const [groupBy, setGroupBy] = usePersisted<'run' | 'actor' | 'hour' | 'none'>('audit.group', 'run')
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const [open, setOpen] = useState('')
  const [liveN, setLiveN] = useState(0)
  useEffect(() => onEvent(e => { if (e.ephemeral) setLiveN(n => n + 1) }), [onEvent])
  const runOf = (id: string | undefined) => id ? runs.data?.find(r => r.id === id) : undefined
  const procName = (pid: string | undefined) => processes.data?.find(p => p.id === pid)?.display_name ?? pid ?? ''
  const q = filter.toLowerCase()
  const lo = (() => { const w = AUDIT_WINDOWS.find(x => x.id === win); if (!w?.ms) return 0; if (w.id === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() } return Date.now() - w.ms })()
  const eventRun = (e: Any): string | undefined => e.ref_kind === 'run' ? e.ref_id : typeof e.payload?.run_id === 'string' ? e.payload.run_id : undefined
  const rows: AuditRow[] = [
    ...(showAudit || showUser ? audit.rows.map((e: Any): AuditRow => ({ key: `a${e.seq}`, at: e.ts, kind: String(e.type).startsWith('user/') || String(e.actor).startsWith('human') ? 'user' : 'event', run_id: eventRun(e), actor: e.actor, type: e.type, summary: eventSummary(e), event: e })) : []),
    ...(showLlm ? (llm.data ?? []).map((x: Any): AuditRow => ({ key: `s${x.session_id}`, at: x.last_at, kind: 'llm', run_id: x.run_id, actor: x.actor ?? '', type: `llm/${x.kind}`, summary: `${x.label ?? ''} · ${x.provider ?? '?'}/${x.model ?? '?'} · ${x.requests} request${x.requests === 1 ? '' : 's'} · ${x.input_tokens} in / ${x.output_tokens} out${x.failed ? ' · turn failed' : ''}`, session: x })) : []),
  ].filter(r => (r.kind !== 'event' || showAudit) && (r.kind !== 'user' || showUser))
    .filter(r => r.at >= lo)
    .filter(r => !q || [r.type, r.actor, r.run_id, r.summary, r.event?.ref_id, r.event?.session_id, r.session?.session_id].some(v => String(v ?? '').toLowerCase().includes(q)))
    .sort((a, b) => b.at - a.at)
  // Groups. By run, housekeeping runs fold into one group and events with no run are the company's.
  type Group = { id: string; name: React.ReactNode; sub: string; rows: AuditRow[] }
  const groups: Group[] = []
  const groupOf = (r: AuditRow): { id: string; name: React.ReactNode; sub: string } => {
    if (groupBy === 'none') return { id: 'all', name: 'Everything', sub: '' }
    if (groupBy === 'actor') return { id: r.actor || '-', name: r.actor ? <a href={r.actor.includes(':') ? `#/persona/${r.actor}` : undefined}>{r.actor.split(':')[0]}</a> : 'nobody', sub: r.actor.split(':').slice(1).join(':') }
    if (groupBy === 'hour') { const h = Math.floor(r.at / 3600_000) * 3600_000; return { id: String(h), name: new Date(h).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), sub: '' } }
    const run = runOf(r.run_id)
    if (!r.run_id) return { id: 'company', name: 'Company', sub: 'no run · scheduler, autonomy, you' }
    if (run?.housekeeping) return { id: 'housekeeping', name: 'Housekeeping', sub: 'reflections, question triage, process changes' }
    return { id: r.run_id, name: <a href={`#/run/${r.run_id}`}>{run ? procName(run.process_id) : 'Run'}</a>, sub: `${r.run_id.slice(0, 10)}${run?.project_id ? ` · ${run.project_id}` : ''}` }
  }
  for (const r of rows) { const g = groupOf(r); const hit = groups.find(x => x.id === g.id); if (hit) hit.rows.push(r); else groups.push({ ...g, rows: [r] }) }
  const span = (rs: AuditRow[]) => { const a = rs[rs.length - 1]!.at, b = rs[0]!.at; const t = (x: number) => new Date(x).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); return a === b || rs.length === 1 ? t(b) : `${t(a)} to ${t(b)}` }
  const words = (rs: AuditRow[]) => { const by = new Map<string, number>(); for (const r of rs) by.set(r.type, (by.get(r.type) ?? 0) + 1); return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, n]) => `${n > 1 ? `${n} × ` : ''}${typeWords(t).replace(/^\w+ \/ /, '')}`).join(', ') }
  const actorsOf = (rs: AuditRow[]) => [...new Set(rs.map(r => r.actor.split(':')[0]).filter(Boolean))].slice(0, 4).join(', ')
  const isOpen = (g: Group) => openGroups[g.id] ?? (groupBy === 'none' || Boolean(runId) || Boolean(q))
  const chain = verify.audit ? (verify.audit.ok && verify.decisions?.ok ? { text: `hash chain intact · ${verify.audit.count} events`, cls: 'approved' } : { text: verify.audit.error ?? verify.decisions?.error ?? 'chain broken', cls: 'failed' }) : null
  return <div>
    <PageHeader title="Audit" pill={chain ? <Pill text={chain.text} cls={chain.cls} /> : null}
      meta={budget.data ? <>{audit.rows.length} events loaded{audit.more ? ', more below' : ''} · {liveN} live this session · spent {money(budget.data.total_usd)} in total · {Object.entries(budget.data.providers as Record<string, Any>).filter(([, v]) => v.healthy).length} of {Object.keys(budget.data.providers as Record<string, Any>).length} endpoints healthy{runId ? <> · showing <a href={`#/run/${runId}`}>{runId}</a> · <a href="#/audit">the whole company</a></> : null}</> : undefined}
      actions={<><button onClick={async () => setVerify({ audit: await call('audit.verify'), decisions: await call('decisions.verify') })}>Verify hash chains</button></>} />
    <div className="auditbar">
      <input placeholder="Filter: event type, actor, run, model, text…" value={filter} onChange={e => setFilter(e.target.value)} />
      <span className="seg">{AUDIT_WINDOWS.map(w => <button key={w.id} className={win === w.id ? 'on' : ''} onClick={() => setWin(w.id)}>{w.label}</button>)}</span>
      <span className="sep" />
      <span className="muted">Group by</span>
      <span className="seg">{(['run', 'actor', 'hour', 'none'] as const).map(g => <button key={g} className={groupBy === g ? 'on' : ''} onClick={() => { setGroupBy(g); setOpenGroups({}) }}>{g}</button>)}</span>
      <span className="sep" />
      <label className="ck"><input type="checkbox" checked={showAudit} onChange={e => setShowAudit(e.target.checked)} /> audit events <b>{audit.rows.filter(e => !(String(e.type).startsWith('user/') || String(e.actor).startsWith('human'))).length}</b></label>
      <label className="ck"><input type="checkbox" checked={showLlm} onChange={e => setShowLlm(e.target.checked)} /> LLM calls <b>{llm.data?.length ?? (showLlm ? '…' : '')}</b></label>
      <label className="ck"><input type="checkbox" checked={showUser} onChange={e => setShowUser(e.target.checked)} /> your actions <b>{audit.rows.filter(e => String(e.type).startsWith('user/') || String(e.actor).startsWith('human')).length}</b></label>
      <a className="small" style={{ marginLeft: 'auto' }} onClick={() => { const allOpen = groups.every(isOpen); setOpenGroups(Object.fromEntries(groups.map(g => [g.id, !allOpen]))) }}>{groups.every(isOpen) ? 'Collapse all' : 'Expand all'}</a>
    </div>
    {llm.error ? <p className="small error">LLM traffic unavailable: {llm.error}</p> : null}
    {audit.error ? <p className="small error">Audit log unavailable: {audit.error}</p> : null}
    <div style={{ borderTop: '1px solid var(--rule)' }}>
      {groups.map(g => <details key={g.id} className="agroup" open={isOpen(g)} onToggle={e => { const o = (e.currentTarget as HTMLDetailsElement).open; if (o !== isOpen(g)) setOpenGroups(x => ({ ...x, [g.id]: o })) }}>
        <summary><span className="chev">{isOpen(g) ? '▾' : '▸'}</span><span className="gname">{g.name}<span className="gsub">{g.sub}{groupBy === 'run' && g.id !== 'company' ? ` · ${actorsOf(g.rows)}` : ''}</span></span><span className="ghint">{plural(g.rows.length, 'event')} · {span(g.rows)} · {words(g.rows)}</span></summary>
        {isOpen(g) ? g.rows.map(r => <AuditEventRow key={r.key} r={r} open={open === r.key} onToggle={() => setOpen(open === r.key ? '' : r.key)} showRun={groupBy !== 'run'} runName={id => { const run = runOf(id); return run ? procName(run.process_id) : id }} />) : null}
      </details>)}
    </div>
    {rows.length === 0 && !audit.loading ? <div className="empty">{!showAudit && !showLlm && !showUser ? 'Every row kind is switched off: switch one on in the bar above.' : win !== 'all' && audit.rows.length ? <>Nothing in this window. <a onClick={() => setWin('all')}>Show everything loaded</a>.</> : 'Nothing matches this filter.'}</div> : null}
    {audit.more ? <div className="row" style={{ marginTop: 8 }}><button className="quiet" disabled={audit.loading} onClick={audit.older}>{audit.loading ? 'Loading…' : `Older events (${AUDIT_PAGE} more)`}</button><span className="small faint">{audit.rows.length} loaded · oldest {rel(Math.min(...audit.rows.map(e => e.ts as number)))}</span></div> : null}
  </div>
}

/** Depth one: one line. Depth two, on click: every field, the chain, the LLM call, what it relates to, the raw JSON. */
function AuditEventRow({ r, open, onToggle, showRun, runName }: { r: AuditRow; open: boolean; onToggle: () => void; showRun: boolean; runName: (id: string) => string }) {
  const e = r.event
  const when = new Date(r.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  return <>
    <div className={`aev ${r.kind} ${open ? 'open' : ''}`} onClick={onToggle} title={r.summary}>
      <span />
      <span className="at">{when}</span>
      <span className="ty">{typeWords(r.type)}</span>
      <span className="who">{r.actor.split(':')[0]}{r.event?.payload?.stage_id ? ` · ${r.event.payload.stage_id}` : ''}{showRun && r.run_id ? ` · ${runName(r.run_id)}` : ''}</span>
      <span className="asum">{plain(r.summary)}</span>
      <span className="chev">{open ? '▾' : '▸'}</span>
    </div>
    {open ? <div className="adetail">
      {e ? <>
        <div className="kv">
          <span>event</span><span className="mono">#{e.seq} · {fmtDate(e.ts)} · hash {short(e.hash, 12)} · prev {short(e.prev_hash, 12)}</span>
          <span>type</span><span>{e.type}{e.ref_kind ? ` · about ${e.ref_kind} ` : ''}{e.ref_id ? <a href={e.ref_kind === 'run' ? `#/run/${e.ref_id}` : e.ref_kind === 'proposal' ? `#/proposal/${e.ref_id}` : e.ref_kind === 'meeting' ? `#/meeting/${e.ref_id}` : e.ref_kind === 'artefact' ? `#/artefact/${e.ref_id}` : undefined}>{e.ref_id}</a> : null}</span>
          <span>actor</span><span>{String(e.actor).includes(':') ? <a href={`#/persona/${e.actor}`}>{e.actor}</a> : e.actor}</span>
          {Object.entries(e.payload ?? {}).filter(([k]) => !BIG_KEYS.has(k)).map(([k, v]) => <Fragment key={k}><span>{k.replace(/_/g, ' ')}</span><span>{renderValue(k, v)}</span></Fragment>)}
        </div>
        {Object.entries(e.payload ?? {}).filter(([k, v]) => BIG_KEYS.has(k) && typeof v === 'string').map(([k, v]) => <Fold key={k} label={k.replace(/_/g, ' ')} hint={`${String(v).length.toLocaleString()} chars`}><Markdown text={String(v)} /></Fold>)}
        {e.session_id ? <Fold label="The LLM call behind this event" hint={<span className="mono">{short(e.session_id, 12)}</span>} lazy><LlmCall sessionId={e.session_id} kinds={[...LLM_KINDS]} /></Fold> : null}
        <Fold label="Raw JSON" hint={`${JSON.stringify(e).length.toLocaleString()} chars`} lazy><pre>{JSON.stringify(e, null, 2)}</pre></Fold>
        <div className="related">Related:{r.run_id ? <> <a href={`#/run/${r.run_id}`}>the run</a> ·</> : null}{Array.isArray(e.payload?.artefact_ids) && e.payload.artefact_ids.length ? <> {e.payload.artefact_ids.map((a: string, i: number) => <span key={a}>{i ? ', ' : ''}<a href={`#/artefact/${a}`}>{a}</a></span>)} ·</> : null}{e.payload?.proposal_id ? <> <a href={`#/proposal/${e.payload.proposal_id}`}>the gate</a> ·</> : null}{e.payload?.meeting_id ? <> <a href={`#/meeting/${e.payload.meeting_id}`}>the meeting</a> ·</> : null} <a href={`#/audit?run=${r.run_id ?? ''}`} onClick={ev => { if (!r.run_id) ev.preventDefault() }}>every event of this run</a></div>
      </> : r.session ? <>
        <div className="kv">
          <span>session</span><span className="mono">{r.session.session_id}</span>
          <span>model</span><span>{r.session.provider ?? '?'}/{r.session.model ?? '?'} · {r.session.requests} requests · {r.session.input_tokens} in / {r.session.output_tokens} out · {fmtUsd(r.session.cost_usd)}</span>
          <span>when</span><span>{fmtDate(r.session.first_at)} to {fmtDate(r.session.last_at)}</span>
          {r.session.run_id ? <><span>run</span><span><a href={`#/run/${r.session.run_id}`}>{r.session.run_id}</a>{r.session.stage_id ? ` / ${r.session.stage_id}` : ''}</span></> : null}
        </div>
        <LlmCall sessionId={r.session.session_id} kinds={[...LLM_KINDS]} />
      </> : null}
    </div> : null}
  </>
}
/** A payload value as a person reads it: links for ids, short numbers, nested objects as compact JSON. */
function renderValue(k: string, v: unknown): React.ReactNode {
  if (v === null || v === undefined) return <span className="faint">—</span>
  if (typeof v === 'string') {
    if (/^run_[0-9a-f]+$/.test(v)) return <a href={`#/run/${v}`}>{v}</a>
    if (/^art_[0-9a-f]+$/.test(v)) return <a href={`#/artefact/${v}`}>{v}</a>
    if (/^prop_[0-9a-f]+$/.test(v)) return <a href={`#/proposal/${v}`}>{v}</a>
    if (/_at$/.test(k) && /^\d{12,}$/.test(v)) return fmtDate(Number(v))
    return v.length > 600 ? <span>{v.slice(0, 600)}… <span className="faint">({v.length.toLocaleString()} chars, in the raw JSON)</span></span> : v
  }
  if (typeof v === 'number') return /_at$|^ts$/.test(k) && v > 1e12 ? `${fmtDate(v)} (${v})` : v.toLocaleString()
  if (typeof v === 'boolean') return v ? 'yes' : 'no'
  if (Array.isArray(v) && v.every(x => typeof x === 'string' && /^art_[0-9a-f]+$/.test(x))) return v.map((x, i) => <span key={x}>{i ? ', ' : ''}<a href={`#/artefact/${x}`}>{x}</a></span>)
  const json = JSON.stringify(v)
  return <span className="mono">{json.length > 400 ? `${json.slice(0, 400)}…` : json}</span>
}

/**
 * One agent session's traffic, read through the harness (`llm.session`), showing only the switched-on kinds. Long
 * messages (a 20 000-character system prompt) are folded to a few lines with a click to unfold, and the server's
 * per-message truncation can be lifted for the whole call — nothing is only reachable by scrolling inside a box.
 */
function LlmCall({ sessionId, kinds }: { sessionId: string; kinds: LlmKind[] }) {
  const [maxChars, setMaxChars] = useState(4000)
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({})
  const q = useAsync(() => call<Any>('llm.session', { session_id: sessionId, kinds, max_chars: maxChars }), [sessionId, kinds.join(','), maxChars])
  if (q.error) return <div className="error small" style={{ paddingLeft: 12 }}>{q.error}</div>
  if (!q.data) return <div className="muted small" style={{ paddingLeft: 12 }}>Reading the session log…</div>
  const d = q.data
  const counts = d.counts as Record<LlmKind, number>
  const messages = d.messages as Any[]
  const cut = messages.reduce((n, m) => n + (m.cut ?? 0), 0)
  return <div className="transcript">
    <div className="row small muted" style={{ gap: 12, flexWrap: 'wrap' }}>
      <span>{d.model}</span><span>{d.tools.length} tool schemas</span><span>{messages.length} of {d.total} messages</span>
      <span className="faint">{LLM_KINDS.filter(k => counts[k]).map(k => `${KIND_LABEL[k]} ${counts[k]}`).join(' · ')}</span>
      {cut ? <a onClick={() => setMaxChars(200_000)}>load the full text ({cut} chars cut)</a> : null}
      <a onClick={() => setUnfolded(Object.fromEntries(messages.map((m, i) => [`${m.seq}-${i}`, true])))}>unfold all</a>
      <a onClick={() => setUnfolded({})}>fold all</a>
    </div>
    {messages.length === 0 ? <div className="empty">{kinds.length === 0
      ? <>Every message kind is switched off, so there is nothing to show. Switch one on above (<b>request</b> is what was sent, <b>answer</b> what came back).</>
      : <>This call has no {kinds.map(k => KIND_LABEL[k]).join(', ')} message — it holds {LLM_KINDS.filter(k => counts[k]).map(k => `${counts[k]} ${KIND_LABEL[k]}`).join(', ') || 'nothing'}.</>}</div> : null}
    {messages.map((m, i) => {
      const key = `${m.seq}-${i}`
      const lines = String(m.text).split('\n')
      const long = lines.length > 8 || String(m.text).length > 700
      const showAll = unfolded[key] || !long
      return <div key={key} className={`turn-line ${KIND_CLASS[m.kind as LlmKind]}${m.is_error ? ' err' : ''}`}>
        <span className="turn-role">{m.name ? `${KIND_LABEL[m.kind as LlmKind]} ${m.name}` : KIND_LABEL[m.kind as LlmKind]}
          {long ? <><br /><a onClick={() => setUnfolded(u => ({ ...u, [key]: !showAll }))}>{showAll ? 'fold' : `unfold ${lines.length} lines`}</a></> : null}</span>
        <pre>{showAll ? m.text : `${lines.slice(0, 8).join('\n').slice(0, 700)}`}{showAll ? '' : ' …'}{m.cut ? `\n… [${m.cut} more chars — use “load the full text”]` : ''}</pre>
      </div>
    })}
  </div>
}
/** A payload with no sentence in it, as words: "attempt 3 · stage full-run · mode full". Ids and hashes wait for the detail. */
function summarize(p: Any): string {
  return Object.entries(p).filter(([k, v]) => !BIG_KEYS.has(k) && !/(_id|_ids|id|hash|_at)$/.test(k) && k !== 'ts' && v !== null && v !== undefined && typeof v !== 'object')
    .map(([k, v]) => `${k.replace(/_/g, ' ')} ${typeof v === 'string' ? v.slice(0, 80) : String(v)}`).join(' · ') || Object.keys(p).filter(k => !BIG_KEYS.has(k)).map(k => k.replace(/_/g, ' ')).join(', ')
}


// ---- process library ------------------------------------------------------------------
export function groupByCategory(processes: Any[]): { category: string; items: Any[] }[] {
  const map = new Map<string, Any[]>()
  for (const p of processes) { const c = p.category ?? 'uncategorised'; map.set(c, [...(map.get(c) ?? []), p]) }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([category, items]) => ({ category, items: items.sort((a, b) => a.display_name.localeCompare(b.display_name)) }))
}

interface Folder { name: string; path: string; children: Map<string, Folder>; items: Any[] }

function buildTree(processes: Any[]): Folder {
  const root: Folder = { name: '', path: '', children: new Map(), items: [] }
  for (const p of processes) {
    const parts = (p.category ?? '').split('/').filter(Boolean)
    let node = root
    for (const part of parts) { if (!node.children.has(part)) node.children.set(part, { name: part, path: node.path ? `${node.path}/${part}` : part, children: new Map(), items: [] }); node = node.children.get(part)! }
    node.items.push(p)
  }
  return root
}

function ProcessList({ tick }: { tick: number }) {
  const processes = useAsync(() => call<Any[]>('processes.list'), [tick])
  const [filter, setFilter] = useState('')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const list = (processes.data ?? []).filter(p => !filter || [p.id, p.display_name, p.category, p.mission, ...(p.tags ?? [])].some(v => String(v ?? '').toLowerCase().includes(filter.toLowerCase())))
  const tree = buildTree(list)
  const isOpen = (path: string) => open[path] ?? (Boolean(filter) || path.split('/').length <= 1)
  const renderFolder = (f: Folder, depth: number) => (
    <div key={f.path} style={{ marginLeft: depth ? 14 : 0 }}>
      {f.path ? <div className="rowitem" style={{ gridTemplateColumns: '1fr', padding: '7px 0' }} onClick={() => setOpen(o => ({ ...o, [f.path]: !isOpen(f.path) }))}><div className="t">{isOpen(f.path) ? '▾' : '▸'} {label(f.name)} <span className="faint">{countItems(f)}</span></div></div> : null}
      {isOpen(f.path) || !f.path ? <>
        {[...f.children.values()].sort((a, b) => a.name.localeCompare(b.name)).map(c => renderFolder(c, f.path ? depth + 1 : depth))}
        {f.items.map(p => <div key={p.id} className="rowitem" style={{ marginLeft: f.path ? 14 : 0 }} onClick={() => go(`process/${p.id}`)}><div><div className="t">{p.display_name}</div><div className="d">{p.mission ?? p.description?.split('\n')[0]}</div></div><div className="small muted">{p.kind === 'company' ? <span className="state pending" title={p.human_start === false ? 'Started only by the company itself (an event or a gate), never from Projects → Start a process' : 'A process the company runs on itself; you may also start it by hand'}>{p.human_start === false ? 'automatic' : 'company'}</span> : null} {p.stages.length} stages · {p.stages.filter((s: Any) => s.gate.type !== 'none').length} gates · v{p.version}</div></div>)}
      </> : null}
    </div>
  )
  return <div>
    <div className="row end"><button onClick={() => go('meeting/new', { purpose: 'process_change' })}>Propose a process change in a meeting</button></div>
    <p className="small muted">Folders mirror <code>processes/</code> on disk (or the <code>category</code> field). Click a process to see its stages, gates and requirements.</p>
    <div className="filter"><input placeholder="Filter processes" value={filter} onChange={e => setFilter(e.target.value)} /></div>
    {renderFolder(tree, 0)}
    {list.length === 0 ? <div className="empty">No process definitions match.</div> : null}
  </div>
}
function companyTrigger(id: string, trigger?: string): string {
  if (trigger) return trigger
  switch (id) {
    case 'project-start': return 'when a project gets its first run'
    case 'reflection': return 'after every gate'
    case 'memory-review': return 'when the company is idle'
    case 'human-question': return 'when agents have a question nobody inside can answer'
    case 'topology-change': return 'when a persona requests a new channel'
    case 'process-change': return 'from a reflection or a meeting'
    case 'guideline-change': case 'guideline-retire': return 'from the Guidelines tab or an agent proposal'
    case 'template-change': case 'project-template-change': return 'from the Templates tab or the secretary'
    default: return 'by an event inside the company'
  }
}
function label(s: string): string { return s.replace(/[-_]/g, ' ').replace(/^\w/, c => c.toUpperCase()) }
function countItems(f: Folder): number { return f.items.length + [...f.children.values()].reduce((n, c) => n + countItems(c), 0) }

function ProcessDefinition({ id, tick, stage, version, runId }: { id: string; tick: number; stage?: { kind: 'stage' | 'gate'; id: string }; version?: string; runId?: string }) {
  const q = useAsync(() => call<Any>('processes.get', { id, ...(version ? { version } : {}) }), [id, version, tick])
  // Opened from a run: the graph carries that run's progress and gate verdicts, exactly as on the run page.
  const runq = useAsync(() => runId ? call<Any>('runs.get', { id: runId }) : Promise.resolve(undefined), [runId, tick])
  const diff = useAsync(() => version || true ? call<Any>('processes.diff', { id, ...(version ? { to: version } : {}) }).catch(() => undefined) : Promise.resolve(undefined), [id, version, tick])
  const runs = useAsync(() => call<Any[]>('runs.list', { process_id: id }), [id, tick])
  const [sel, setSel] = useState<Selection | null>(stage ? { kind: stage.kind, id: stage.id } : null)
  const [showYaml, setShowYaml] = useState(false)
  const versions = useAsync(() => call<Any[]>('processes.versions', { id }), [id, tick])
  if (q.error) return <div className="error">{q.error}</div>
  const p = q.data
  if (!p) return <div className="muted">Loading…</div>
  const selection: Selection = sel ?? { kind: 'stage', id: p.stages[0].id }
  const s: Any = p.stages.find((x: Any) => x.id === selection.id) ?? p.stages[0]
  const active = (runs.data ?? []).filter(r => !r.finished)
  return <div>
    <div className="crumbs"><span><a href="#/library/processes">Processes</a></span>{(p.category ?? '').split('/').filter(Boolean).map((c: string) => <span key={c}>{label(c)}</span>)}<span>{p.display_name}</span></div>
    <div className="header" style={{ marginBottom: 6 }}><div><div className="title">{p.display_name}</div><div className="meta">{p.mission}</div></div><div className="toolbar">{p.human_start === false ? <span className="small muted" title="This process is started by the company itself">runs automatically — {companyTrigger(p.id, p.trigger)}</span> : <button className="primary" onClick={() => go('projects', {})} title="Start this process from Projects → Start a process">Start a process</button>}<button onClick={() => go('meeting/new', { purpose: 'process_change', process: p.id })}>Discuss changes</button></div></div>
    <div className="row" style={{ marginBottom: 6 }}><span className="small muted">Owners {p.owners.join(', ') || '—'} · {active.length} active run{active.length === 1 ? '' : 's'}{p.depends_on?.length ? ` · depends on ${p.depends_on.join(', ')}` : ''}{(p.tool_sets?.length || p.stages.some((st: Any) => st.tool_sets?.length)) ? ` · tool sets ${[...new Set([...(p.tool_sets ?? []), ...p.stages.flatMap((st: Any) => st.tool_sets ?? [])])].join(', ')}` : ''}</span></div>
    <div className="versions" style={{ marginBottom: 8 }}><span className="small muted">Versions</span>{(versions.data ?? []).slice().sort((a, b) => cmpVer(a.version, b.version)).map(v => <a key={v.version} href={`#/process/${p.id}?v=${v.version}${runId ? `&run=${runId}` : ''}`} className={`${v.version === p.version ? 'cur' : ''} ${v.current ? 'latest' : ''}`} title={`loaded ${fmtDate(v.loaded_at)}${v.source_path ? ` from ${v.source_path}` : ''}`}>{v.version}</a>)}{versions.data && !versions.data.find(v => v.version === p.version)?.current ? <span className="state pending">not the latest version</span> : null}</div>
    {runq.data ? <div className="small" style={{ margin: '4px 0 6px' }}><span className="state">{runq.data.run.state.replace(/_/g, ' ')}</span> Showing the progress of <a href={`#/run/${runId}`}>run {runq.data.run.topic ? `“${String(runq.data.run.topic).slice(0, 60)}”` : runId}</a> on this definition{runq.data.run.process_version !== p.version ? <span className="muted"> · the run uses v{runq.data.run.process_version}, you are looking at v{p.version}</span> : null}</div> : null}
    <StageGraph process={p} {...(runq.data ? { run: runq.data.run, proposals: runq.data.proposals } : {})} selected={selection} onSelect={x => { setSel(x); go(`process/${p.id}/${x.kind}/${x.id}`, { ...(version ? { v: version } : {}), ...(runId ? { run: runId } : {}) }) }} />
    {selection.kind === 'stage' ? <>
      <h2 style={{ margin: '12px 0 2px' }}>{s.display_name}</h2>
      <p className="muted">{s.metadata.description}</p>
      <p className="small muted">Owner {s.owner} · {s.steps.length} step{s.steps.length === 1 ? '' : 's'}{s.steps.some((st: Any) => st.parallel_group) ? ' (some in parallel)' : ''} · budget {s.metadata.budget_hint ?? 'not stated'}</p>
      {s.metadata.purpose ? <p><b>Why this stage exists.</b> {s.metadata.purpose}</p> : null}
      {s.metadata.comments ? <blockquote className="markdown" style={{ margin: '6px 0' }}><Markdown text={s.metadata.comments} /></blockquote> : null}
      <details className="disclosure" open><summary>Steps ({s.steps.length})</summary><div><table><thead><tr><th>Step</th><th>Who</th><th>What</th><th>Must publish</th></tr></thead><tbody>{s.steps.map((st: Any) => <tr key={st.id}><td>{st.name}{st.parallel_group ? <div className="faint small">parallel: {st.parallel_group}</div> : null}</td><td className="muted">{st.agent_role ?? s.owner}</td><td className="muted">{st.description ?? ''}</td><td className="muted">{st.expected_artefact_kinds.join(', ') || 'any artefact'}</td></tr>)}</tbody></table></div></details>
      <details className="disclosure"><summary>Key questions for the gate ({s.metadata.key_questions.length})</summary><div><ol style={{ paddingLeft: 20 }}>{s.metadata.key_questions.map((k: string, i: number) => <li key={i}>{k}</li>)}</ol></div></details>
      <details className="disclosure"><summary>Expected artefacts and checklist</summary><div><ul style={{ paddingLeft: 20 }}>{s.metadata.expected_artefacts.map((a: string, i: number) => <li key={i}>{a}</li>)}</ul>{s.metadata.checklist.length ? <><h3>Checklist before proposing the gate</h3><ul style={{ paddingLeft: 20 }}>{s.metadata.checklist.map((c: string, i: number) => <li key={i}>{c}</li>)}</ul></> : null}</div></details>
      {s.metadata.risks.length || s.metadata.links.length ? <details className="disclosure"><summary>Risks and links</summary><div>{s.metadata.risks.length ? <ul style={{ paddingLeft: 20 }}>{s.metadata.risks.map((r: string, i: number) => <li key={i}>{r}</li>)}</ul> : null}{s.metadata.links.map((l: string, i: number) => <div key={i} className="small"><a href={l} target="_blank" rel="noreferrer">{l}</a></div>)}</div></details> : null}
    </> : <>
      <h2 style={{ margin: '12px 0 2px' }}>Gate after {s.display_name}</h2>
      <p className="muted">{gateExplain(s.gate.type)}</p>
      <div className="facts" style={{ maxWidth: 560 }}><dl>
        <dt>Reviewers</dt><dd>{s.gate.reviewers.join(', ') || 'escalation ladder'}</dd>
        <dt>Jury</dt><dd>{s.gate.jury.join(', ') || (s.gate.type === 'management' ? 'budget, scientific, engineering, business' : 'none')}</dd>
        <dt>Deadline</dt><dd>{humanSeconds(s.gate.sla_seconds)} → {s.gate.escalation.replace('_', ' ')}</dd>
        <dt>Evidence</dt><dd>{s.gate.require_artefact ? 'at least one artefact the company produced in this stage' : 'no artefact required'} · confidence threshold {s.gate.confidence_threshold}</dd>
        <dt>Decided by</dt><dd>{s.gate.decided_by === 'human' ? 'a person only — the decision cannot be undone, so the company never takes it' : 'the jury, or the final authority once the grace has passed'}</dd>
      </dl></div>
      <h3>Requirements ({s.gate.requires.length})</h3>
      {s.gate.requires.length ? <table><thead><tr><th>Requirement</th><th>Kind</th><th>Effect</th></tr></thead><tbody>{s.gate.requires.map((r: Any) => <tr key={r.id}><td>{r.description}<div className="faint small">{r.id}{r.process_id ? ` · from ${r.process_id}${r.stage_id ? `/${r.stage_id}` : ''}` : ''}{r.query ? ` · query “${r.query}”` : ''}</div></td><td className="muted">{r.kind}{r.artefact_type ? <div className="faint small">{r.artefact_type}</div> : null}</td><td>{r.blocking ? <span className="state pending">blocks the gate</span> : <span className="state">advisory</span>}{r.human_supplied ? <div className="faint small">supplied by a person</div> : null}</td></tr>)}</tbody></table> : <p className="small muted">Only the artefact check.</p>}
      {s.metadata.abstract_for_next_level ? <details className="disclosure"><summary>Abstract passed to the next stage (template)</summary><div className="small mono wrap">{s.metadata.abstract_for_next_level}</div></details> : null}
    </>}
    {diff.data && diff.data.from ? <details className="disclosure"><summary>Changes from version {diff.data.from} to {diff.data.to} ({(diff.data.lines as [string, string][]).filter(l => l[0] !== ' ').length} lines)</summary><div className="diff">{(diff.data.lines as [string, string][]).map((l, i) => l[0] === ' ' ? null : <div key={i} className={l[0] === '+' ? 'add' : 'del'}>{l[0]} {l[1]}</div>)}</div></details> : diff.data ? <p className="small faint">First version — nothing to compare.</p> : null}
    <details className="disclosure" onToggle={e => setShowYaml((e.target as HTMLDetailsElement).open)}><summary>Definition source (YAML)</summary><div>{showYaml ? <YamlSource id={p.id} version={p.version} /> : null}</div></details>
  </div>
}
function gateExplain(t: string): string {
  return { none: 'No gate: the run advances automatically once the stage has produced its artefacts.', peer_review: 'Peer review: a colleague of a different role or person approves; low-risk, confident proposals may auto-approve.', budget_check: 'Budget check: the budget controller confirms the cost before the run continues.', management: 'Management gate: the jury votes, management decides. Always waits for a decision.', chairman: 'Chairman gate: the final scale, pivot or stop decision.' }[t] ?? t
}
function humanSeconds(s: number): string { return s >= 86400 ? `${Math.round(s / 86400)} day${s >= 172800 ? 's' : ''}` : s >= 3600 ? `${Math.round(s / 3600)} h` : `${s} s` }
function YamlSource({ id, version }: { id: string; version: string }) { const q = useAsync(() => call<Any>('processes.yaml', { id, version }), [id, version]); return <pre className="small wrap" style={{ background: 'var(--paper-2)', padding: 10 }}>{q.data?.yaml ?? (q.error || 'Loading…')}</pre> }
function cmpVer(a: string, b: string): number { const pa = a.split('.').map(Number), pb = b.split('.').map(Number); for (let i = 0; i < 3; i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d } return 0 }


function PersonaPrompt({ id }: { id: string }) {
  const q = useAsync(() => call<Any>('personas.prompt', { id }), [id])
  return <details className="disclosure" open><summary>System prompt of this persona (role doctrine → character → guidelines → operating rules)</summary><div><pre className="small wrap" style={{ background: 'var(--paper-2)', padding: 10, maxHeight: '50vh', overflow: 'auto' }}>{q.data?.prompt ?? (q.error || 'Loading…')}</pre></div></details>
}

function RoleView({ role, tick }: { role: string; tick: number }) {
  const q = useAsync(() => call<Any>('roles.get', { role }), [role, tick])
  if (q.error) return <div className="error">{q.error}</div>
  const r = q.data
  if (!r) return <div className="muted">Loading…</div>
  return <div>
    <div className="crumbs"><span><a href="#/people">People</a></span><span>Role {r.role}</span></div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">{r.display_name}</div><div className="meta">role <code>{r.role}</code> · file specialists_configs/{r.role}.md · guidelines <a href={`#/library/guidelines/${r.guideline_hash}`}>{r.guideline_hash}</a></div></div></div>
    <h3>Harness tools this role may use</h3>
    <p>{r.tools.length ? r.tools.map((t: string) => <span key={t} className="state" style={{ marginRight: 6 }}>{t}</span>) : <span className="muted">none — only the CompanAI tools (publish artefact, read artefact, search knowledge, remember, request model change)</span>}</p>
    {r.provider ? <p className="small muted">Preferred route: {r.provider}/{r.model}</p> : null}
    <details className="disclosure" open><summary>Role doctrine (persona file)</summary><div><pre className="small wrap" style={{ background: 'var(--paper-2)', padding: 10 }}>{r.persona_md}</pre></div></details>
    <details className="disclosure"><summary>Assembled system prompt for a role-level actor</summary><div><pre className="small wrap" style={{ background: 'var(--paper-2)', padding: 10, maxHeight: '50vh', overflow: 'auto' }}>{r.prompt}</pre></div></details>
    <details className="disclosure"><summary>Personas with this role ({r.instances.length})</summary><div className="rows">{r.instances.map((i: Any) => <div key={i.id} className="rowitem" onClick={() => go(`persona/${i.id}`)}><div><div className="t">{i.display_name}</div><div className="d">{i.project_id}{i.tier ? ` · tier ${i.tier}` : ''}</div></div></div>)}</div></details>
  </div>
}

function GuidelinesView({ hash, tick }: { hash?: string; tick: number }) {
  const q = useAsync(() => call<Any>('guidelines.get', hash ? { hash } : {}), [hash, tick])
  if (q.error) return <div className="error">{q.error}</div>
  const g = q.data
  if (!g) return <div className="muted">Loading…</div>
  return <div>
    <div className="crumbs"><span><a href="#/people">People</a></span><span>Guidelines {g.hash}</span></div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">Company guidelines</div><div className="meta">version {g.hash} · {g.files.length} files{g.captured_at ? ` · captured ${fmtDate(g.captured_at)}` : ''}</div></div>{g.current ? <span className="state approved">current</span> : <span className="state pending">superseded — current is <a href={`#/library/guidelines/${g.current_hash}`}>{g.current_hash}</a></span>}</div>
    <p className="small muted">The hash identifies the exact set of files below as injected into every specialist's system prompt at that time. A persona created under an older hash keeps that reference until it is recreated; the running prompt always uses the current files.</p>
    {g.files.map((f: Any) => <details key={f.name} className="disclosure" open={g.files.length <= 3}><summary>{f.name} <span className="faint">{f.hash}</span></summary><div><Markdown text={f.text} /></div></details>)}
  </div>
}


/**
 * What a reader needs before the body: which stage this belongs to and why that stage exists, who wrote it in
 * words, what the step asked for, what it refers to (by title, not id), and whether a later version replaced it.
 */
function ArtefactHeader({ h }: { h: Any }) {
  return <div className="artefact-header">
    {h.superseded_by ? <div className="superseded">A later version replaces this one: <a href={`#/artefact/${h.superseded_by.id}`}>{h.superseded_by.title}</a></div> : null}
    {h.salvage ? <div className="muted">This is a salvage note: what an attempt of the stage learned before it stopped, written by the company. It is not the stage's deliverable.</div> : null}
    {h.stage ? <div><span className="lbl">Stage</span>{h.stage.name}{h.process ? <span className="faint"> of {h.process.name}{h.project ? ` in ${h.project.name}` : ''}</span> : null}{h.stage.purpose ? <div className="muted">{h.stage.purpose}</div> : null}</div> : null}
    {h.step?.task ? <div><span className="lbl">Task</span><span className="muted">{h.step.task}</span></div> : null}
    <div><span className="lbl">Written by</span>{h.author.name}{h.author.role && h.author.role !== h.author.name ? <span className="faint"> · {h.author.role}</span> : null}</div>
    {h.references?.length ? <div><span className="lbl">Refers to</span>{h.references.map((r: Any, i: number) => <span key={r.id}>{i ? ', ' : ''}<a href={`#/artefact/${r.id}`} title={r.id}>{r.title}</a></span>)}</div> : null}
  </div>
}

function ArtefactView({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('artefacts.get', { id }), [id, tick])
  if (q.error) return <div className="error">{q.error}</div>
  const a = q.data
  if (!a) return <div className="muted">Loading…</div>
  return <div>
    <div className="crumbs">{a.project_id ? <span><a href={`#/project/${a.project_id}`}>{a.project_id}</a></span> : <span><a href="#/projects">Projects</a></span>}{a.run_id ? <span><a href={`#/run/${a.run_id}?stage=${a.stage_id}${a.step_id ? `&step=${a.step_id}` : ''}`}>{a.process_id} / {a.stage_id}{a.step_id ? ` / ${a.step_id}` : ''}</a></span> : a.meeting_id ? <span><a href={`#/meeting/${a.meeting_id}`}>meeting</a></span> : null}<span>{a.title}</span></div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">{a.title}</div><div className="meta">{a.kind} · by <a href={a.created_by.includes(':') ? `#/persona/${a.created_by}` : `#/role/${a.created_by}`}>{a.created_by}</a> · {fmtDate(a.created_at)}{a.agent_session_id ? <> · <a href={`/?session=${a.agent_session_id}`} target="_blank" rel="noreferrer">agent session</a></> : null}{a.cost_usd !== undefined ? ` · ${fmtUsd(a.cost_usd)}` : ''}</div></div><span className="mono faint">{a.content_hash}</span></div>
    {a.header ? <ArtefactHeader h={a.header} /> : null}
    <ArtefactBody kind={a.kind} content={a.content} refs={a.header?.references} />
    <Rate artefactId={a.id} title={a.title} />
    <details className="disclosure" style={{ marginTop: 12 }}><summary>Provenance</summary><div className="facts"><dl>
      <dt>Id</dt><dd className="mono">{a.id}</dd>
      <dt>Process</dt><dd>{a.process_id}{a.process_version ? <> <a href={`#/process/${a.process_id}?v=${a.process_version}`}>v{a.process_version}</a></> : null} · stage {a.stage_id}{a.step_id ? ` · step ${a.step_id}` : ''}</dd>
      {a.run_id ? <><dt>Run</dt><dd><a href={`#/run/${a.run_id}`}>{a.run_id}</a></dd></> : null}
      {a.meeting_id ? <><dt>Meeting</dt><dd><a href={`#/meeting/${a.meeting_id}`}>{a.meeting_id}</a></dd></> : null}
      <dt>Participants</dt><dd>{a.participants.length ? a.participants.map((p: Any) => <div key={p.instance_id}><a href={`#/persona/${p.instance_id}`}>{p.display_name ?? p.instance_id}</a> <span className="faint">{p.role}{p.persona_version ? ` · persona v${p.persona_version}` : ''}{p.guideline_hash ? <> · <a href={`#/library/guidelines/${p.guideline_hash}`}>guidelines {p.guideline_hash}</a></> : null}{p.model ? ` · ${p.provider ?? ''}/${p.model}` : ''}</span></div>) : '—'}</dd>
      <dt>Lineage</dt><dd>{a.lineage.length ? a.lineage.map((l: string) => <a key={l} href={`#/artefact/${l}`} style={{ marginRight: 8 }}>{l}</a>) : 'root'}</dd>
      <dt>File</dt><dd className="mono">{a.file_path ?? '—'}</dd>
    </dl></div></details>
  </div>
}
