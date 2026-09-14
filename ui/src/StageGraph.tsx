/** Stage-gate process graph: stages as boxes, gates as diamonds, edges carry the outcome. Click selects. */
type Any = Record<string, any>

export type Selection = { kind: 'stage'; id: string } | { kind: 'gate'; id: string }

export function StageGraph({ process, run, proposals = [], selected, onSelect }: { process: Any; run?: Any; proposals?: Any[]; selected: Selection; onSelect: (s: Selection) => void }) {
  const stages: Any[] = process.stages
  const W = 176, H = 58, G = 28, GAP = 70, X0 = 12, Y = 22
  const width = X0 * 2 + stages.length * W + (stages.length - 1) * GAP + 110 // room for the last gate diamond and its label
  const stageState = (s: Any) => !run ? '' : run.completed_stages.includes(s.id) ? 'done' : s.id === run.current_stage_id ? (['failed', 'aborted'].includes(run.state) ? 'failed' : ['blocked_budget', 'blocked_usage', 'interrupted'].includes(run.state) ? 'blocked' : 'current') : ''
  const latestProposal = (stageId: string) => [...proposals].reverse().find(p => p.stage_id === stageId)
  const gateState = (s: Any) => { if (!run) return ''; const p = latestProposal(s.id); if (run.completed_stages.includes(s.id)) return 'approved'; if (!p) return ''; return p.status === 'pending' ? 'pending' : ['rejected', 'auto_rejected'].includes(p.status) ? 'rejected' : p.status === 'blocked' ? 'blocked' : p.status === 'withdrawn' ? '' : 'approved' }
  return (
    <div className="graph" role="group" aria-label="Process stages and gates">
      <svg width={width} height={H + Y + 42} viewBox={`0 0 ${width} ${H + Y + 42}`}>
        {stages.map((s, i) => {
          const x = X0 + i * (W + GAP)
          const cy = Y + H / 2
          const gx = x + W + GAP / 2
          const isLast = i === stages.length - 1
          const st = stageState(s)
          const gs = gateState(s)
          const sel = selected.kind === 'stage' && selected.id === s.id
          const gsel = selected.kind === 'gate' && selected.id === s.id
          const p = latestProposal(s.id)
          return (
            <g key={s.id}>
              <g className={`node ${st} ${sel ? 'selected' : ''}`} onClick={() => onSelect({ kind: 'stage', id: s.id })} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') onSelect({ kind: 'stage', id: s.id }) }}>
                <rect x={x} y={Y} width={W} height={H} rx={3} />
                <text x={x + 12} y={Y + 24} fontWeight={600}>{trunc(s.display_name, 24)}</text>
                <text className="sub" x={x + 12} y={Y + 42}>{s.owner}{!run ? ` · ${s.steps.length} step${s.steps.length === 1 ? '' : 's'}` : st === 'done' ? ' · done' : st === 'current' ? (run.state === 'waiting_gate' ? ' · at gate' : run.state === 'executing' ? ' · agents working' : ' · current') : st === 'failed' ? ` · ${run.state}` : st === 'blocked' ? ` · ${run.state.replace('_', ' ')}` : ''}</text>
              </g>
              <text className="lane" x={x} y={Y - 8}>{i + 1}</text>
              {s.gate.type !== 'none' ? (
                <g className={`gate ${gs} ${gsel ? 'selected' : ''}`} onClick={() => onSelect({ kind: 'gate', id: s.id })} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') onSelect({ kind: 'gate', id: s.id }) }}>
                  <line className={`edge ${st === 'done' ? 'done' : ''}`} x1={x + W} y1={cy} x2={gx - G / 2} y2={cy} />
                  <path d={`M ${gx} ${cy - G / 2} L ${gx + G / 2} ${cy} L ${gx} ${cy + G / 2} L ${gx - G / 2} ${cy} Z`} />
                  <text x={gx} y={cy + G / 2 + 14} textAnchor="middle">{s.gate.type.replace('_', ' ')}{p && p.status === 'pending' ? ' · waiting' : gs === 'approved' && p ? ' · approved' : gs === 'rejected' ? ' · rejected' : gs === 'blocked' ? ` · blocked, rework ${proposals.filter(x => x.stage_id === s.id && x.status === 'blocked').length}` : ''}</text>
                  {s.gate.requires.length ? <text x={gx} y={cy + G / 2 + 27} textAnchor="middle" style={{ fontSize: 10 }}>{s.gate.requires.filter((r: Any) => r.blocking).length} required{s.gate.requires.some((r: Any) => r.human_supplied) ? ' · one from you' : ''}</text> : null}
                  {!isLast ? <line className={`edge ${gs === 'approved' ? 'done' : ''}`} x1={gx + G / 2} y1={cy} x2={x + W + GAP} y2={cy} /> : <line className={`edge ${gs === 'approved' ? 'done' : ''}`} x1={gx + G / 2} y1={cy} x2={gx + G / 2 + 12} y2={cy} />}
                </g>
              ) : (!isLast ? <line className={`edge ${st === 'done' ? 'done' : ''}`} x1={x + W} y1={cy} x2={x + W + GAP} y2={cy} /> : null)}
            </g>
          )
        })}
        {run?.state === 'completed' ? <text className="lane" x={width - X0} y={Y + H / 2 + 4} textAnchor="end">completed</text> : null}
      </svg>
    </div>
  )
}

function trunc(s: string, n: number): string { return s.length > n ? s.slice(0, n - 1) + '…' : s }
