import { useState } from 'react'
import { call, fmtDate, fmtTime } from './api.ts'
import { State, go, useAction, useAsync } from './App.tsx'
import { Markdown } from './Markdown.tsx'

type Any = Record<string, any>

/** Guidelines: versioned company doctrine, with where each applies and which processes reference it. */
export function GuidelineList({ tick }: { tick: number }) {
  const q = useAsync(() => call<Any[]>('guidelines.list'), [tick])
  const act = useAction()
  const [draft, setDraft] = useState<{ id: string; change: string } | null>(null)
  const current = (q.data ?? []).filter(g => g.current && g.status === 'active')
  const retired = [...new Set((q.data ?? []).filter(g => g.status === 'retired').map(g => g.guideline_id))]
  const scope = (g: Any) => [g.on_demand ? 'on demand (read with a tool, not injected)' : null, g.applies_to.roles.length ? `roles: ${g.applies_to.roles.join(', ')}` : 'all roles', g.applies_to.processes.length ? `processes: ${g.applies_to.processes.join(', ')}` : null, g.applies_to.stages.length ? `stages: ${g.applies_to.stages.join(', ')}` : null].filter(Boolean).join(' · ')
  return <div>
    <div className="row end"><button onClick={() => setDraft(draft ? null : { id: '', change: '' })}>Propose a guideline</button></div>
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
  const [editing, setEditing] = useState(false)
  if (q.error) return <div className="error">{q.error}</div>
  const g = q.data
  if (!g) return <div className="muted">Loading…</div>
  const discuss = () => go('meeting/new', { purpose: 'guideline_change', guideline: g.guideline_id, agenda: `Guideline change for "${g.title}" (${g.guideline_id} v${g.version}): what is wrong or missing, what should it say instead, who does it apply to. End with the exact new wording.` })
  return <div>
    <div className="crumbs"><span><a href="#/library/guidelines">Guidelines</a></span><span>{g.guideline_id}</span></div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">{g.title}</div><div className="meta">{g.guideline_id} · v{g.version}{g.current ? ' · current' : ''} · <State v={g.status} /> · {g.source} · {fmtTime(g.created_at)} by {g.created_by}{g.run_id ? <> · <a href={`#/run/${g.run_id}`}>run</a></> : null}</div></div>
      <div className="row"><button className={editing ? '' : 'primary'} onClick={() => setEditing(e => !e)} disabled={g.status !== 'active'}>{editing ? 'Cancel editing' : 'Edit'}</button><button onClick={discuss}>Discuss in a meeting</button><button className="quiet" onClick={() => { const change = prompt('What should change, and why? The guideline-change process (management jury) drafts and gates it.'); if (change) act.run(() => call('guidelines.request_change', { guideline_id: g.guideline_id, rationale: change.split('\n')[0], change })) }}>Let the agents propose an update</button>{g.status === 'active' ? <button className="quiet" onClick={() => { const why = prompt('Why retire this guideline?'); if (why) act.run(() => call('guidelines.retire', { guideline_id: g.guideline_id, reason: why })) }}>Retire</button> : null}</div></div>
    {act.error ? <div className="error">{act.error}</div> : null}
    {editing ? <DocEditor kind="guideline" doc={g} onDone={() => { setEditing(false); setVersion(undefined); q.reload() }} /> : null}
    <p className="small muted">Applies to {g.applies_to.roles.length ? `roles ${g.applies_to.roles.join(', ')}` : 'all roles'}{g.applies_to.processes.length ? ` · processes ${g.applies_to.processes.join(', ')}` : ''}{g.applies_to.stages.length ? ` · stages ${g.applies_to.stages.join(', ')}` : ''}{g.references.length ? ` · referenced by ${g.references.map((r: Any) => r.process_id + (r.stage_id ? '/' + r.stage_id : '')).join(', ')}` : ' · not referenced by a process'}{g.change_summary ? ` — ${g.change_summary}` : ''}</p>
    <div className="row small" style={{ marginBottom: 8 }}>Versions: {g.versions.map((v: Any) => <a key={v.version} className={v.version === g.version ? 'sel' : ''} onClick={() => { setVersion(v.version); setDiffFrom(null) }} title={`${v.change_summary} · ${fmtDate(v.created_at)}`}>v{v.version}{v.current ? ' (current)' : ''}</a>)}{g.versions.length > 1 ? <span className="muted">· compare with {g.versions.filter((v: Any) => v.version !== g.version).map((v: Any) => <a key={v.version} onClick={() => setDiffFrom(diffFrom === v.version ? null : v.version)} style={{ marginLeft: 6 }}>v{v.version}</a>)}</span> : null}</div>
    {diff.data ? <pre className="diff">{diff.data.lines.map((l: [string, string], i: number) => <div key={i} className={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}>{l[0]} {l[1]}</div>)}</pre> : <div className="doc"><Markdown text={g.body_md} /></div>}
  </div>
}

/** Project folder: layout check against the guideline, git, tree, held writes. */
export function WorkspacePanel({ projectId, tick, focusWrite }: { projectId: string; tick: number; focusWrite?: string }) {
  const q = useAsync(() => call<Any>('workspace.check', { project_id: projectId }), [projectId, tick])
  const act = useAction()
  const w = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!w) return null
  const pending = (w.requests as Any[]).filter(r => r.status === 'pending')
  // What the folder has to say for itself. The panel says it on its own summary and stays where it is: a write the
  // agents made must not pull the page away from whatever the human was reading.
  const changed = Boolean(w.git.dirty) || pending.length > 0
  return <details className="disclosure" open={!w.ok || pending.length > 0 || Boolean(focusWrite)}>
    <summary>{changed ? <span className="pulse" title={pending.length ? 'writes are waiting for you' : 'uncommitted changes in the folder'} /> : null}Project folder <span className="faint">{w.exists ? (w.ok ? 'layout complete' : `missing ${w.missing.join(', ')}`) : 'not created yet'}{w.git.initialised ? ` · git ${w.git.commits} commit${w.git.commits === 1 ? '' : 's'}${w.git.dirty ? ' · uncommitted changes' : ''}` : ' · no git'}{pending.length ? ` · ${pending.length} write${pending.length > 1 ? 's' : ''} awaiting approval` : ''}</span></summary>
    <div>
      <p className="small muted"><code>{w.root}</code>{w.guideline ? <> · checked against <a href={`#/guideline/${w.guideline.id}`}>{w.guideline.id} v{w.guideline.version}</a></> : null}{w.git.head ? ` · head ${w.git.head}` : ''}{w.git.error ? ` · ${w.git.error}` : ''}</p>
      {pending.length ? <div style={{ marginBottom: 8 }}>{pending.map(r => <div key={r.id} data-write={r.id} className={`small${r.id === focusWrite ? ' focusrow' : ''}`} style={{ padding: '5px 0', borderBottom: '1px solid var(--rule-2)' }}><b>{r.actor}</b> wants to <code>{r.tool}</code> <code>{r.path}</code>{r.reason ? ` — ${r.reason}` : ''}{r.run_id ? <> · <a href={`#/run/${r.run_id}`}>run</a></> : null}<div className="row" style={{ marginTop: 3 }}><button disabled={act.busy} onClick={() => act.run(() => call('workspace.decide_write', { id: r.id, outcome: 'approved', reason: 'approved by the human' }), q.reload)}>Approve</button><button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.decide_write', { id: r.id, outcome: 'rejected', reason: 'rejected by the human' }), q.reload)}>Reject</button></div></div>)}</div> : null}
      {act.error ? <div className="error">{act.error}</div> : null}
      <div className="row small" style={{ marginBottom: 6 }}>{!w.ok ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.init', { project_id: projectId }), q.reload)}>Create the required layout now</button> : null}{w.git.dirty ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.commit', { project_id: projectId, message: 'commit from the console' }), q.reload)}>Commit changes</button> : null}</div>
      <ProtectedDirs projectId={projectId} tick={tick} />
      {w.tree?.length ? <pre className="tree">{(w.tree as Any[]).map(t => `${'  '.repeat(Math.max(0, t.path.replace(/\/$/, '').split('/').length - 1))}${t.path.replace(/^.*\/(?=[^/]+\/?$)/, '')}`).join('\n')}</pre> : null}
      {(w.requests as Any[]).filter(r => r.status !== 'pending').length ? <details className="disclosure inline"><summary>decided writes ({(w.requests as Any[]).filter(r => r.status !== 'pending').length})</summary><div className="small">{(w.requests as Any[]).filter(r => r.status !== 'pending').map(r => <div key={r.id}><State v={r.status} /> {r.actor} · {r.path} · {r.decided_by}: {r.decision_reason}</div>)}</div></details> : null}
    </div>
  </details>
}



/**
 * The project's `Protected folder`s. Protecting one is something the company may also propose and a jury ratify;
 * releasing one is a person's alone, and this is where that happens. The list lives on the project record rather than
 * in the folder itself, so no persona can read or edit the thing that constrains it.
 */
function ProtectedDirs({ projectId, tick }: { projectId: string; tick: number }) {
  const q = useAsync(() => call<Any[]>('workspace.protected_dirs', { project_id: projectId }), [projectId, tick])
  const act = useAction()
  const [draft, setDraft] = useState<Any[] | null>(null)
  const dirs = draft ?? q.data
  if (!dirs) return null
  const set = (i: number, patch: Any) => setDraft(dirs.map((d, j) => j === i ? { ...d, ...patch } : d))
  return <details className="disclosure inline">
    <summary>Protected folders ({dirs.length})</summary>
    <div className="small">
      <p className="muted">A persona may read these, and may not write in one until a jury lets its run in. The project folder itself, <code>.git/</code> and <code>Personas/</code> cannot be protected.</p>
      {dirs.map((d, i) => <div key={i} className="row" style={{ marginBottom: 4 }}>
        <input style={{ flex: 2 }} placeholder="Data/raw" value={d.path} onChange={e => set(i, { path: e.currentTarget.value })} />
        <input style={{ flex: 2 }} placeholder="jury roles, comma separated" value={(d.jury ?? []).join(', ')} onChange={e => set(i, { jury: e.currentTarget.value.split(',').map(x => x.trim()).filter(Boolean) })} />
        <input style={{ flex: 3 }} placeholder="why it is guarded" value={d.reason ?? ''} onChange={e => set(i, { reason: e.currentTarget.value })} />
        <button className="quiet" onClick={() => setDraft(dirs.filter((_, j) => j !== i))}>Remove</button>
      </div>)}
      <div className="row">
        <button className="quiet" onClick={() => setDraft([...dirs, { path: '', jury: [], reason: '' }])}>Add a folder</button>
        {draft ? <button className="primary" disabled={act.busy} onClick={() => act.run(() => call('workspace.set_protected_dirs', { project_id: projectId, dirs: draft.filter(d => d.path.trim()) }), () => { setDraft(null); q.reload() })}>Save</button> : null}
        {draft ? <button className="quiet" onClick={() => setDraft(null)}>Cancel</button> : null}
      </div>
      {act.error ? <div className="error">{act.error}</div> : null}
    </div>
  </details>
}

/**
 * One held write, on a page about nothing else. A write outside the project folder is a decision the human makes on the
 * path, the reason and the run that asked for it — not something to find in a folded panel on a page about the project.
 */
export function WriteRequestPage({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('workspace.request', { id }), [id, tick])
  const act = useAction()
  // Approving one path is the default: a held path is a file, and every approval used to quietly open its whole folder.
  const [subtree, setSubtree] = useState(false)
  // What the persona is told when this is refused. The guard repeats it at its next attempt, so it is written to be
  // read by the persona rather than filed: "not that folder, use Results/" is worth more than "no". Rejections only —
  // nothing carries an approval's reason back to the work, so a box beside Approve would promise something false.
  const [reason, setReason] = useState('')
  const r = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!r) return <div className="muted">Reading the request…</div>
  const decided = r.status !== 'pending'
  const folder = String(r.path).replace(/\/[^/]*$/, '') || '/'
  // Asking is recorded on the request, so the question survives leaving the page — and so does the reason it failed.
  const attempts: { at: number; error?: string }[] = r.explanation_asks ?? []
  const failed = r.explanation || r.explaining ? undefined : attempts.at(-1)?.error
  return <div>
    <div className="crumbs"><a href="#/">Inbox</a> › <a href={`#/project/${r.project_id}`}>{r.project_name}</a> › write outside the folder</div>
    <h2>{r.actor} wants to <code>{r.tool}</code> outside the project folder</h2>
    <p className="small muted">Asked {fmtDate(r.created_at)}{r.run_id ? <> · from <a href={`#/run/${r.run_id}`}>the run</a></> : null} · the project folder is <code>{r.root}</code>, and this path is outside it.</p>
    {r.refused ? <div className="note small" style={{ marginBottom: 10 }}>
      Asked again. <a href={`#/write/${r.refused.id}`}>{r.refused.decided_by || 'A person'} refused it</a> {fmtDate(r.refused.at)}: <em>{r.refused.decision_reason || 'no reason was given'}</em>
    </div> : null}
    <table className="kv"><tbody>
      <tr><th>Path</th><td><code>{r.path}</code></td></tr>
      {r.refused ? <tr><th>What changed</th><td>{r.reason || <span className="faint">nothing was stated</span>}</td></tr> : null}
      <tr><th>Tool</th><td><code>{r.tool}</code></td></tr>
      <tr><th>Who asks</th><td>{r.actor}</td></tr>
      <tr><th>What it does</th><td>{r.explanation ? r.explanation.what : <span className="faint">not asked yet</span>}</td></tr>
      <tr><th>Why</th><td>{r.explanation ? r.explanation.why : r.reason || <span className="faint">no reason given</span>}</td></tr>
      <tr><th>Status</th><td><State v={r.status} />{decided ? ` · ${r.decided_by}: ${r.decision_reason}${r.scope === 'subtree' ? ` (and everything in ${folder})` : ''}` : ''}</td></tr>
    </tbody></table>
    <div className="row small" style={{ marginTop: 10 }}>
      {r.explanation ? null : r.explaining
        ? <span className="faint">Asking… since {fmtTime(r.explanation_asks?.at(-1)?.at)}</span>
        : <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.explain_write', { id: r.id }), q.reload)}>{attempts.length ? 'Ask again' : 'Ask why'}</button>}
      <button className="quiet" onClick={() => go(`write/${r.id}/chat`)}>Chat about it{r.chat?.length ? ` (${Math.ceil(r.chat.length / 2)})` : ''}</button>
    </div>
    {failed ? <div className="error">
      Could not explain{attempts.length > 1 ? ` (${attempts.length} attempts)` : ''}: <code>{failed}</code>
    </div> : null}
    {decided ? null : <div style={{ marginTop: 12 }}>
      <label className="small" style={{ display: 'block', marginBottom: 6 }}><input type="checkbox" checked={subtree} onChange={e => setSubtree(e.currentTarget.checked)} /> and everything in <code>{folder}</code> from now on</label>
      <textarea className="small" rows={2} style={{ display: 'block', width: '100%', marginBottom: 6 }} placeholder="Why not — the persona is told this when it tries that path again (optional)"
        value={reason} onChange={e => setReason(e.currentTarget.value)} />
      <div className="row">
        <button className="primary" disabled={act.busy} onClick={() => act.run(() => call('workspace.decide_write', { id: r.id, outcome: 'approved', reason: 'approved by the human', scope: subtree ? 'subtree' : 'path' }), q.reload)}>Approve this write</button>
        <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('workspace.decide_write', { id: r.id, outcome: 'rejected', reason }), q.reload)}>Reject it</button>
      </div>
    </div>}
    {act.error ? <div className="error">{act.error}</div> : null}
    {decided ? <p className="small muted" style={{ marginTop: 12 }}>Nothing is left to decide here. <a onClick={() => go('')}>Back to the inbox</a>.</p> : null}
  </div>
}

/**
 * Talking to the persona about a write it made. Its own route rather than a modal over the request, so it is linkable
 * and reloadable like every other drill-down. Nothing said here reaches the step the persona is parked in.
 */
export function WriteChatPage({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('workspace.request', { id }), [id, tick])
  const act = useAction()
  const [text, setText] = useState('')
  const r = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!r) return <div className="muted">Reading the request…</div>
  const ask = () => { const t = text.trim(); if (!t) return; act.run(() => call('workspace.chat_write', { id: r.id, text: t }), () => { setText(''); q.reload() }) }
  const turns = (r.chat ?? []) as Any[]
  return <div>
    <div className="crumbs"><a href="#/">Inbox</a> › <a href={`#/project/${r.project_id}`}>{r.project_name}</a> › <a href={`#/write/${r.id}`}>write outside the folder</a> › chat</div>
    <h2>About {r.actor}&rsquo;s write to <code>{r.path}</code></h2>
    <p className="small muted">This conversation stays here. The persona answers from what it knew when it made the write, and nothing it says goes back into its work.</p>
    <div className="chat">
      {r.explanation ? <div className="turn system"><div className="who" /><div className="text">{r.explanation.what} {r.explanation.why}</div></div> : null}
      {turns.length ? null : <div className="turn system"><div className="who" /><div className="text">Nothing asked yet.</div></div>}
      {turns.map((t, i) => <div key={i} className={`turn ${t.role === 'human' ? 'user' : 'agent'}`}><div className="who">{t.role === 'human' ? 'You' : r.actor}</div><div className="text plain">{t.text}</div></div>)}
      {act.busy ? <div className="turn system"><div className="who" /><div className="text"><span className="pulse" />thinking</div></div> : null}
    </div>
    <div className="row" style={{ marginTop: 8 }}>
      <input style={{ flex: 1 }} placeholder="Ask about this write" value={text} onChange={e => setText(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') ask() }} disabled={act.busy} />
      <button className="primary" disabled={act.busy || !text.trim()} onClick={ask}>Ask</button>
    </div>
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}

/**
 * Talking about a `Write claim`. Same surface as the chat about a held write, with one difference that matters: you
 * pick who answers. A blocked claim's interesting question is usually "why did you block it", and that is a juror's
 * to answer, not the persona that asked.
 */
export function ClaimChatPage({ id, tick }: { id: string; tick: number }) {
  const q = useAsync(() => call<Any>('workspace.claim', { id }), [id, tick])
  const act = useAction()
  const [text, setText] = useState('')
  const [to, setTo] = useState<string | null>(null)
  const c = q.data
  if (q.error) return <div className="error">{q.error}</div>
  if (!c) return <div className="muted">Reading the claim…</div>
  const voices: string[] = c.voices ?? []
  const partner = to ?? c.actor ?? voices[0]
  const ask = () => { const t = text.trim(); if (!t || !partner) return; act.run(() => call('workspace.chat_claim', { id: c.id, to: partner, text: t }), () => { setText(''); q.reload() }) }
  const turns = ((c.chat ?? []) as Any[]).filter(t => t.role === 'human' || t.actor === partner)
  const state = c.state === 'completed' ? 'approved' : c.state === 'aborted' ? 'rejected' : c.state === 'interrupted' ? 'blocked with nobody deciding it' : 'still being judged'
  return <div>
    <div className="crumbs"><a href="#/">Inbox</a> › <a href={`#/project/${c.project_id}`}>{c.project_id}</a> › <a href={`#/run/${c.id}`}>write claim</a> › chat</div>
    <h2>{c.actor} asked to write in <code>{c.dir}/</code></h2>
    <p className="small muted">{state} · wants <code>{c.path}</code> · {fmtDate(c.created_at)}</p>
    <table className="kv"><tbody><tr><th>Intent</th><td>{c.intent}</td></tr></tbody></table>
    <div className="row small" style={{ margin: '8px 0' }}>{voices.map(v => <button key={v} className={v === partner ? '' : 'quiet'} onClick={() => setTo(v)}>{v === c.actor ? `${v} (asked)` : `${v} (judged)`}</button>)}</div>
    <div className="chat">
      {turns.length ? null : <div className="turn system"><div className="who" /><div className="text">Nothing asked of {partner} yet.</div></div>}
      {turns.map((t, i) => <div key={i} className={`turn ${t.role === 'human' ? 'user' : 'agent'}`}><div className="who">{t.role === 'human' ? 'You' : t.actor}</div><div className="text plain">{t.text}</div></div>)}
      {act.busy ? <div className="turn system"><div className="who" /><div className="text"><span className="pulse" />thinking</div></div> : null}
    </div>
    <div className="row" style={{ marginTop: 8 }}>
      <input style={{ flex: 1 }} placeholder={`Ask ${partner}`} value={text} onChange={e => setText(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') ask() }} disabled={act.busy} />
      <button className="primary" disabled={act.busy || !text.trim()} onClick={ask}>Ask</button>
    </div>
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}

/** Templates: company-wide set with project adaptations; the secretary owns them. */
export function TemplateList({ tick, projectId }: { tick: number; projectId?: string }) {
  const q = useAsync(() => call<Any[]>('templates.list', projectId ? { project_id: projectId } : {}), [tick, projectId])
  const act = useAction()
  const [draft, setDraft] = useState<{ id: string; change: string } | null>(null)
  const list = (q.data ?? []).filter(t => t.current && t.status === 'active')
  const scope = (t: Any) => [t.scope === 'project' ? `adapted for ${t.project_id}` : 'company', t.kind, t.applies_to.processes.length ? `processes: ${t.applies_to.processes.join(', ')}` : null, t.applies_to.stages.length ? `stages: ${t.applies_to.stages.join(', ')}` : null, t.applies_to.artefact_kinds.length ? `for ${t.applies_to.artefact_kinds.join('/')}` : null].filter(Boolean).join(' · ')
  const body = <>
    {draft ? <div className="form" style={{ marginBottom: 10 }}><input placeholder={projectId ? 'Company template id to adapt for this project' : 'Template id to update (empty = new template)'} value={draft.id} onChange={e => setDraft({ ...draft, id: e.target.value })} /><textarea rows={3} placeholder="What the template should contain, and why" value={draft.change} onChange={e => setDraft({ ...draft, change: e.target.value })} /><div className="row"><button className="primary" disabled={act.busy || !draft.change.trim() || (Boolean(projectId) && !draft.id)} onClick={() => act.run(() => call('templates.request_change', { ...(draft.id ? { template_id: draft.id } : {}), ...(projectId ? { project_id: projectId } : {}), rationale: draft.change.split('\n')[0], change: draft.change }), () => setDraft(null))}>{projectId ? 'Start the project adaptation (management gates)' : 'Start the template change (management + chairman gate)'}</button></div>{act.error ? <div className="error">{act.error}</div> : null}</div> : null}
    <div className="rows">{list.map(t => <div key={t.id} className="rowitem" onClick={() => go(`template/${t.template_id}${t.scope === 'project' ? `?project=${t.project_id}` : ''}`)}><div><div className="t">{t.title} <span className="faint">{t.template_id} v{t.version}</span></div><div className="d">{scope(t)}{t.purpose ? ` — ${t.purpose}` : ''}</div></div><div className="small muted">{fmtDate(t.created_at)}</div></div>)}</div>
  </>
  if (projectId) return <details className="disclosure"><summary>Templates <span className="faint">{list.filter(t => t.scope === 'project').length} adapted · {list.filter(t => t.scope === 'company').length} inherited</span></summary><div><div className="row small" style={{ marginBottom: 6 }}><span className="muted">Company templates apply here unless the project adapted them. The secretary drafts adaptations; this project's management gates them.</span><button className="quiet" onClick={() => setDraft(draft ? null : { id: '', change: '' })}>Adapt a template</button></div>{body}</div></details>
  return <div>
    <div className="row end"><button onClick={() => setDraft(draft ? null : { id: '', change: '' })}>Propose a template</button></div>
    <p className="small muted">What deliverables look like. Company templates are seeded from <code>templates/*.md</code> and changed by the secretary through template-change (management + chairman jury); projects adapt them through project-template-change (their management). Agents see the templates for their step and record which one an artefact follows; the secretary checks consistency at every project gate, allowing justified deviations.</p>
    {body}
  </div>
}

export function TemplateView({ id, projectId, version, tick }: { id: string; projectId?: string; version?: string; tick: number }) {
  const q = useAsync(() => call<Any>('templates.get', { id, ...(projectId ? { project_id: projectId, strict: '1' } : {}), ...(version ? { version } : {}) }), [id, projectId, version, tick])
  const [diffFrom, setDiffFrom] = useState<string | null>(null)
  const diff = useAsync(() => diffFrom && q.data ? call<Any>('templates.diff', { from: diffFrom, to: q.data.id }) : Promise.resolve(null), [diffFrom, q.data?.id])
  const [editing, setEditing] = useState(false)
  const act = useAction()
  if (q.error) return <div className="error">{q.error}</div>
  const t = q.data
  if (!t) return <div className="muted">Loading…</div>
  const scopeKey = t.scope === 'project' ? t.project_id : 'company'
  const discuss = () => go('meeting/new', { purpose: 'template_change', template: t.template_id, project: t.scope === 'project' ? t.project_id : undefined, agenda: `Template change for "${t.title}" (${t.template_id} v${t.version}${t.scope === 'project' ? `, adapted for ${t.project_id}` : ''}): which section should change, what structure instead, and why. End with the exact new template text.` })
  return <div>
    <div className="crumbs"><span><a href="#/library/templates">Templates</a></span><span>{t.template_id}</span>{t.scope === 'project' ? <span>{t.project_id}</span> : null}</div>
    <div className="header" style={{ marginBottom: 8 }}><div><div className="title">{t.title}</div><div className="meta">{t.template_id} · v{t.version} · {t.scope === 'project' ? <>adapted for <a href={`#/project/${t.project_id}`}>{t.project_id}</a></> : 'company'} · {t.kind} · <State v={t.status} /> · {t.source} · {fmtTime(t.created_at)} by {t.created_by}{t.run_id ? <> · <a href={`#/run/${t.run_id}`}>run</a></> : null}</div></div>
      <div className="row"><button className={editing ? '' : 'primary'} onClick={() => setEditing(e => !e)} disabled={t.status !== 'active'}>{editing ? 'Cancel editing' : 'Edit'}</button><button onClick={discuss}>Discuss in a meeting</button><button className="quiet" onClick={() => { const change = prompt(t.scope === 'project' ? 'What should change in this adaptation, and why? The project-template-change process (project management) gates it.' : 'What should change, and why? The secretary drafts it; management and chairman gate it.'); if (change) act.run(() => call('templates.request_change', { template_id: t.template_id, ...(t.scope === 'project' ? { project_id: t.project_id } : {}), rationale: change.split('\n')[0], change })) }}>Let the agents propose an update</button></div></div>
    {act.error ? <div className="error">{act.error}</div> : null}
    {editing ? <DocEditor kind="template" doc={t} onDone={() => { setEditing(false); q.reload() }} /> : null}
    <p className="small muted">{t.purpose}{t.company ? <> · inherits from the company version v{t.company.version} (<a onClick={() => setDiffFrom(diffFrom ? null : t.company.id)}>{diffFrom ? 'hide' : 'show'} differences</a>)</> : null}{t.adaptations?.length ? <> · adapted by {t.adaptations.map((a: Any) => <a key={a.project_id} href={`#/template/${t.template_id}?project=${a.project_id}`} style={{ marginLeft: 6 }}>{a.project_id} v{a.version}</a>)}</> : null}{t.change_summary ? ` — ${t.change_summary}` : ''}</p>
    <div className="row small" style={{ marginBottom: 8 }}>Versions: {t.versions.map((v: Any) => <a key={v.version} className={v.version === t.version ? 'sel' : ''} href={`#/template/${t.template_id}?${t.scope === 'project' ? `project=${t.project_id}&` : ''}version=${v.version}`} title={`${v.change_summary} · ${fmtDate(v.created_at)}`}>v{v.version}{v.current ? ' (current)' : ''}</a>)}{t.versions.length > 1 ? <span className="muted">· compare with {t.versions.filter((v: Any) => v.version !== t.version).map((v: Any) => <a key={v.version} onClick={() => setDiffFrom(diffFrom === `${t.template_id}@${scopeKey}@${v.version}` ? null : `${t.template_id}@${scopeKey}@${v.version}`)} style={{ marginLeft: 6 }}>v{v.version}</a>)}</span> : null}</div>
    {diff.data ? <pre className="diff">{diff.data.lines.map((l: [string, string], i: number) => <div key={i} className={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}>{l[0]} {l[1]}</div>)}</pre> : <div className="doc"><pre className="tpl">{t.body_md}</pre></div>}
  </div>
}

/** Direct edit by the human: a new version (patch bump) with source `human`, audited like every other change. */
function DocEditor({ kind, doc, onDone }: { kind: 'guideline' | 'template'; doc: Any; onDone: () => void }) {
  const act = useAction()
  const bump = (v: string) => { const [a, b, c] = v.split('.').map(Number); return `${a}.${b}.${(c ?? 0) + 1}` }
  const list = (xs: string[] | undefined) => (xs ?? []).join(', ')
  const parse = (s: string) => s.split(',').map(x => x.trim()).filter(Boolean)
  const [title, setTitle] = useState<string>(doc.title)
  const [body, setBody] = useState<string>(doc.body_md)
  const [summary, setSummary] = useState('')
  const [version, setVersion] = useState(bump(doc.version))
  const [purpose, setPurpose] = useState<string>(doc.purpose ?? '')
  const [onDemand, setOnDemand] = useState<boolean>(Boolean(doc.on_demand))
  const a = doc.applies_to ?? {}
  const [roles, setRoles] = useState(list(a.roles)), [processes, setProcesses] = useState(list(a.processes)), [stages, setStages] = useState(list(a.stages)), [steps, setSteps] = useState(list(a.steps)), [kinds, setKinds] = useState(list(a.artefact_kinds))
  const save = () => act.run(() => kind === 'guideline'
    ? call('guidelines.set', { guideline_id: doc.guideline_id, version, title, body_md: body, applies_to: { roles: parse(roles), processes: parse(processes), stages: parse(stages) }, on_demand: onDemand, tags: doc.tags ?? [], change_summary: summary || 'edited by the human' })
    : call('templates.set', { template_id: doc.template_id, version, title, body_md: body, kind: doc.kind, purpose, applies_to: { artefact_kinds: parse(kinds), processes: parse(processes), stages: parse(stages), steps: parse(steps) }, ...(doc.scope === 'project' ? { project_id: doc.project_id } : {}), change_summary: summary || 'edited by the human' }), onDone)
  return <div className="form editor" style={{ maxWidth: 'none', margin: '8px 0 14px' }}>
    <p className="small muted">You edit as the human: the result is v{version} with source <code>human</code>, becomes current immediately, and is audited. Prompts pick it up from the next step on. Use "Let the agents propose an update" if you want it drafted and gated instead.</p>
    <div className="row"><label style={{ flex: 1 }}>Title<input value={title} onChange={e => setTitle(e.target.value)} /></label><label style={{ width: 120 }}>New version<input value={version} onChange={e => setVersion(e.target.value)} /></label></div>
    {kind === 'template' ? <label>Purpose<input value={purpose} onChange={e => setPurpose(e.target.value)} /></label> : null}
    <div className="row">
      {kind === 'guideline' ? <label style={{ flex: 1 }}>Roles (empty = all)<input value={roles} onChange={e => setRoles(e.target.value)} placeholder="management, scientific" /></label> : <label style={{ flex: 1 }}>Artefact kinds (empty = all)<input value={kinds} onChange={e => setKinds(e.target.value)} placeholder="markdown, table" /></label>}
      <label style={{ flex: 1 }}>Processes (empty = all)<input value={processes} onChange={e => setProcesses(e.target.value)} placeholder="research-to-product" /></label>
      <label style={{ flex: 1 }}>Stages (empty = all)<input value={stages} onChange={e => setStages(e.target.value)} placeholder="ideation, validation" /></label>
      {kind === 'template' ? <label style={{ flex: 1 }}>Steps (empty = all)<input value={steps} onChange={e => setSteps(e.target.value)} /></label> : <label className="row" style={{ alignSelf: 'end', paddingBottom: 6 }}><input type="checkbox" checked={onDemand} onChange={e => setOnDemand(e.target.checked)} style={{ width: 'auto' }} /> read on demand (not injected)</label>}
    </div>
    <label>{kind === 'guideline' ? 'Guideline text (markdown)' : `Template text (${doc.kind})`}<textarea className="mono" style={{ minHeight: 360, fontFamily: 'ui-monospace, monospace', fontSize: 12.5 }} value={body} onChange={e => setBody(e.target.value)} /></label>
    <label>What changed and why<input value={summary} onChange={e => setSummary(e.target.value)} placeholder="One line; shown in the version history" /></label>
    <div className="row"><button className="primary" disabled={act.busy || !title.trim() || !body.trim()} onClick={save}>Save as v{version}</button><button className="quiet" onClick={onDone}>Cancel</button></div>
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}
