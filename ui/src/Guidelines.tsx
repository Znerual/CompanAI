import { useState } from 'react'
import { call, fmtDate, fmtTime } from './api.ts'
import { State, go, useAction, useAsync } from './App.tsx'
import { Markdown } from './Markdown.tsx'

type Any = Record<string, any>

/** Guidelines: versioned company doctrine, with where each applies and which processes reference it. */
export function GuidelineLibrary({ tick }: { tick: number }) {
  const q = useAsync(() => call<Any[]>('guidelines.list'), [tick])
  const act = useAction()
  const [draft, setDraft] = useState<{ id: string; change: string } | null>(null)
  const current = (q.data ?? []).filter(g => g.current && g.status === 'active')
  const retired = [...new Set((q.data ?? []).filter(g => g.status === 'retired').map(g => g.guideline_id))]
  const scope = (g: Any) => [g.on_demand ? 'on demand (read with a tool, not injected)' : null, g.applies_to.roles.length ? `roles: ${g.applies_to.roles.join(', ')}` : 'all roles', g.applies_to.processes.length ? `processes: ${g.applies_to.processes.join(', ')}` : null, g.applies_to.stages.length ? `stages: ${g.applies_to.stages.join(', ')}` : null].filter(Boolean).join(' · ')
  return <div style={{ marginTop: 22 }}>
    <div className="row between"><h2>Guidelines</h2><button onClick={() => setDraft(draft ? null : { id: '', change: '' })}>Propose a guideline</button></div>
    <p className="small muted">Versioned doctrine. A guideline reaches a prompt when it applies to the role, process and stage at hand or when a process references it. Changes go through the guideline-change process (management jury), retirements through guideline-retire (chairman jury).</p>
    {draft ? <div className="form" style={{ marginBottom: 10 }}><input placeholder="Guideline id to update (leave empty for a new one)" value={draft.id} onChange={e => setDraft({ ...draft, id: e.target.value })} /><textarea rows={3} placeholder="What should the guideline say, and why" value={draft.change} onChange={e => setDraft({ ...draft, change: e.target.value })} /><div className="row"><button className="primary" disabled={act.busy || !draft.change.trim()} onClick={() => act.run(() => call('guidelines.request_change', { ...(draft.id ? { guideline_id: draft.id } : {}), rationale: draft.change.split('\n')[0], change: draft.change }), () => setDraft(null))}>Start the guideline-change process</button></div>{act.error ? <div className="error">{act.error}</div> : null}</div> : null}
    <div className="rows">{current.map(g => <div key={g.id} className="rowitem" onClick={() => go(`guideline/${g.guideline_id}`)}><div><div className="t">{g.title} <span className="faint">{g.guideline_id} v{g.version}</span></div><div className="d">{scope(g)}{g.references.length ? ` · referenced by ${g.references.map((r: Any) => r.process_id + (r.stage_id ? '/' + r.stage_id : '')).join(', ')}` : ''}</div></div><div className="small muted">{fmtDate(g.created_at)}</div></div>)}</div>
    {retired.length ? <p className="small muted">Retired: {retired.map(id => <a key={id} href={`#/guideline/${id}`} style={{ marginRight: 8 }}>{id}</a>)}</p> : null}
  </div>
}

export function GuidelineView({ id, tick }: { id: string; tick: number }) {
  const [version, setVersion] = useState<string | undefined>(undefined)
  const q = useAsync(() => call<Any>('guidelines.get', { id, ...(version ? { version } : {}) }), [id, version, tick])
  const [diffFrom, setDiffFrom] = useState<string | null>(null)
  const diff = useAsync(() => diffFrom && q.data ? call<Any>('guidelines.diff', { id, from: diffFrom, to: q.data.version }) : Promise.resolve(null), [id, diffFrom, q.data?.version])
  const act = useAction()
  if (q.error) return <div className="error">{q.error}</div>
  const g = q.data
  if (!g) return <div className="muted">Loading…</div>
  return <div>
    <div className="crumbs"><span><a href="#/processes">Processes</a></span><span>Guidelines</span><span>{g.guideline_id}</span></div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">{g.title}</div><div className="meta">{g.guideline_id} · v{g.version}{g.current ? ' · current' : ''} · <State v={g.status} /> · {g.source} · {fmtTime(g.created_at)} by {g.created_by}{g.run_id ? <> · <a href={`#/run/${g.run_id}`}>run</a></> : null}</div></div>
      <div className="row"><button className="quiet" onClick={() => act.run(() => call('guidelines.request_change', { guideline_id: g.guideline_id, rationale: 'update requested from the console', change: prompt('What should change?') ?? '' }))}>Propose an update</button>{g.status === 'active' ? <button className="quiet" onClick={() => { const why = prompt('Why retire this guideline?'); if (why) act.run(() => call('guidelines.retire', { guideline_id: g.guideline_id, reason: why })) }}>Retire</button> : null}</div></div>
    {act.error ? <div className="error">{act.error}</div> : null}
    <p className="small muted">Applies to {g.applies_to.roles.length ? `roles ${g.applies_to.roles.join(', ')}` : 'all roles'}{g.applies_to.processes.length ? ` · processes ${g.applies_to.processes.join(', ')}` : ''}{g.applies_to.stages.length ? ` · stages ${g.applies_to.stages.join(', ')}` : ''}{g.references.length ? ` · referenced by ${g.references.map((r: Any) => r.process_id + (r.stage_id ? '/' + r.stage_id : '')).join(', ')}` : ' · not referenced by a process'}{g.change_summary ? ` — ${g.change_summary}` : ''}</p>
    <div className="row small" style={{ marginBottom: 8 }}>Versions: {g.versions.map((v: Any) => <a key={v.version} className={v.version === g.version ? 'sel' : ''} onClick={() => { setVersion(v.version); setDiffFrom(null) }} title={`${v.change_summary} · ${fmtDate(v.created_at)}`}>v{v.version}{v.current ? ' (current)' : ''}</a>)}{g.versions.length > 1 ? <span className="muted">· compare with {g.versions.filter((v: Any) => v.version !== g.version).map((v: Any) => <a key={v.version} onClick={() => setDiffFrom(diffFrom === v.version ? null : v.version)} style={{ marginLeft: 6 }}>v{v.version}</a>)}</span> : null}</div>
    {diff.data ? <pre className="diff">{diff.data.lines.map((l: [string, string], i: number) => <div key={i} className={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}>{l[0]} {l[1]}</div>)}</pre> : <div className="doc"><Markdown text={g.body_md} /></div>}
  </div>
}

/** Project folder: layout check against the guideline, git, tree, held writes. */
export function WorkspacePanel({ projectId, tick }: { projectId: string; tick: number }) {
  const q = useAsync(() => call<Any>('workspace.check', { project_id: projectId }), [projectId, tick])
  const act = useAction()
  const w = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!w) return null
  const pending = (w.requests as Any[]).filter(r => r.status === 'pending')
  return <details className="disclosure" open={!w.ok || pending.length > 0}>
    <summary>Project folder <span className="faint">{w.exists ? (w.ok ? 'layout complete' : `missing ${w.missing.join(', ')}`) : 'not created yet'}{w.git.initialised ? ` · git ${w.git.commits} commit${w.git.commits === 1 ? '' : 's'}${w.git.dirty ? ' · uncommitted changes' : ''}` : ' · no git'}{pending.length ? ` · ${pending.length} write${pending.length > 1 ? 's' : ''} awaiting approval` : ''}</span></summary>
    <div>
      <p className="small muted"><code>{w.root}</code>{w.guideline ? <> · checked against <a href={`#/guideline/${w.guideline.id}`}>{w.guideline.id} v{w.guideline.version}</a></> : null}{w.git.head ? ` · head ${w.git.head}` : ''}{w.git.error ? ` · ${w.git.error}` : ''}</p>
      {pending.length ? <div style={{ marginBottom: 8 }}>{pending.map(r => <div key={r.id} className="small" style={{ padding: '5px 0', borderBottom: '1px solid var(--rule-2)' }}><b>{r.actor}</b> wants to <code>{r.tool}</code> <code>{r.path}</code>{r.reason ? ` — ${r.reason}` : ''}{r.run_id ? <> · <a href={`#/run/${r.run_id}`}>run</a></> : null}<div className="row" style={{ marginTop: 3 }}><button disabled={act.busy} onClick={() => act.run(() => call('workspace.decide_write', { id: r.id, outcome: 'approved', reason: 'approved by the human' }), q.reload)}>Approve</button><button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.decide_write', { id: r.id, outcome: 'rejected', reason: 'rejected by the human' }), q.reload)}>Reject</button></div></div>)}</div> : null}
      {act.error ? <div className="error">{act.error}</div> : null}
      <div className="row small" style={{ marginBottom: 6 }}>{!w.ok ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.init', { project_id: projectId }), q.reload)}>Create the required layout now</button> : null}{w.git.dirty ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.commit', { project_id: projectId, message: 'commit from the console' }), q.reload)}>Commit changes</button> : null}</div>
      {w.tree?.length ? <pre className="tree">{(w.tree as Any[]).map(t => `${'  '.repeat(Math.max(0, t.path.replace(/\/$/, '').split('/').length - 1))}${t.path.replace(/^.*\/(?=[^/]+\/?$)/, '')}`).join('\n')}</pre> : null}
      {(w.requests as Any[]).filter(r => r.status !== 'pending').length ? <details className="disclosure inline"><summary>decided writes ({(w.requests as Any[]).filter(r => r.status !== 'pending').length})</summary><div className="small">{(w.requests as Any[]).filter(r => r.status !== 'pending').map(r => <div key={r.id}><State v={r.status} /> {r.actor} · {r.path} · {r.decided_by}: {r.decision_reason}</div>)}</div></details> : null}
    </div>
  </details>
}
