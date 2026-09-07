import { useState } from 'react'
import { call, fmtDate, fmtTime, fmtUsd } from './api.ts'
import { State, useAsync } from './App.tsx'

type Any = Record<string, any>

/**
 * "What was done": one line with a dot per event (attempts, steps, gate proposals, verdicts, restarts, jury retries), dated,
 * with a short title. Click a dot: the outcome of that step (summary, artefacts, tools called). One more click: the actual
 * turn (prompt, reasoning, tool calls and results, answer) from the harness session log.
 */
export function StageTimeline({ runId, stageId }: { runId: string; stageId: string }) {
  const q = useAsync(() => call<Any>('runs.stage_timeline', { run_id: runId, stage_id: stageId }), [runId, stageId])
  const [sel, setSel] = useState<number | null>(null)
  const d = q.data
  const selected = (events: Any[]) => sel === null ? events.length - 1 : sel
  if (q.error) return <div className="error">{q.error}</div>
  if (!d) return <div className="muted small">Loading…</div>
  const raw: Any[] = d.events
  if (!raw.length) return <div className="muted small">Nothing has happened in this stage yet.</div>
  // Major events get a dot and a label; runs of minor events (continuations, progress, jury retries) fold into one dot.
  const MAJOR = new Set(['stage', 'step', 'proposal', 'decision', 'restart', 'jury-crash'])
  const events: Any[] = []
  for (const e of raw) {
    const last = events[events.length - 1]
    if (!MAJOR.has(e.kind) && last && !MAJOR.has(last.kind) && last.kind === e.kind) { last.group = [...(last.group ?? [last.first ?? last]), e]; last.title = `${last.group.length} × ${e.kind === 'continuation' ? 'continuation' : e.kind === 'progress' ? 'progress kept' : 'jury retry'}`; last.end = e.at; continue }
    events.push({ ...e, first: e })
  }
  // Sequence spacing: a fixed slot per event (the strip scrolls sideways when long) so clusters stay readable; labels on four
  // rows (near/far, above/below) so neighbours never collide; day markers where the date changes.
  const SLOT = 96, L = 52, R = 52, Y = 64
  const n = events.length
  const W = Math.max(852, L + R + (n - 1) * SLOT)
  const x = (i: number) => L + i * SLOT
  const rowY = (i: number) => [Y + 24, Y - 40][i % 2]!
  const color = (e: Any) => e.kind === 'decision' ? (e.state === 'approved' || e.state === 'auto_approved' || e.state === 'amended' ? 'var(--ok)' : e.state === 'blocked' ? 'var(--warn)' : 'var(--bad)') : e.kind === 'proposal' ? 'var(--warn)' : e.kind === 'jury-crash' || e.state === 'failed' ? 'var(--bad)' : e.kind === 'restart' || e.kind === 'jury-retry' ? 'var(--ink-3)' : e.kind === 'stage' ? 'var(--ink-2)' : e.kind === 'step' ? 'var(--accent)' : 'var(--ink-3)'
  const day = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  const hhmm = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const cur = events[selected(events)] ?? null
  const lines2 = (t: string): string[] => { if (t.length <= 20) return [t]; const cut = t.lastIndexOf(' ', 20); return cut > 6 ? [t.slice(0, cut), t.slice(cut + 1)] : [t.slice(0, 20), t.slice(20)] }
  return <div className="tl">
    <div className="tl-scroll"><svg width={W} height={Y + 62} viewBox={`0 0 ${W} ${Y + 62}`} role="img" aria-label="What happened in this stage">
      <line x1={L} y1={Y} x2={W - R} y2={Y} stroke="var(--rule)" strokeWidth={2} />
      {events.map((e, i) => { const cx = x(i); const active = selected(events) === i; const major = MAJOR.has(e.kind); const ly = rowY(i); const below = ly > Y; return <g key={i} className="tl-ev" onClick={() => setSel(i)} style={{ cursor: 'pointer' }}>
        <line x1={cx} y1={Y} x2={cx} y2={below ? ly - 12 : ly + 4} stroke="var(--rule)" />
        <circle cx={cx} cy={Y} r={active ? 7 : major ? 5 : 3.5} fill={color(e)} stroke={active ? 'var(--ink)' : 'var(--paper)'} strokeWidth={active ? 2 : 1.5} />
        {lines2(e.title).map((ln, k) => <text key={k} x={cx} y={ly + k * 11} textAnchor="middle" className={`tl-label ${major ? '' : 'minor'}`} style={{ fontWeight: active ? 600 : 400 }}>{ln}</text>)}
        <text x={cx} y={ly + lines2(e.title).length * 11} textAnchor="middle" className="tl-day">{i === 0 || day(e.at) !== day(events[i - 1]!.at) ? `${day(e.at)} ${hhmm(e.at)}` : hhmm(e.at)}</text>
        <title>{fmtTime(e.at)} · {e.title}{e.detail ? ` — ${String(e.detail).slice(0, 200)}` : ''}</title>
      </g> })}
    </svg></div>
    {cur ? <EventCard e={cur} /> : <div className="faint small">Click a dot to see what happened there.</div>}
  </div>
}

function EventCard({ e }: { e: Any }) {
  const [turn, setTurn] = useState(false)
  return <div className="tl-card">
    <div className="row between"><div><b>{e.title}</b> <span className="faint">{fmtDate(e.at)}{e.end ? ` → ${fmtTime(e.end)}` : ''}</span></div>{e.state ? <State v={e.state} /> : null}</div>
    {e.kind === 'step' ? <>
      {e.detail ? <p style={{ margin: '6px 0' }}>{e.detail}</p> : null}
      {e.artefact_ids?.length ? <div className="small">Artefacts: {e.artefact_ids.map((id: string, i: number) => <span key={id}>{i ? ', ' : ''}<a href={`#/artefact/${id}`} target="_blank" rel="noreferrer">{id}</a></span>)}</div> : null}
      {e.tools_used && Object.keys(e.tools_used).length ? <div className="small muted">Tools called: {Object.entries(e.tools_used as Record<string, number>).map(([k, n]) => `${k.replace(/^companai_/, '')}×${n}`).join(', ')}</div> : <div className="small muted">No tool calls recorded.</div>}
      {e.session_id ? <div className="row" style={{ marginTop: 6 }}><button className="quiet" onClick={() => setTurn(t => !t)}>{turn ? 'Hide the actual turn' : 'Show the actual turn (prompt, tool calls, answer)'}</button><a className="small" href={`/?session=${e.session_id}`} target="_blank" rel="noreferrer">open in the harness</a></div> : <div className="faint small">No session (the step did not start an agent).</div>}
      {turn && e.session_id ? <Transcript sessionId={e.session_id} /> : null}
    </> : null}
    {e.kind === 'proposal' || e.kind === 'decision' ? <div className="small" style={{ marginTop: 6 }}>{e.kind === 'proposal' ? e.detail : null}{e.votes?.length ? <ul className="brief-list votes">{e.votes.map((v: Any, i: number) => <li key={i}><State v={v.crashed ? 'failed' : v.vote} /> <b>{v.role}</b>: {v.finding}{v.fix ? <div className="muted">Fix: {v.fix}</div> : null}</li>)}</ul> : null}{e.kind === 'decision' && e.detail ? <p style={{ margin: '6px 0' }}>{e.detail}</p> : null}</div> : null}
    {e.group ? <ul className="brief-list small">{e.group.map((g: Any, i: number) => <li key={i}><span className="faint">{fmtTime(g.at)}</span> {g.title}{g.detail ? <span className="muted"> — {String(g.detail).slice(0, 160)}</span> : null}</li>)}</ul> : ['decision', 'continuation', 'progress', 'restart', 'jury-crash', 'jury-retry', 'stage'].includes(e.kind) && e.detail ? <p className="small" style={{ margin: '6px 0' }}>{e.detail}</p> : null}
  </div>
}

/** The agent's turn as it happened: task, reasoning (folded), tool calls with arguments and results, the answer. */
export function Transcript({ sessionId }: { sessionId: string }) {
  const q = useAsync(() => call<Any>('sessions.transcript', { session_id: sessionId, max_chars: 3000 }), [sessionId])
  const [showSystem, setShowSystem] = useState(false)
  const [showReasoning, setShowReasoning] = useState(false)
  if (q.error) return <div className="error small">{q.error}</div>
  if (!q.data) return <div className="muted small">Loading the session…</div>
  const t = q.data
  const turns: Any[] = t.turns.filter((x: Any) => showReasoning || x.role !== 'reasoning')
  return <div className="transcript">
    <div className="row small muted" style={{ gap: 12 }}><span>{t.model}</span><span>{t.tool_calls} tool calls</span><a onClick={() => setShowSystem(s => !s)}>{showSystem ? 'hide' : 'show'} system prompt</a><a onClick={() => setShowReasoning(s => !s)}>{showReasoning ? 'hide' : 'show'} reasoning</a></div>
    {showSystem ? <pre className="turn-system">{t.system}</pre> : null}
    {turns.map((x: Any, i: number) => <div key={i} className={`turn-line ${x.role}${x.is_error ? ' err' : ''}`}>
      <span className="turn-role">{x.role === 'tool-call' ? `→ ${x.name}` : x.role === 'tool-result' ? '← result' : x.role === 'approval' ? `approval asked (${x.name})` : x.role}</span>
      <pre>{x.text}</pre>
    </div>)}
  </div>
}

/** Latest artefact per title with "changed since last attempt"; click to see the line diff against the previous version. */
export function ArtefactVersions({ runId, stageId }: { runId: string; stageId: string }) {
  const q = useAsync(() => call<Any>('runs.stage_timeline', { run_id: runId, stage_id: stageId }), [runId, stageId])
  const [diff, setDiff] = useState<{ a: string; b: string } | null>(null)
  if (!q.data) return <div className="muted small">Loading…</div>
  const list: Any[] = q.data.artefact_versions
  if (!list.length) return <div className="muted small">No artefacts in this stage.</div>
  return <div>
    {list.map(v => { const cur = v.versions[v.versions.length - 1]; const prev = v.versions.length > 1 ? v.versions[v.versions.length - 2] : null; return <div key={v.key} className="rowitem" style={{ cursor: 'default' }}>
      <div><div className="t"><a href={`#/artefact/${cur.id}`} target="_blank" rel="noreferrer">{v.title}</a> <span className="faint">{cur.kind} · {cur.created_by.split(':')[0]} · {fmtTime(cur.created_at)}</span></div>
        <div className="d">{v.versions.length === 1 ? 'first version' : v.changed ? <>changed since the previous attempt · <a onClick={() => setDiff(diff?.b === cur.id ? null : { a: prev.id, b: cur.id })}>{diff?.b === cur.id ? 'hide diff' : 'show what changed'}</a></> : 'unchanged since the previous attempt'} · {v.versions.length} version{v.versions.length === 1 ? '' : 's'}</div>
        {diff && diff.b === cur.id ? <Diff a={diff.a} b={diff.b} /> : null}
      </div>
    </div> })}
  </div>
}

export function Diff({ a, b }: { a: string; b: string }) {
  const q = useAsync(() => call<Any>('artefacts.diff', { a, b }), [a, b])
  if (!q.data) return <div className="muted small">Loading diff…</div>
  const lines: [string, string][] = q.data.lines
  const changed = lines.filter(l => l[0] !== ' ').length
  return <pre className="diff">{changed === 0 ? 'No textual change.' : lines.filter((l, i) => l[0] !== ' ' || lines.slice(Math.max(0, i - 2), i + 3).some(x => x[0] !== ' ')).map((l, i) => <span key={i} className={l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}>{l[0]} {l[1]}{'\n'}</span>)}</pre>
}

/** Attempt by attempt: what the jury said each time. Shows whether feedback lands or the stage loops. */
export function ReworkHistory({ runId, stageId }: { runId: string; stageId: string }) {
  const q = useAsync(() => call<Any>('runs.stage_timeline', { run_id: runId, stage_id: stageId }), [runId, stageId])
  if (!q.data) return <div className="muted small">Loading…</div>
  const events: Any[] = q.data.events
  const proposals = events.filter(e => e.kind === 'proposal')
  if (!proposals.length) return <div className="muted small">No gate proposed yet in this stage.</div>
  return <table className="rework"><tbody>{proposals.map((p, i) => { const dec = events.find(e => e.kind === 'decision' && e.proposal_id === p.proposal_id); return <tr key={p.proposal_id}>
    <td className="muted" style={{ width: 120 }}>Proposal {i + 1}<br /><span className="faint">{fmtTime(p.at)}</span></td>
    <td style={{ width: 130 }}>{dec ? <State v={dec.state} /> : <State v={p.state} />}</td>
    <td className="wrap">{p.votes?.length ? p.votes.map((v: Any, k: number) => <div key={k}><b>{v.role}</b> {v.vote.replace('_', ' ')}: {v.finding}</div>) : <span className="muted">jury did not vote</span>}{dec?.detail && !p.votes?.length ? <div>{dec.detail}</div> : null}</td>
  </tr> })}</tbody></table>
}

/** Why a juror crashed: the audit trail of the proposal (jury started, votes, crashes, retries) and the session if one exists. */
export function CrashLog({ proposalId, sessionId }: { proposalId: string; sessionId?: string }) {
  const q = useAsync(() => call<Any[]>('audit.list', { ref_id: proposalId, limit: 200 }), [proposalId])
  const [turn, setTurn] = useState(false)
  if (!q.data) return <div className="muted small">Loading…</div>
  const rows = q.data.filter(e => /^(jury|decision)\//.test(e.type))
  return <div className="crashlog small">
    {rows.map(e => <div key={e.seq} className="row" style={{ gap: 10, alignItems: 'baseline' }}><span className="faint" style={{ width: 70 }}>{fmtTime(e.ts)}</span><span className="mono" style={{ width: 190 }}>{e.type}</span><span className="wrap">{e.type === 'jury/vote' ? `${e.payload.vote}: ${String(e.payload.rationale).slice(0, 240)}${e.payload.ms ? ` (${Math.round(e.payload.ms / 1000)} s, ${fmtUsd(e.payload.cost_usd)})` : ''}` : e.type === 'decision/jury-failed' ? `retry scheduled for ${fmtTime(e.payload.retry_at)}: ${(e.payload.votes as string[] | undefined)?.join('; ') ?? ''}` : JSON.stringify(e.payload).slice(0, 240)}</span></div>)}
    {sessionId ? <div style={{ marginTop: 6 }}><a onClick={() => setTurn(t => !t)}>{turn ? 'hide' : 'show'} the juror's session</a>{turn ? <Transcript sessionId={sessionId} /> : null}</div> : <div className="faint">No session was started (the provider failed before the first token).</div>}
  </div>
}

/** Split a juror's `fix` into steps: numbered items, or sentences. */
export function fixSteps(fix: string): string[] {
  const t = fix.replace(/\s+/g, ' ').trim()
  const numbered = t.split(/\s*(?:^|\s)\(?\d{1,2}[.)]\s+/).map(x => x.trim()).filter(Boolean)
  if (numbered.length > 1) return numbered
  const sentences = t.split(/(?<=[.;])\s+(?=[A-Z"`(])/).map(x => x.trim()).filter(Boolean)
  return sentences.length > 1 ? sentences : [t]
}
/** Artefact ids and hashes in a sentence become links to the artefact (id) or stay as short code (hash). */
export function withRefs(text: string) {
  const parts = text.split(/(art_[0-9a-f]{6,}|\b[0-9a-f]{16}\b)/g)
  return parts.map((x, i) => /^art_[0-9a-f]{6,}$/.test(x) ? <a key={i} href={`#/artefact/${x}`} target="_blank" rel="noreferrer">{x}</a> : /^[0-9a-f]{16}$/.test(x) ? <code key={i}>{x.slice(0, 8)}</code> : x)
}

/**
 * A juror's verdict, readable: what would flip the vote as numbered steps, the evidence one fact per line, what is missing,
 * and the prose rationale behind a toggle. Nothing is joined into a paragraph.
 */
export function VoteDetail({ v }: { v: Any }) {
  const [prose, setProse] = useState(false)
  const evidence: string[] = v.evidence ?? []
  const missing: string[] = v.missing ?? []
  return <div className="vote-structured">
    {v.fix ? <div className="vd-block"><div className="vd-head">What would flip the vote</div><ol>{fixSteps(v.fix).map((st, i) => <li key={i}>{withRefs(st)}</li>)}</ol></div> : null}
    {evidence.length ? <div className="vd-block"><div className="vd-head">Evidence</div><ul>{evidence.map((e, i) => <li key={i}>{withRefs(e)}</li>)}</ul></div> : null}
    {missing.length ? <div className="vd-block"><div className="vd-head">Missing</div><ul>{missing.map((m, i) => <li key={i}>{withRefs(m)}</li>)}</ul></div> : null}
    <div className="faint" style={{ marginTop: 4 }}>
      {v.confidence !== undefined ? `confidence ${v.confidence} · ` : ''}{fmtUsd(v.cost_usd)}{v.agent_session_id ? <> · <a href={`/?session=${v.agent_session_id}`} target="_blank" rel="noreferrer">session</a></> : null} · <a onClick={() => setProse(x => !x)}>{prose ? 'hide' : 'read'} the full rationale</a>
    </div>
    {prose ? <p className="vd-prose">{withRefs(v.rationale)}</p> : null}
  </div>
}

/** Versions of a deliverable share a title (modulo "(rework 3)" or "— updated" suffixes). */
export function titleKey(title: string): string { return title.trim().toLowerCase().replace(/\s*[(\[][^)\]]*[)\]]\s*$/, '').replace(/\s*[—–-]\s*(updated|revised|final|v\d+|rework\s*\d*)\s*$/i, '').replace(/\s+/g, ' ').trim() }
