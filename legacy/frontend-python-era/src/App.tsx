import { useEffect, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import mermaid from 'mermaid'

mermaid.initialize({ startOnLoad: false, theme: 'base', themeVariables: { primaryColor: '#eef2ff' } })

type Process = any
type Run = any
type Artefact = any
type Proposal = any
type Decision = any
type Meeting = any

const API = '' // proxied

async function apiGet(path: string) {
  const r = await fetch(`${API}${path}`)
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  return r.json()
}
async function apiPost(path: string, body: any, headers: Record<string,string>={}) {
  const r = await fetch(`${API}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
  const ct = r.headers.get('content-type') || ''
  if (ct.includes('application/json')) return r.json()
  return r.text()
}

function Badge({ kind, children }: { kind: string, children: any }) {
  const cls = `badge badge-${kind}`
  return <span className={cls}>{children}</span>
}
function gateBadge(gateType: string) {
  const map: Record<string,string> = { none: 'pending', peer_review: 'running', budget_check: 'blocked', management: 'waiting', chairman: 'waiting' }
  return map[gateType] || 'pending'
}
function runBadge(s: string) {
  const map: Record<string,string> = { running: 'running', waiting_gate: 'waiting', completed: 'completed', failed: 'rejected', blocked_budget: 'blocked', pending: 'pending', interrupted: 'blocked' }
  return map[s] || 'pending'
}
function outcomeBadge(o: string) {
  const m: Record<string,string> = { approved: 'approved', rejected: 'rejected', amended: 'approved', auto_approved: 'approved', auto_rejected: 'rejected', pending: 'pending' }
  return m[o] || 'pending'
}

function MermaidBlock({ chart }: { chart: string }) {
  const [svg, setSvg] = useState<string>('')
  useEffect(() => {
    let alive = true
    mermaid.render('m'+Math.random().toString(36).slice(2,7), chart).then(({ svg }) => { if (alive) setSvg(svg) }).catch(() => setSvg(''))
    return () => { alive = false }
  }, [chart])
  if (!svg) return <pre className="mono">{chart}</pre>
  return <div dangerouslySetInnerHTML={{ __html: svg }} style={{ background: '#fff', border: '1px solid #e6e8eb', borderRadius: 8, padding: 8 }} />
}

function Markdown({ text }: { text: string }) {
  // Extract mermaid fences to render separately
  const parts: { type: 'md' | 'mermaid', content: string }[] = []
  const re = /```mermaid\n([\s\S]*?)```/g
  let last = 0
  let m: RegExpExecArray | null
  const s = text || ''
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) parts.push({ type: 'md', content: s.slice(last, m.index) })
    parts.push({ type: 'mermaid', content: m[1] })
    last = m.index + m[0].length
  }
  if (last < s.length) parts.push({ type: 'md', content: s.slice(last) })
  if (parts.length === 0) parts.push({ type: 'md', content: s })
  return (
    <div className="markdown">
      {parts.map((p, i) => p.type === 'mermaid' ? <MermaidBlock key={i} chart={p.content} /> : <ReactMarkdown key={i} remarkPlugins={[remarkGfm]}>{p.content}</ReactMarkdown>)}
    </div>
  )
}

export default function App() {
  const [processes, setProcesses] = useState<Process[]>([])
  const [selectedProcessId, setSelectedProcessId] = useState<string>('')
  const [runs, setRuns] = useState<Run[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string>('')
  const [pending, setPending] = useState<Proposal[]>([])
  const [artefacts, setArtefacts] = useState<Artefact[]>([])
  const [decisions, setDecisions] = useState<Decision[]>([])
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [projects, setProjects] = useState<any[]>([])
  const [personas, setPersonas] = useState<any[]>([])
  const [error, setError] = useState<string>('')

  const selectedProcess = useMemo(() => processes.find(p => p.id === selectedProcessId) || processes[0], [processes, selectedProcessId])
  const selectedRun = useMemo(() => runs.find(r => r.id === selectedRunId) || runs[0], [runs, selectedRunId])

  async function refreshAll() {
    try {
      setError('')
      const [procs, allRuns, pend, arts, decs, mts, projs, pers] = await Promise.all([
        apiGet('/api/processes'),
        apiGet('/api/runs'),
        apiGet('/api/approvals/pending').catch(()=>[]),
        apiGet('/api/artefacts').catch(()=>[]),
        apiGet('/api/decisions').catch(()=>[]),
        apiGet('/api/meetings').catch(()=>[]),
        apiGet('/api/projects').catch(()=>[]),
        apiGet('/api/personas').catch(()=>[]),
      ])
      setProcesses(procs)
      if (!selectedProcessId && procs[0]) setSelectedProcessId(procs[0].id)
      setRuns(allRuns)
      if (!selectedRunId && allRuns[0]) setSelectedRunId(allRuns[0].id)
      else if (allRuns.length && !allRuns.find((r:any)=>r.id===selectedRunId)) setSelectedRunId(allRuns[0].id)
      setPending(pend)
      setArtefacts(arts)
      setDecisions(decs)
      setMeetings(mts)
      setProjects(projs)
      setPersonas(pers)
    } catch (e:any) { setError(e.message) }
  }

  useEffect(() => { refreshAll(); const id = setInterval(refreshAll, 3000); return () => clearInterval(id) }, [selectedProcessId, selectedRunId])

  const runStageId = selectedRun?.current_stage_id
  const runDecisions = decisions.filter(d => d.session_id === selectedRun?.session_id)
  const runArtefacts = artefacts.filter(a => a.session_id === selectedRun?.session_id)
  const pendingForRun = pending.filter(p => p.session_id === selectedRun?.session_id)

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {/* Top bar */}
      <header style={{ position: 'sticky', top: 0, zIndex: 10, background: 'rgba(255,255,255,.85)', backdropFilter: 'blur(8px)', borderBottom: '1px solid var(--border)', padding: '.6rem 1rem', display: 'flex', gap: '.75rem', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: '.75rem', alignItems: 'center' }}>
          <div style={{ width: 32, height: 32, borderRadius: 8, background: '#0f172a', color: '#fff', display: 'grid', placeItems: 'center', fontWeight: 800, fontSize: '.85rem' }}>CΔ</div>
          <div>
            <div style={{ fontWeight: 800, fontSize: '.95rem', lineHeight: 1 }}>CompanAI</div>
            <div className="muted" style={{ fontSize: '.75rem' }}>process-native company OS — chain • gate • artefact • jury</div>
          </div>
          <div style={{ marginLeft: '.5rem', display: 'flex', gap: '.35rem' }}>
            <Badge kind="running">{processes.length} processes</Badge>
            <Badge kind="pending">{runs.length} runs</Badge>
            <Badge kind="waiting">{pending.length} pending gates</Badge>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '.4rem', alignItems: 'center' }}>
          <a href="/docs" target="_blank" className="btn btn-sm">Swagger</a>
          <a href="/metrics" target="_blank" className="btn btn-sm">Metrics</a>
          <button className="btn btn-sm btn-primary" onClick={refreshAll}>Refresh</button>
        </div>
      </header>

      {error && <div style={{ margin: '1rem', padding: '.6rem .8rem', background: 'var(--danger-weak)', border: '1px solid #fecdca', borderRadius: 8, color: 'var(--danger)', fontSize: '.86rem' }}>{error}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '280px 1fr', gap: '1rem', padding: '1rem', alignItems: 'start' }}>
        {/* Left nav: processes + runs */}
        <aside className="card" style={{ position: 'sticky', top: 64 }}>
          <div className="card-header">
            <b style={{ fontSize: '.9rem' }}>Processes</b>
            <span className="muted" style={{ fontSize: '.75rem' }}>{projects.length} projects • {personas.length} personas</span>
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            <div style={{ maxHeight: 320, overflow: 'auto' }}>
              {processes.map(p => (
                <button key={p.id} onClick={() => setSelectedProcessId(p.id)} style={{ width: '100%', textAlign: 'left', padding: '.6rem .75rem', border: 'none', borderBottom: '1px solid var(--border)', background: (selectedProcess?.id===p.id)?'var(--accent-weak)':'#fff', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: '.15rem' }}>
                  <span style={{ fontWeight: 700, fontSize: '.88rem', display: 'flex', gap: '.4rem', alignItems: 'center' }}>{p.display_name} <span className="mono muted" style={{ fontSize: '.7rem' }}>v{p.version}</span> {p.project_id && <span className="chip">{p.project_id}</span>}</span>
                  <span className="muted" style={{ fontSize: '.76rem' }}>{p.id} • {p.stages?.length||0} stages</span>
                  {p.depends_on?.length>0 && <span className="muted" style={{ fontSize: '.72rem' }}>depends_on: {p.depends_on.join(', ')}</span>}
                </button>
              ))}
            </div>
          </div>
          <div className="card-header" style={{ borderTop: '1px solid var(--border)' }}>
            <b style={{ fontSize: '.9rem' }}>Runs</b>
            <button className="btn btn-sm btn-primary" onClick={async () => {
              if (!selectedProcess) return
              const r = await apiPost(`/api/processes/${selectedProcess.id}/runs`, { initiator: 'human' })
              setSelectedRunId(r.id); refreshAll()
            }}>+ New run</button>
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            <div style={{ maxHeight: 420, overflow: 'auto' }}>
              {runs.filter(r=>!selectedProcess || r.process_id===selectedProcess.id).map(r => (
                <button key={r.id} onClick={() => setSelectedRunId(r.id)}
                  style={{ width: '100%', textAlign: 'left', padding: '.55rem .75rem', border: 'none', borderBottom: '1px solid var(--border)', background: (selectedRun?.id===r.id)?'#f8fafc':'#fff', cursor:'pointer' }}>
                  <div style={{ display:'flex', gap:'.35rem', alignItems:'center', flexWrap:'wrap' }}>
                    <span className="mono" style={{ fontWeight:700, fontSize:'.82rem' }}>{r.id}</span>
                    <Badge kind={runBadge(r.state)}>{r.state}</Badge>
                    {r.project_id && <span className="chip">{r.project_id}</span>}
                  </div>
                  <div className="muted" style={{ fontSize: '.74rem', marginTop: '.15rem' }}>{r.current_stage_id || '— completed —'} • {r.session_id.slice(0,8)} • cost ${ (Object.values(r.stage_cost_usd||{}).reduce((a:number,b:any)=>a+Number(b),0)).toFixed(4)}</div>
                </button>
              ))}
              {runs.filter(r=>!selectedProcess || r.process_id===selectedProcess.id).length===0 && <div className="muted" style={{ padding: '.8rem', fontSize: '.85rem' }}>No runs yet. Create one above.</div>}
            </div>
          </div>
          <div className="card-header" style={{ borderTop:'1px solid var(--border)'}}><b style={{fontSize:'.9rem'}}>Projects & personas</b><span className="muted" style={{fontSize:'.72rem'}}>{personas.length} total</span></div>
          <div className="card-body" style={{padding:'.6rem .75rem'}}>
            {projects.length===0 && <div className="muted" style={{fontSize:'.82rem'}}>No projects — create via API: <span className="kbd">POST /api/projects</span></div>}
            {projects.slice(0,6).map(p=>(
              <div key={p.id} style={{padding:'.35rem 0',borderBottom:'1px solid #f3f4f6'}}>
                <div style={{fontWeight:700,fontSize:'.84rem'}}>{p.display_name} <span className="mono muted" style={{fontSize:'.7rem'}}>{p.id}</span></div>
                <div className="muted" style={{fontSize:'.74rem'}}>{p.description||'—'}</div>
              </div>
            ))}
            <details style={{marginTop:'.5rem'}}>
              <summary style={{cursor:'pointer',fontSize:'.82rem'}}>Personas (role × project × character)</summary>
              <div style={{marginTop:'.35rem',display:'flex',flexDirection:'column',gap:'.3rem'}}>
                {personas.slice(0,12).map((inst:any)=>(<div key={inst.id} className="chip" style={{justifyContent:'space-between'}}><span><b>{inst.role}</b>:{inst.project_id}:{inst.character_id} <span className="muted">seniority {inst.seniority}</span></span><span className="mono" style={{fontSize:'.68rem'}}>{inst.persona_version?.slice(0,6)||'—'}</span></div>))}
                {personas.length===0 && <span className="muted" style={{fontSize:'.78rem'}}>No persona instances yet — POST /api/personas</span>}
              </div>
            </details>
          </div>
        </aside>

        {/* Main */}
        <main style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
          {!selectedProcess ? <div className="card"><div className="card-body muted">Select a process on the left.</div></div> : (
            <>
              <ProcessChain
                process={selectedProcess}
                run={selectedRun}
                decisions={runDecisions}
                artefacts={runArtefacts}
                pending={pendingForRun}
                onSelectRun={(rid:string)=>setSelectedRunId(rid)}
                onRefresh={refreshAll}
              />
              <GateInspector process={selectedProcess} run={selectedRun} pending={pendingForRun} decisions={runDecisions} artefacts={runArtefacts} onRefresh={refreshAll} />
              <BudgetView run={selectedRun} />
              <MeetingsView meetings={meetings} onRefresh={refreshAll} />
            </>
          )}
        </main>
      </div>

      <footer className="muted" style={{ textAlign: 'center', padding: '1rem', fontSize: '.78rem' }}>
        Harness-native UI spike — this React console is served from FastAPI <span className="kbd">/ui</span> and is designed to mount as a harness client plugin at <span className="kbd">packages/client/ui-companai</span> (single-panel extension beside Trajectory). DeepSeek harness at <span className="kbd">../deepseek-harness</span> — profile <span className="kbd">companai</span> (web-app + companai bundle) is the target mount.
      </footer>
    </div>
  )
}

function ProcessChain({ process, run, decisions, artefacts, pending, onRefresh }: any) {
  const stages = process.stages || []
  const runState = run?.state
  const runStage = run?.current_stage_id

  const stageStatus = (sid: string, idx: number) => {
    if (!run) return 'pending'
    if (run.completed_stages?.includes(sid)) return 'done'
    if (runStage === sid) {
      if (runState === 'waiting_gate') return 'waiting'
      if (runState === 'failed') return 'failed'
      if (runState === 'blocked_budget') return 'blocked'
      if (runState === 'running') return 'active'
      return runState
    }
    const curIdx = stages.findIndex((s:any)=>s.id===runStage)
    if (curIdx >= 0 && idx < curIdx) return 'done'
    return 'pending'
  }

  const decisionForStage = (sid: string) => decisions.find((d:any)=> (d.payload?.stage_id===sid || d.stage_id===sid) || d.proposal_id && pending.find((p:any)=>p.stage_id===sid && p.id===d.proposal_id)) || decisions.find((d:any)=>d.approved_payload?.stage_id===sid)

  const [actioning, setActioning] = useState<string>('')

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <div style={{ fontWeight: 800, fontSize: '1rem' }}>{process.display_name} <span className="mono muted" style={{ fontWeight: 400 }}> {process.id} v{process.version}</span></div>
          <div className="muted" style={{ fontSize: '.82rem', marginTop: '.15rem' }}>{process.mission}</div>
        </div>
        <div style={{ display: 'flex', gap: '.4rem', flexWrap: 'wrap' }}>
          {process.project_id && <span className="chip">project {process.project_id}</span>}
          {process.git_commit && <span className="chip mono">commit {String(process.git_commit).slice(0,7)}</span>}
          {run && <Badge kind={runBadge(run.state)}>{run.state}</Badge>}
        </div>
      </div>
      <div className="card-body">
        {process.global_context && <div style={{ background: '#f8fafc', border: '1px solid var(--border)', borderRadius: 8, padding: '.6rem .75rem', fontSize: '.86rem', marginBottom: '.75rem' }}><b>Global strategy:</b> {process.global_context}</div>}
        <div className="chain">
          {stages.map((s:any, idx:number) => {
            const st = stageStatus(s.id, idx)
            const dec = decisionForStage(s.id)
            const isPendingGate = pending.some((p:any)=>p.stage_id===s.id)
            return (
              <div key={s.id} className="chain-stage">
                <div className="chain-connector" />
                <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', marginBottom: '.35rem' }}>
                  <div className={`chain-dot ${st}`} title={st} />
                  <span className="mono" style={{ fontSize: '.72rem', color: 'var(--muted)' }}>#{idx+1}</span>
                  {isPendingGate && <Badge kind="waiting">gate pending</Badge>}
                  {dec && <Badge kind={outcomeBadge(dec.outcome||dec.decision||'approved')}>{dec.outcome||'decided'}</Badge>}
                </div>
                <div className="card" style={{ flex: 1, borderColor: (runStage===s.id)?'var(--accent)':'var(--border)', boxShadow: (runStage===s.id)?'0 0 0 2px var(--accent-weak)':'' }}>
                  <div className="card-header" style={{ padding: '.6rem .7rem' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '.88rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.display_name}</div>
                      <div className="mono muted" style={{ fontSize: '.7rem' }}>{s.id} • owner {s.owner} • gate {s.gate?.type}</div>
                    </div>
                    <Badge kind={gateBadge(s.gate?.type)}>{s.gate?.type}</Badge>
                  </div>
                  <div className="card-body" style={{ padding: '.6rem .7rem' }}>
                    <div style={{ fontSize: '.78rem', color: '#334155', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{s.metadata?.description}</div>
                    <div style={{ display: 'flex', gap: '.25rem', flexWrap: 'wrap', marginTop: '.4rem' }}>
                      <span className="chip">reviewers: {(s.gate?.reviewers||[]).join(', ')||'—'}</span>
                      {(s.gate?.jury||[]).length>0 && <span className="chip">jury: {(s.gate.jury||[]).join(', ')}</span>}
                      {(s.gate?.requires||[]).length>0 && <span className="chip">{s.gate.requires.length} requires</span>}
                    </div>
                    <div className="muted" style={{ fontSize: '.72rem', marginTop: '.35rem' }}>{s.metadata?.expected_artefacts?.slice(0,2).join(' • ')}</div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        {run && (
          <div style={{ display: 'flex', gap: '.45rem', flexWrap: 'wrap', marginTop: '.75rem' }}>
            <button className="btn btn-sm" disabled={!!actioning} onClick={async () => { setActioning('steps'); try { await apiPost(`/api/runs/${run.id}/steps/execute`, {}); onRefresh() } catch(e:any){ alert(e.message) } finally{ setActioning('') } }}>{actioning==='steps'?'…':'▶ Execute stage steps'}</button>
            <button className="btn btn-sm" disabled={!!actioning} onClick={async () => { setActioning('propose'); try { await apiPost(`/api/runs/${run.id}/gate/propose`, { confidence: 0.9 }); onRefresh() } catch(e:any){ alert(e.message) } finally{ setActioning('') } }}>{actioning==='propose'?'…':'◇ Propose gate'}</button>
            <button className="btn btn-sm" onClick={async () => { const instr = prompt('Steer instruction:'); if (!instr) return; await apiPost(`/api/runs/${run.id}/steer`, { instruction: instr, actor: 'human' }); onRefresh() }}>⤴ Steer</button>
            <button className="btn btn-sm" onClick={async () => { await apiPost(`/api/runs/${run.id}/interrupt`, { reason: 'human_interrupt' }); onRefresh() }}>⏸ Interrupt</button>
            <button className="btn btn-sm" onClick={async () => { if (run.state!=='interrupted') return alert('Run not interrupted'); await apiPost(`/api/runs/${run.id}/resume`, { actor: 'human' }); onRefresh() }}>▶ Resume</button>
            <a className="btn btn-sm btn-ghost" href={`/api/sessions/${run.session_id}/replay`} target="_blank">Replay transcript</a>
            <a className="btn btn-sm btn-ghost" href={`/api/sessions/${run.session_id}/verify`} target="_blank">Verify chain</a>
          </div>
        )}
      </div>
    </div>
  )
}

function GateInspector({ process, run, pending, decisions, artefacts, onRefresh }: any) {
  const [proposalId, setProposalId] = useState<string>('')
  useEffect(() => { if (pending[0]) setProposalId(pending[0].id); else if (decisions[0]) setProposalId(decisions[0].proposal_id || decisions[0].proposalId || '') }, [pending, decisions])
  const [proposal, setProposal] = useState<any>(null)
  const [decision, setDecision] = useState<any>(null)
  const [askQ, setAskQ] = useState('')
  const [askRole, setAskRole] = useState('scientific')
  const [juryAns, setJuryAns] = useState<any>(null)
  const [reason, setReason] = useState('approve after review')
  const [amend, setAmend] = useState('')

  useEffect(() => {
    if (!proposalId) { setProposal(null); setDecision(null); return }
    apiGet(`/api/approvals/${proposalId}`).then(setProposal).catch(()=>setProposal(null))
    // need to fetch decision by proposal_id
    apiGet(`/api/decisions`).then((all:any[]) => {
      const hit = all.find((d:any)=>d.proposal_id===proposalId)
      setDecision(hit||null)
    }).catch(()=>{})
  }, [proposalId])

  if (!run) return <div className="card"><div className="card-body muted">Create a run to inspect gates.</div></div>
  const hasGate = !!pending.length || !!decisions.length

  return (
    <div className="card">
      <div className="card-header">
        <b>Gate inspector — what led to opening / accept / reject</b>
        <div style={{ display: 'flex', gap: '.4rem' }}>
          <select className="select" style={{ width: 280 }} value={proposalId} onChange={e=>setProposalId(e.target.value)}>
            <option value="">— select gate proposal —</option>
            {[...pending.map((p:any)=>({p, label:`⏳ ${p.stage_id} • ${p.gate_type} • ${p.risk} `})), ...decisions.map((d:any)=>({p: {id:d.proposal_id, stage_id: d.payload?.stage_id||'?', gate_type:'decided'}, label:`✓ ${d.proposal_id?.slice(0,8)} → ${d.outcome}`}))].map(({p,label}:any)=>(
              <option key={p.id} value={p.id}>{label} — {p.id.slice(0,8)}</option>
            ))}
          </select>
          <button className="btn btn-sm" onClick={onRefresh}>Refresh</button>
        </div>
      </div>
      {!hasGate ? <div className="card-body muted" style={{ fontSize: '.88rem' }}>No gate yet. Execute stage steps then <span className="kbd">Propose gate</span> in the chain above. Pending gates appear here; once decided you can inspect why it opened/rejected.</div> : !proposal ? <div className="card-body muted">Select a proposal above.</div> : (
        <div className="card-body" style={{ display: 'grid', gap: '1rem' }}>
          <div className="grid grid-2">
            <div className="card">
              <div className="card-header"><b style={{fontSize:'.88rem'}}>Management card (gate payload)</b><Badge kind={proposal.risk==='critical'?'rejected':proposal.risk==='high'?'waiting':proposal.risk==='medium'?'running':'pending'}>{proposal.risk}</Badge></div>
              <div className="card-body"><Markdown text={proposal.payload?.management_card || proposal.management_card || '—'} /></div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div className="card">
                <div className="card-header"><b style={{fontSize:'.88rem'}}>Gate requirements (blocking vs advisory)</b></div>
                <div className="card-body">
                  {(!proposal.payload?.gate?.requires || proposal.payload.gate.requires.length===0) ? <span className="muted" style={{fontSize:'.84rem'}}>No explicit <span className="kbd">requires</span> — only artefact check. Add <span className="kbd">gate.requires[]</span> in YAML for blocking gates.</span> : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '.4rem' }}>
                      {(proposal.payload.gate.requires||[]).map((r:any)=>(
                        <div key={r.id} style={{ display: 'flex', gap: '.45rem', alignItems: 'center', padding: '.35rem .5rem', border: '1px solid var(--border)', borderRadius: 8, background: r.blocking?'var(--warn-weak)':'#fff' }}>
                          <span className="mono" style={{ fontWeight: 700, fontSize: '.78rem' }}>{r.id}</span>
                          <span className="chip">{r.kind}</span>
                          {r.abort_on_match && <Badge kind="rejected">abort if matched</Badge>}
                          {r.blocking ? <Badge kind="waiting">blocking</Badge> : <Badge kind="pending">advisory</Badge>}
                          <span style={{ fontSize: '.82rem', flex: 1 }}>{r.description}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ marginTop: '.6rem' }}>
                    <button className="btn btn-sm" onClick={async () => {
                      try { const res = await apiGet(`/api/runs/${run.id}/gate/requires`); alert(JSON.stringify(res, null, 2)) } catch(e:any){ alert(e.message) }
                    }}>↻ Evaluate requires now</button>
                  </div>
                </div>
              </div>
              <div className="card">
                <div className="card-header"><b style={{fontSize:'.88rem'}}>Artefact pack (human-readable slices)</b><span className="muted" style={{fontSize:'.75rem'}}>{(proposal.payload?.artefact_ids||[]).length} artefacts • session {String(proposal.session_id).slice(0,8)}</span></div>
                <div className="card-body">
                  {(proposal.payload?.artefact_ids||[]).length===0 ? <span className="muted">No artefacts attached.</span> :
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '.6rem' }}>
                      {artefacts.filter((a:any)=>(proposal.payload?.artefact_ids||[]).includes(a.id)).map((a:any)=>(
                        <div key={a.id} style={{ border:'1px solid var(--border)', borderRadius: 8, overflow:'hidden' }}>
                          <div style={{ display:'flex', justifyContent:'space-between', gap:'.5rem', padding:'.5rem .6rem', background:'#f9fafb', borderBottom:'1px solid var(--border)', fontSize:'.82rem' }}>
                            <span><b>{a.title||a.id}</b> <span className="chip">{a.kind}</span> <span className="mono muted">{a.id}</span></span>
                            <span className="muted">{a.created_by} {a.process_version?`v${a.process_version}`:''} {a.cost_usd!=null?`$${Number(a.cost_usd).toFixed(4)}`:''}</span>
                          </div>
                          <div style={{ padding:'.6rem' }}>
                            {a.kind==='image' && String(a.content).startsWith('data:image') ? <img src={a.content} style={{ maxWidth:'100%', borderRadius: 8, border:'1px solid var(--border)' }} alt={a.title||a.id} /> : <Markdown text={String(a.content).slice(0,4000)} />}
                            {a.participants?.length>0 && <div style={{ marginTop:'.5rem', display:'flex', gap:'.25rem', flexWrap:'wrap' }}>{a.participants.map((p:any)=><span key={p.instance_id} className="chip" title={JSON.stringify(p)}>{p.character_id||p.instance_id} <span className="muted">v{p.persona_version?.slice(0,6)||'—'}</span></span>)}</div>}
                          </div>
                        </div>
                      ))}
                    </div>}
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-2">
            <div className="card">
              <div className="card-header"><b style={{fontSize:'.88rem'}}>Jury — specialist votes + synthesis</b></div>
              <div className="card-body">
                {!proposal.payload?._jury ? (
                  <div>
                    <div className="muted" style={{fontSize:'.84rem',marginBottom:'.5rem'}}>No jury yet. Run jury for this gate (static <span className="kbd">gate.jury</span> defined in YAML; Q7) — then jurors can ask follow-ups in short answers (Q4/Q6).</div>
                    <button className="btn btn-sm btn-primary" onClick={async () => { await apiPost(`/api/approvals/${proposalId}/jury`, {}); onRefresh(); setTimeout(()=>window.location.reload(), 500) }}>Run jury</button>
                  </div>
                ) : (
                  <div style={{ display:'flex', flexDirection:'column', gap:'.6rem' }}>
                    <div style={{ display:'flex', gap:'.35rem', flexWrap:'wrap' }}>
                      {Object.entries(proposal.payload._jury.votes||{}).map(([role,v]:any)=>(
                        <span key={role} className="chip" style={{ borderColor: String(v.vote).includes('approve')?'#abefc6':String(v.vote).includes('reject')?'#fecdca':'#e5e7eb', background: String(v.vote).includes('approve')?'var(--success-weak)':String(v.vote).includes('reject')?'var(--danger-weak)':'#fff' }}>
                          <b>{role}</b> {String(v.vote)} — {String(v.rationale).slice(0,90)}
                        </span>
                      ))}
                    </div>
                    <div style={{ background:'#f8fafc', border:'1px solid var(--border)', borderRadius:8, padding:'.6rem' }}>
                      <div style={{ fontWeight:700, fontSize:'.86rem' }}>Synthesis: {proposal.payload._jury.synthesis?.recommendation} <span className="muted" style={{fontWeight:400}}>{JSON.stringify(proposal.payload._jury.synthesis?.tallies)}</span></div>
                      <div className="muted" style={{fontSize:'.82rem',marginTop:'.2rem'}}>{proposal.payload._jury.synthesis?.rationale}</div>
                    </div>
                    <div className="divider" />
                    <div style={{ display:'flex', gap:'.4rem' }}>
                      <select className="select" style={{ width: 150 }} value={askRole} onChange={e=>setAskRole(e.target.value)}>
                        <option value="scientific">scientific</option><option value="engineering">engineering</option><option value="business">business</option><option value="budget">budget</option><option value="">jury synthesis</option>
                      </select>
                      <input className="input" placeholder="One-point question (short, precise) — e.g. Is threshold falsifiable?" value={askQ} onChange={e=>setAskQ(e.target.value)} />
                      <button className="btn btn-sm" onClick={async () => {
                        const r = await apiPost(`/api/approvals/${proposalId}/jury/ask`, { question: askQ, to_role: askRole || undefined, from_instance_id: 'human', spawn_visual: false })
                        setJuryAns(r); setAskQ('')
                      }}>Ask</button>
                    </div>
                    {juryAns && (
                      <div style={{ background:'var(--accent-weak)', border:'1px solid #c7d7fe', borderRadius:8, padding:'.6rem', fontSize:'.88rem' }}>
                        <b>Answer:</b> {juryAns.answer}
                        {juryAns.visual_artefact_id && <div className="muted" style={{fontSize:'.75rem'}}>visual: {juryAns.visual_artefact_id}</div>}
                      </div>
                    )}
                    <div style={{ display:'flex', gap:'.4rem' }}>
                      <button className="btn btn-sm" onClick={async () => {
                        const q = prompt('Deep-think question:'); if (!q) return;
                        const r = await apiPost(`/api/approvals/${proposalId}/jury/deep-think`, { question: q });
                        setJuryAns(r); onRefresh()
                      }}>Deep-think subagent</button>
                      <button className="btn btn-sm" onClick={async () => {
                        const r = await apiPost(`/api/approvals/${proposalId}/jury/ask`, { question: askQ || 'Visualize key risk', to_role: askRole || undefined, spawn_visual: true })
                        setJuryAns(r); onRefresh()
                      }}>Ask + spawn visual worker</button>
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="card">
              <div className="card-header"><b style={{fontSize:'.88rem'}}>Decision — open / accept / reject (+ delta)</b></div>
              <div className="card-body">
                {!decision ? (
                  <div>
                    <div className="muted" style={{fontSize:'.84rem',marginBottom:'.6rem'}}>No decision yet for this proposal. Management (correct level, not any human — Q4) must give feedback. Human has sudo but gate still records a <span className="kbd">DecisionRecord</span> (D-004).</div>
                    <div style={{ display:'flex', gap:'.4rem', flexWrap:'wrap', marginBottom:'.5rem' }}>
                      <input className="input" style={{flex:1}} placeholder="Reason / feedback" value={reason} onChange={e=>setReason(e.target.value)} />
                    </div>
                    <div style={{ display:'flex', gap:'.4rem' }}>
                      <button className="btn btn-sm btn-primary" onClick={async ()=>{ await apiPost(`/api/approvals/${proposalId}/approve`, { decided_by: 'chairman', reason }); onRefresh() }}>✓ Approve</button>
                      <button className="btn btn-sm" style={{ borderColor:'#fecdca', background:'var(--danger-weak)' }} onClick={async ()=>{ await apiPost(`/api/approvals/${proposalId}/reject`, { decided_by: 'chairman', reason }); onRefresh() }}>✗ Reject</button>
                      <button className="btn btn-sm" onClick={async ()=>{ if (!amend) return alert('Paste amended_payload JSON in field below'); try{ const parsed = JSON.parse(amend); await apiPost(`/api/approvals/${proposalId}/amend`, { decided_by: 'chairman', reason, amended_payload: parsed }); onRefresh()} catch(e:any){ alert(e.message)} }}>✎ Amend</button>
                    </div>
                    <textarea className="textarea" style={{marginTop:'.4rem'}} placeholder='For amend: paste JSON payload e.g. {"management_card": "... edited ..."}' value={amend} onChange={e=>setAmend(e.target.value)} />
                  </div>
                ) : (
                  <div style={{ display:'flex', flexDirection:'column', gap:'.5rem' }}>
                    <div style={{ display:'flex', gap:'.35rem', alignItems:'center' }}><Badge kind={outcomeBadge(decision.outcome)}>{decision.outcome}</Badge><span className="muted" style={{fontSize:'.78rem'}}>by {decision.decided_by} • {new Date(decision.created_at*1000).toLocaleString()}</span></div>
                    <div style={{ fontSize:'.88rem' }}><b>Reason:</b> {decision.reason || '—'}</div>
                    {decision.delta?.length>0 && <div style={{ background:'#fffbeb', border:'1px solid #fedf89', borderRadius:8, padding:'.5rem', fontSize:'.82rem' }}><b>Delta ({decision.delta.length}):</b><pre className="mono" style={{ whiteSpace:'pre-wrap', margin:'.3rem 0 0' }}>{JSON.stringify(decision.delta.slice(0,5), null, 2)}</pre></div>}
                    <div className="muted" style={{fontSize:'.75rem'}}>hash {String(decision.hash).slice(0,16)} • prev {String(decision.prev_hash).slice(0,8)} • Ed25519 chain (OQ-011)</div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header"><b style={{fontSize:'.88rem'}}>Discussion at gate — interventions + jury transcript</b><span className="muted" style={{fontSize:'.75rem'}}>short, one-point answers (Q6); presentation (deck) can be long, debate stays short</span></div>
            <div className="card-body">
              <div style={{ display:'grid', gap:'.5rem' }}>
                <div>
                  <div style={{ fontWeight:700, fontSize:'.84rem', marginBottom:'.25rem' }}>Participant snapshots captured on artefacts (Q2)</div>
                  <div className="muted" style={{ fontSize:'.82rem' }}>{(proposal.payload?.participants||[]).length===0? 'No participant snapshots yet — artefacts will carry role:project:character + persona_version + guideline_hash.' : (proposal.payload.participants||[]).map((p:any)=><span key={p.instance_id} className="chip" style={{marginRight:'.25rem'}}>{p.character_id||p.instance_id} <span className="muted">r:{p.role}</span> v{p.persona_version?.slice(0,6)} g{p.guideline_hash?.slice(0,6)}</span>)}</div>
                </div>
                <div>
                  <div style={{ fontWeight:700, fontSize:'.84rem' }}>Session transcript slice (interventions, steers, budget events)</div>
                  <div style={{ maxHeight: 240, overflow: 'auto', background: '#f8fafc', border: '1px solid var(--border)', borderRadius: 8, padding: '.5rem' }}>
                    <a href={`/api/sessions/${proposal.session_id}/replay`} target="_blank" className="btn btn-sm">Open full replay (reproducibility log)</a>
                    <div className="muted" style={{ fontSize: '.76rem', marginTop: '.35rem' }}>Transcript is hash-chained (`GET /api/sessions/{'{id}'}/verify`). Every gate decision is an audited `DecisionRecord` (D-002→harness `ctx.sessions` seam; our overlay stays hash-chained verifier).</div>
                  </div>
                </div>
                <div>
                  <div style={{ fontWeight:700, fontSize:'.84rem' }}>Process version pinning (Q6)</div>
                  <div style={{ fontSize:'.82rem' }}>Proposal pins <span className="kbd">{proposal.payload?.process_version || '—'}</span> • run <span className="kbd">{run.process_version}</span> • edits produce diff artefact (meta-gate)</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function BudgetView({ run }: any) {
  const [data, setData] = useState<any>(null)
  useEffect(() => { if (!run) return; fetch(`/api/runs/${run.id}/budget`).then(r=>r.json()).then(setData).catch(()=>{}) }, [run?.id])
  if (!run || !data) return null
  const stageEntries = Object.entries(data.stage_cost_usd || {})
  const maxCost = Math.max(1e-6, ...stageEntries.map(([,v]:any)=>Number(v)), data.global_budget?.spent_usd||0)
  return (
    <div className="card">
      <div className="card-header"><b>Budget — per-stage & per-artefact</b><span className="muted" style={{fontSize:'.75rem'}}>linked to process (Q7); block don’t cheapen jury — go to meeting or abort, resumable on refill</span></div>
      <div className="card-body">
        <div style={{ display:'flex', gap:'.6rem', flexWrap:'wrap', fontSize:'.84rem' }}>
          <span><b>Cap</b> ${data.global_budget?.budget_usd?.toFixed(2)} • <b>spent</b> ${data.global_budget?.spent_usd?.toFixed(4)} → <b>remaining</b> ${data.global_budget?.remaining_usd?.toFixed(4)}</span>
          <span className="muted">total stage-cost ${Number(data.total_stage_cost_usd||0).toFixed(4)}</span>
          <a href="/api/budget/report" target="_blank" className="btn btn-sm btn-ghost">Report</a>
        </div>
        <div style={{ display:'grid', gridTemplateColumns:`repeat(${Math.max(1, stageEntries.length)}, 1fr)`, gap:'.5rem', marginTop:'.6rem' }}>
          {stageEntries.map(([sid, cost]:any)=>(
            <div key={sid} style={{ background:'#fff', border:'1px solid var(--border)', borderRadius:8, padding:'.5rem' }}>
              <div style={{ fontWeight:700, fontSize:'.8rem' }}>{sid}</div>
              <div style={{ height: 8, background:'#f3f4f6', borderRadius:999, overflow:'hidden', margin:'.35rem 0' }}>
                <div style={{ width:`${Math.round(Number(cost)/maxCost*100)}%`, height:'100%', background: Number(cost)>maxCost*0.6?'var(--warn)':'var(--accent)' }} />
              </div>
              <div className="mono" style={{ fontSize:'.76rem' }}>${Number(cost).toFixed(4)}</div>
            </div>
          ))}
          {stageEntries.length===0 && <span className="muted" style={{fontSize:'.84rem'}}>No per-stage cost yet — stub artefacts cost $0.0001 each. Real LLM calls bill via <span className="kbd">BudgetGovernor.reserve/reconcile</span> (harness <span className="kbd">ctx.llm</span> seam via <span className="kbd">llm-pi-ai</span>).</span>}
        </div>
      </div>
    </div>
  )
}

function MeetingsView({ meetings, onRefresh }: any) {
  const [agenda, setAgenda] = useState('')
  const [parts, setParts] = useState('scientific:qwen-eval:dr-aris-2, business')
  return (
    <div className="card">
      <div className="card-header"><b>Meetings — agenda → deck → fast WS debate (Q9)</b></div>
      <div className="card-body">
        <div style={{ display:'flex', gap:'.4rem', marginBottom:'.6rem' }}>
          <input className="input" placeholder="Agenda markdown — e.g. 'Validation review: does evidence spec hold?'" value={agenda} onChange={e=>setAgenda(e.target.value)} />
          <input className="input" style={{ width: 360 }} placeholder="participants: role:project:character, ..." value={parts} onChange={e=>setParts(e.target.value)} />
          <button className="btn btn-sm btn-primary" onClick={async ()=>{
            await apiPost('/api/meetings', { agenda_md: agenda || 'Quick sync', participants: parts.split(',').map(s=>s.trim()).filter(Boolean) }); setAgenda(''); onRefresh()
          }}>Schedule</button>
        </div>
        {meetings.length===0 ? <span className="muted" style={{fontSize:'.84rem'}}>No meetings yet. Participants are now persona instance ids (e.g. <span className="kbd">scientific:qwen-eval:dr-aris-2</span>) — multiple scientists per project (Q1). Deck = long artefact, debate = short one-point answers.</span> : (
          <div style={{ display:'grid', gap:'.5rem' }}>
            {meetings.slice(0,6).map((m:any)=>(
              <div key={m.id} style={{ border:'1px solid var(--border)', borderRadius:8, padding:'.6rem' }}>
                <div style={{ display:'flex', justifyContent:'space-between', gap:'.5rem' }}>
                  <b style={{fontSize:'.88rem'}}>{m.id} — {m.agenda_md.slice(0,90)}</b>
                  <Badge kind={m.status==='done'?'completed':m.status==='live'?'waiting':m.status==='ready'?'approved':'pending'}>{m.status}</Badge>
                </div>
                <div className="muted" style={{ fontSize:'.76rem' }}>{(m.participants||[]).join(', ')} • deck {m.deck_markdown? `${Math.round(m.deck_markdown.length/100)/10}k chars`: '—'}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
