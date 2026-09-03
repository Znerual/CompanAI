import { useEffect, useState } from 'react'
import { call, fmtTime, fmtUsd, short, type CompanaiEvent } from './api.ts'
import { useAction, useAsync, type EventSink } from './App.tsx'

type Any = Record<string, any>

export function AuditView({ tick, onEvent }: { tick: number; onEvent: EventSink }) {
  const audit = useAsync(() => call<Any[]>('audit.list', { limit: 300 }), [tick])
  const budget = useAsync(() => call<Any>('budget.summary'), [tick])
  const metrics = useAsync(() => call<Any>('decisions.metrics'), [tick])
  const [verify, setVerify] = useState<{ audit?: Any; decisions?: Any }>({})
  const [liveEvents, setLiveEvents] = useState<CompanaiEvent[]>([])
  const [filter, setFilter] = useState('')
  const act = useAction()
  useEffect(() => onEvent(e => { if (e.ephemeral) setLiveEvents(l => [...l.slice(-199), e]) }), [onEvent])
  const rows = (audit.data ?? []).filter(e => !filter || e.type.includes(filter) || String(e.ref_id ?? '').includes(filter) || e.actor.includes(filter))
  return <div className="detail" style={{ marginTop: 0 }}>
    <div>
      <div className="section">
        <div className="row" style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>Audit chain</h2><div className="row"><button onClick={() => act.run(async () => setVerify({ audit: await call('audit.verify'), decisions: await call('decisions.verify') }))}>Verify chains</button></div></div>
        {verify.audit ? <div className={`small ${verify.audit.ok ? '' : 'error'}`} style={{ marginTop: 6 }}>audit: {verify.audit.ok ? `${verify.audit.count} events intact` : `${verify.audit.error}`} · head {short(verify.audit.head, 16)}<br />decisions: {verify.decisions?.ok ? `${verify.decisions.count} records intact` : `${verify.decisions?.error}`}</div> : null}
        <input style={{ marginTop: 8 }} placeholder="filter by type / ref / actor" value={filter} onChange={e => setFilter(e.target.value)} />
        <div className="log" style={{ marginTop: 8 }}>{rows.slice().reverse().map(e => <div key={e.seq}><span className="muted">#{e.seq} {fmtTime(e.ts)}</span> <b>{e.type}</b> <span className="muted">{e.actor}</span> {e.ref_id ? <a href={e.ref_kind === 'run' ? `#/runs/${e.ref_id}` : e.ref_kind === 'proposal' ? `#/gates/${e.ref_id}` : e.ref_kind === 'meeting' ? `#/meetings/${e.ref_id}` : undefined}>{e.ref_id}</a> : null}<div className="muted" style={{ paddingLeft: 12 }}>{summarize(e.payload)}</div></div>)}</div>
      </div>
    </div>
    <div>
      <div className="section"><h2>Budget</h2>{budget.data ? <div className="kv"><span>Total spent</span><b>{fmtUsd(budget.data.total_usd)}</b><span>Default run cap</span><span>{fmtUsd(budget.data.default_run_cap_usd)}</span><span>Global cap</span><span>{budget.data.global_cap_usd ? fmtUsd(budget.data.global_cap_usd) : 'none'}</span><span>Primary</span><span>{budget.data.models.primary.provider}/{budget.data.models.primary.model}</span><span>Fallback</span><span>{budget.data.models.fallback ? `${budget.data.models.fallback.provider}/${budget.data.models.fallback.model}` : '—'}</span><span>Utility</span><span>{budget.data.models.utility ? `${budget.data.models.utility.provider}/${budget.data.models.utility.model}` : '—'}</span><span>Providers</span><span>{Object.entries(budget.data.providers as Record<string, Any>).map(([k, v]) => `${k}: ${v.healthy ? 'healthy' : 'unhealthy'}`).join(', ')}</span></div> : null}</div>
      <div className="section"><h2>Decision metrics</h2>{metrics.data ? <div className="kv">{Object.entries(metrics.data).map(([k, v]) => <><span key={k + 'k'}>{k}</span><b key={k + 'v'}>{String(v)}</b></>)}</div> : null}</div>
      <div className="section"><h2>Live (ephemeral) events</h2><div className="log">{liveEvents.slice().reverse().slice(0, 60).map((e, i) => <div key={i}><span className="muted">{fmtTime(e.ts)}</span> <b>{e.type}</b> <span className="muted">{e.actor}</span> {e.type === 'budget/usage' ? `${e.payload.provider}/${e.payload.model} ${e.payload.input_tokens}/${e.payload.output_tokens} tok ${fmtUsd(e.payload.cost_usd as number)}` : summarize(e.payload).slice(0, 160)}</div>)}</div></div>
    </div>
  </div>
}

function summarize(p: Any): string {
  return Object.entries(p).filter(([k]) => !['management_card', 'artefact_pack', 'abstract', 'text', 'process_overview'].includes(k)).map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 80) : JSON.stringify(v)?.slice(0, 80)}`).join('  ')
}
