import { useState } from 'react'
import { call } from './api.ts'
import { useAction, useAsync } from './App.tsx'

type Any = Record<string, any>

export function PersonasView({ tick }: { tick: number }) {
  const projects = useAsync(() => call<Any[]>('projects.list'), [tick])
  const personas = useAsync(() => call<Any[]>('personas.list'), [tick])
  const roles = useAsync(() => call<Any[]>('roles.list'), [tick])
  const act = useAction()
  const [np, setNp] = useState({ id: '', display_name: '' })
  const [ni, setNi] = useState({ role: 'scientific', project_id: '', character_id: '', display_name: '', seniority: '2', character_md: '' })
  const [sel, setSel] = useState<string>('')
  const [q, setQ] = useState('')
  const [recall, setRecall] = useState<Any | null>(null)
  const [mem, setMem] = useState({ title: '', content: '' })
  return <div className="grid2">
    <div>
      <div className="panel"><h2>Roles (shared doctrine)</h2>{(roles.data ?? []).map(r => <details key={r.role}><summary><b>{r.display_name}</b> <span className="muted small">{r.role} · tools: {r.tools.join(', ') || 'none'}{r.model ? ` · ${r.provider}/${r.model}` : ''}</span></summary><pre className="small wrap" style={{ background: '#f8fafc', padding: 8, borderRadius: 8 }}>{r.persona_md}</pre></details>)}<div className="row" style={{ marginTop: 8 }}><button onClick={() => act.run(() => call('roles.reload'))}>Reload role files & guidelines</button></div></div>
      <div className="panel"><h2>Projects</h2><div className="list">{(projects.data ?? []).map(p => <div key={p.id} className="item" style={{ cursor: 'default' }}><b>{p.display_name}</b> <span className="muted small">{p.id}</span></div>)}</div>
        <div className="row" style={{ marginTop: 8 }}><input placeholder="id (kebab-case)" value={np.id} onChange={e => setNp({ ...np, id: e.target.value })} /><input placeholder="display name" value={np.display_name} onChange={e => setNp({ ...np, display_name: e.target.value })} /><button disabled={!np.id} onClick={() => act.run(() => call('projects.create', { id: np.id, display_name: np.display_name || np.id }), () => setNp({ id: '', display_name: '' }))}>Create</button></div></div>
      <div className="panel"><h2>New persona instance</h2><div className="small muted">role × project × character — multiple characters per role, seniority 1 (junior) … 5 (head).</div>
        <div className="row" style={{ marginTop: 8 }}><select style={{ width: 160 }} value={ni.role} onChange={e => setNi({ ...ni, role: e.target.value })}>{(roles.data ?? []).map(r => <option key={r.role}>{r.role}</option>)}</select><input placeholder="project id" value={ni.project_id} onChange={e => setNi({ ...ni, project_id: e.target.value })} /><input placeholder="character id (e.g. dr-aris)" value={ni.character_id} onChange={e => setNi({ ...ni, character_id: e.target.value })} /></div>
        <div className="row" style={{ marginTop: 6 }}><input placeholder="display name" value={ni.display_name} onChange={e => setNi({ ...ni, display_name: e.target.value })} /><input style={{ width: 70 }} value={ni.seniority} onChange={e => setNi({ ...ni, seniority: e.target.value })} title="seniority 1-5" /></div>
        <textarea style={{ marginTop: 6 }} placeholder="Character flavour (optional markdown appended to the role persona)" value={ni.character_md} onChange={e => setNi({ ...ni, character_md: e.target.value })} />
        <div className="row" style={{ marginTop: 6 }}><button className="primary" disabled={act.busy || !ni.project_id || !ni.character_id} onClick={() => act.run(() => call('personas.create', { ...ni, seniority: Number(ni.seniority) || 1 }), () => setNi({ ...ni, character_id: '', display_name: '', character_md: '' }))}>Create persona</button>{act.error ? <span className="error">{act.error}</span> : null}</div></div>
    </div>
    <div>
      <div className="panel"><h2>Personas</h2><div className="list">{(personas.data ?? []).map(p => <div key={p.id} className={`item ${sel === p.id ? 'active' : ''}`} onClick={() => { setSel(p.id); setRecall(null) }}><div className="row" style={{ justifyContent: 'space-between' }}><b>{p.display_name}</b><span className="badge">seniority {p.seniority}</span></div><div className="small muted">{p.id} · {p.memory_count} memories · persona v{p.persona_version} · guidelines {p.guideline_hash}{p.model ? ` · ${p.provider}/${p.model}` : ''}</div></div>)}{personas.data?.length === 0 ? <div className="muted small">Instances are created automatically as `role:project:default` when a run with a project needs one.</div> : null}</div></div>
      {sel ? <div className="panel"><h2>Memory of {sel}</h2>
        <div className="row"><input placeholder="recall query" value={q} onChange={e => setQ(e.target.value)} /><button disabled={!q} onClick={() => act.run(async () => setRecall(await call('personas.recall', { id: sel, query: q })))}>Recall</button></div>
        {recall ? <div className="small" style={{ marginTop: 8 }}>{(['instance', 'project', 'shared', 'global'] as const).map(k => <div key={k}><h3>{k} ({recall[k].length})</h3>{recall[k].map((h: Any) => <div key={h.item.id} className="item" style={{ cursor: 'default', marginBottom: 4 }}><b>{h.item.title}</b> <span className="muted">score {h.score.toFixed(2)}</span><div>{h.item.content.slice(0, 300)}</div>{k !== 'shared' ? <button style={{ marginTop: 4 }} onClick={() => act.run(() => call('personas.promote', { knowledge_id: h.item.id }))}>Promote to shared pool</button> : null}</div>)}</div>)}</div> : null}
        <h3>Add a memory</h3><input placeholder="title" value={mem.title} onChange={e => setMem({ ...mem, title: e.target.value })} /><textarea style={{ marginTop: 6 }} placeholder="content" value={mem.content} onChange={e => setMem({ ...mem, content: e.target.value })} /><div className="row" style={{ marginTop: 6 }}><button disabled={!mem.title || !mem.content} onClick={() => act.run(() => call('personas.remember', { id: sel, ...mem }), () => setMem({ title: '', content: '' }))}>Remember</button></div>
      </div> : null}
    </div>
  </div>
}
