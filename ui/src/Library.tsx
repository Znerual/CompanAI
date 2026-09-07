import { useState } from 'react'
import { call, fmtDate, fmtUsd } from './api.ts'
import { go, useAction, useAsync } from './App.tsx'

type Any = Record<string, any>
const KINDS = ['repo', 'publication', 'dataset', 'document', 'note', 'other'] as const
const KIND_LABEL: Record<string, string> = { repo: 'Code repositories', publication: 'Publications', dataset: 'Datasets', document: 'Documents', note: 'Notes', other: 'Other' }

/** The company library: what Leitprojekte catalogued, searchable by text and meaning. */
export function Library({ tick, projectId }: { tick: number; projectId?: string }) {
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const stats = useAsync(() => call<Any>('catalogue.stats'), [tick])
  const params = { ...(kind ? { kind } : {}), ...(projectId ? { project_id: projectId } : {}) }
  const results = useAsync(() => query ? call<Any[]>('catalogue.search', { query, top_k: 40, ...params }).then(hits => ({ total: hits.length, entries: hits.map(h => ({ ...h.entry, _via: h.via })) })) : call<Any>('catalogue.list', { ...params, limit: 50, offset: page * 50 }), [query, kind, page, projectId, tick])
  const total = stats.data?.total ?? 0
  return <div>
    {!projectId ? <div className="row between"><h2>Library</h2><span className="small muted">{total ? `${total} entries, ${stats.data?.annotated ?? 0} annotated` : ''}</span></div> : null}
    {!total && stats.data ? <div className="empty">The catalogue is empty. Create a Leitprojekt with roots to survey and start the process “Index the company's knowledge”.</div> : null}
    <div className="row" style={{ marginBottom: 8 }}>
      <input style={{ flex: 1 }} placeholder="Search the library: topic, method, dataset, venue, file name" value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { setQuery(q.trim()); setPage(0) } }} />
      <button className="primary" onClick={() => { setQuery(q.trim()); setPage(0) }}>Search</button>
      {query ? <button className="quiet" onClick={() => { setQ(''); setQuery(''); setPage(0) }}>Clear</button> : null}
    </div>
    <div className="row" style={{ gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
      <button className={`quiet ${kind === '' ? 'sel' : ''}`} onClick={() => { setKind(''); setPage(0) }}>All{stats.data ? ` (${total})` : ''}</button>
      {KINDS.map(k => <button key={k} className={`quiet ${kind === k ? 'sel' : ''}`} onClick={() => { setKind(k); setPage(0) }}>{KIND_LABEL[k]}{stats.data?.by_kind?.[k] ? ` (${stats.data.by_kind[k]})` : ''}</button>)}
    </div>
    {results.error ? <div className="error">{results.error}</div> : null}
    <div className="rows">
      {(results.data?.entries ?? []).map((e: Any) => <Entry key={e.id} e={e} />)}
      {results.data && !results.data.entries.length && total ? <div className="muted small">Nothing matches.</div> : null}
    </div>
    {!query && results.data && results.data.total > 50 ? <div className="row" style={{ marginTop: 8 }}><button className="quiet" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</button><span className="small muted">{page * 50 + 1}–{Math.min((page + 1) * 50, results.data.total)} of {results.data.total}</span><button className="quiet" disabled={(page + 1) * 50 >= results.data.total} onClick={() => setPage(p => p + 1)}>Next</button></div> : null}
    {stats.data?.by_root && Object.keys(stats.data.by_root).length && !projectId ? <p className="small muted" style={{ marginTop: 16 }}>Roots: {Object.entries(stats.data.by_root).map(([r, n]) => `${r} (${n})`).join(' · ')}</p> : null}
  </div>
}

function Entry({ e }: { e: Any }) {
  const [open, setOpen] = useState(false)
  const m = e.meta ?? {}
  const facts: string[] = []
  if (e.kind === 'repo') { if (m.languages) facts.push(Object.keys(m.languages).slice(0, 3).join('/')); if (m.last_commit_at) facts.push(`last commit ${new Date(m.last_commit_at).toISOString().slice(0, 10)}`); if (m.commits) facts.push(`${m.commits} commits`) }
  if (e.kind === 'publication') { if (m.folder) facts.push(m.folder); if (m.pages) facts.push(`${m.pages} pages`); if (m.author) facts.push(String(m.author).slice(0, 60)) }
  if (e.kind === 'dataset') { if (m.files) facts.push(`${m.files} files`); if (m.extensions) facts.push(Object.keys(m.extensions).slice(0, 3).join(' ')) }
  if (e.kind === 'document' || e.kind === 'note') { if (m.folder) facts.push(m.folder) }
  return <div className="rowitem" style={{ cursor: 'default' }} onClick={() => setOpen(o => !o)}>
    <div>
      <div className="t"><span className="state">{e.kind}</span> {e.title}{e.sensitive ? <span className="faint small" title="Agents see this entry by name and path only: no excerpt, no summary in search or index."> · sensitive</span> : null}{e._via === 'vector' ? <span className="faint small"> · by meaning</span> : null}</div>
      <div className="d"><code style={{ fontSize: 12 }}>{e.path}</code>{facts.length ? ` · ${facts.join(' · ')}` : ''}</div>
      {e.summary ? <div className="d" style={{ marginTop: 3 }}>{e.summary}</div> : <div className="d faint" style={{ marginTop: 3 }}>not yet annotated</div>}
      {e.tags?.length ? <div className="small muted" style={{ marginTop: 2 }}>{e.tags.join(', ')}{e.related_projects?.length ? <> · related: {e.related_projects.map((p: string, i: number) => <span key={p}>{i ? ', ' : ''}<a onClick={ev => { ev.stopPropagation(); go(`project/${p}`) }}>{p}</a></span>)}</> : null}</div> : null}
      {open ? <div className="small" style={{ marginTop: 6, whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>{e.excerpt ? e.excerpt.slice(0, 1500) : 'No excerpt (sensitive folder or binary).'}<div className="faint" style={{ marginTop: 4 }}>indexed {fmtDate(e.indexed_at)}{e.annotated_at ? ` · annotated ${fmtDate(e.annotated_at)} by ${e.annotated_by}` : ''}{e.project_id ? <> · Leitprojekt <a onClick={ev => { ev.stopPropagation(); go(`project/${e.project_id}`) }}>{e.project_id}</a></> : null}</div></div> : null}
    </div>
    <div className="small muted">{e.size_bytes >= 1e6 ? `${(e.size_bytes / 1e6).toFixed(1)} MB` : e.size_bytes ? `${Math.max(1, Math.round(e.size_bytes / 1e3))} KB` : ''}</div>
  </div>
}

/** Leitprojekt header block: charter (editable), monthly spend against the cap, catalogue counts, scan button. */
export function LeitPanel({ project, overview, reload }: { project: Any; overview: Any; reload: () => void }) {
  const act = useAction()
  const [edit, setEdit] = useState(false)
  const c = project.charter ?? { mission: '', standing_questions: [], roots: [] }
  const [mission, setMission] = useState(c.mission ?? '')
  const [questions, setQuestions] = useState((c.standing_questions ?? []).join('\n'))
  const [roots, setRoots] = useState((c.roots ?? []).join('\n'))
  const [cap, setCap] = useState(project.monthly_cap_usd !== undefined ? String(project.monthly_cap_usd) : '')
  const [booking, setBooking] = useState(Boolean(project.default_booking))
  const save = () => act.run(() => call('projects.update', { id: project.id, charter: { mission, standing_questions: questions, roots }, monthly_cap_usd: cap.trim() === '' ? null : Number(cap), default_booking: booking }), () => { setEdit(false); reload() })
  const scan = () => act.run(() => call('catalogue.scan', { project_id: project.id }), reload)
  return <div className="panel" style={{ margin: '8px 0 14px', padding: '10px 12px', border: '1px solid var(--rule-2)', borderRadius: 4 }}>
    <div className="row between"><div><b>Leitprojekt</b> <span className="small muted">umbrella work without a deliverable; spend that belongs to no run or meeting is booked here{project.default_booking ? ' (default booking)' : ''}</span></div><div className="row"><span className="small muted">this month {fmtUsd(overview.month_spent_usd)}{project.monthly_cap_usd !== undefined ? ` of ${fmtUsd(project.monthly_cap_usd)}` : ''}</span>{!edit ? <button className="quiet" onClick={() => setEdit(true)}>Edit charter</button> : null}</div></div>
    {!edit ? <div className="small" style={{ marginTop: 6 }}>
      {c.mission ? <div>{c.mission}</div> : <div className="muted">No mission yet.</div>}
      {c.standing_questions?.length ? <ul style={{ margin: '4px 0 0 18px' }}>{c.standing_questions.map((q: string) => <li key={q}>{q}</li>)}</ul> : null}
      <div style={{ marginTop: 4 }}>Roots: {c.roots?.length ? c.roots.map((r: string) => <code key={r} style={{ marginRight: 8 }}>{r}</code>) : <span className="muted">none; the catalogue scanner has nothing to survey</span>}</div>
      <div className="row" style={{ marginTop: 6 }}><span>Catalogue: {overview.catalogue?.total ?? 0} entries, {overview.catalogue?.annotated ?? 0} annotated · <a href="#/library">open the library</a></span>{c.roots?.length ? <button className="quiet" disabled={act.busy} onClick={scan} title="Deterministic survey of the roots; annotation needs the librarian (start the knowledge-index process)">{act.busy ? 'Scanning…' : 'Scan roots now'}</button> : null}</div>
    </div> : <div className="form" style={{ marginTop: 8 }}>
      <label>Mission<textarea value={mission} onChange={e => setMission(e.target.value)} /></label>
      <label>Standing questions (one per line)<textarea value={questions} onChange={e => setQuestions(e.target.value)} /></label>
      <label>Roots to survey (absolute paths, one per line; read-only)<textarea value={roots} onChange={e => setRoots(e.target.value)} /></label>
      <div className="row"><label style={{ width: 160 }}>Monthly cap (USD)<input value={cap} onChange={e => setCap(e.target.value)} placeholder="none" /></label><label className="row" style={{ alignItems: 'center', gap: 6 }}><input type="checkbox" checked={booking} onChange={e => setBooking(e.target.checked)} /> default booking for unassignable spend</label></div>
      <div className="row"><button className="primary" disabled={act.busy} onClick={save}>Save</button><button className="quiet" onClick={() => setEdit(false)}>Cancel</button></div>
    </div>}
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}

/** Create a Leitprojekt: id, name, mission, roots, cap, booking. */
export function NewLeitprojekt({ onDone }: { onDone: (id: string) => void }) {
  const act = useAction()
  const [name, setName] = useState('')
  const [mission, setMission] = useState('')
  const [questions, setQuestions] = useState('')
  const [roots, setRoots] = useState('')
  const [cap, setCap] = useState('25')
  const [booking, setBooking] = useState(true)
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return <div className="form" style={{ margin: '10px 0 16px' }}>
    <div className="small muted">A Leitprojekt is the umbrella for strategic knowledge work and basic research that no delivery project can be billed for. Its runs start at once (no team staffing, no plan gate); what must be repeated later is a new run.</div>
    <div className="row"><label style={{ flex: 1 }}>Name<input value={name} onChange={e => setName(e.target.value)} placeholder="Knowledge & Library" /></label><label style={{ width: 200 }}>Id<input value={id} readOnly /></label></div>
    <label>Mission<textarea value={mission} onChange={e => setMission(e.target.value)} placeholder="Know what code, publications, documents and data we already have and where." /></label>
    <label>Standing questions (one per line)<textarea value={questions} onChange={e => setQuestions(e.target.value)} placeholder={'What optical-flow code and datasets do we own?\nWhich publications exist per topic?'} /></label>
    <label>Roots to survey (absolute paths, one per line; read-only)<textarea value={roots} onChange={e => setRoots(e.target.value)} placeholder={'/home/me/Code\n/home/me/Documents/publications'} /></label>
    <div className="row"><label style={{ width: 160 }}>Monthly cap (USD)<input value={cap} onChange={e => setCap(e.target.value)} /></label><label className="row" style={{ alignItems: 'center', gap: 6 }}><input type="checkbox" checked={booking} onChange={e => setBooking(e.target.checked)} /> book unassignable spend here</label></div>
    <div className="row"><button className="primary" disabled={act.busy || !id} onClick={() => act.run(async () => { await call('projects.create', { id, display_name: name.trim(), kind: 'leit', charter: { mission, standing_questions: questions, roots }, ...(cap.trim() ? { monthly_cap_usd: Number(cap) } : {}), default_booking: booking }); onDone(id) })}>Create Leitprojekt</button>{act.error ? <span className="error">{act.error}</span> : null}</div>
  </div>
}
