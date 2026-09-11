/** Usage: the tokens a provider reported, over time, by project, Endpoint or model — and the spend derived from them. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { call, fmtDate, fmtUsd, short } from './api.ts'
import { projectColor, useAsync } from './App.tsx'

type Totals = { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number; entries: number }
interface Series { key: string | null; label: string; removed: boolean; free: boolean; totals: Totals; points: Totals[] }
interface SeriesView {
  bucket: 'hour' | 'day' | 'week'
  bucket_ms: number
  from: number
  to: number
  group_by: Grouping
  buckets: number[]
  series: Series[]
  total: Totals
}
type Grouping = 'project' | 'endpoint' | 'model'

const DAY = 86_400_000
const RANGES = [
  { id: '24h', label: 'Last 24 hours', span: DAY },
  { id: '7d', label: 'Last 7 days', span: 7 * DAY },
  { id: '30d', label: 'Last 30 days', span: 30 * DAY },
  { id: 'all', label: 'All', span: 0 },
] as const
const GROUPINGS: { id: Grouping; label: string }[] = [{ id: 'project', label: 'Project' }, { id: 'endpoint', label: 'Endpoint' }, { id: 'model', label: 'Model' }]
const MEASURES = [
  { id: 'tokens', label: 'Tokens', of: (t: Totals) => t.input_tokens + t.output_tokens + t.cache_read_tokens + t.cache_write_tokens },
  { id: 'input', label: 'Input', of: (t: Totals) => t.input_tokens },
  { id: 'output', label: 'Output', of: (t: Totals) => t.output_tokens },
  { id: 'cache_read', label: 'Cache read', of: (t: Totals) => t.cache_read_tokens },
  { id: 'cache_write', label: 'Cache write', of: (t: Totals) => t.cache_write_tokens },
  { id: 'cost', label: 'Spend', of: (t: Totals) => t.cost_usd },
] as const
type MeasureId = typeof MEASURES[number]['id']
/** Series drawn as their own band; everything below that rank is summed into one `Other` band. */
const TOP_N = 8
const PALETTE = ['#2c5282', '#2f7d4f', '#8a4fbf', '#b7791f', '#c2410c', '#0e7490', '#9d174d', '#4d7c0f']

const fmtTokens = (v: number) => v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 1_000 ? `${(v / 1_000).toFixed(1)}k` : String(Math.round(v))
const fmtMeasure = (id: MeasureId, v: number) => id === 'cost' ? fmtUsd(v) : fmtTokens(v)
const bucketLabel = (ts: number, bucket: SeriesView['bucket']) => bucket === 'hour'
  ? new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  : new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

/** Every filter is one pinned key; the crumb line shows them and takes them off again. */
interface Filters { project_id?: string | null; provider?: string; model?: string }
const FILTER_OF: Record<Grouping, keyof Filters> = { project: 'project_id', endpoint: 'provider', model: 'model' }

export function Usage({ tick }: { tick: number }) {
  const [range, setRange] = useState<typeof RANGES[number]['id']>('7d')
  const [group, setGroup] = useState<Grouping>('project')
  const [measure, setMeasure] = useState<MeasureId>('tokens')
  const [filters, setFilters] = useState<Filters>({})
  const [expanded, setExpanded] = useState<string | null>(null)
  const [hover, setHover] = useState<{ x: number; y: number; text: string } | null>(null)

  const span = RANGES.find(r => r.id === range)!.span
  const offset = -new Date().getTimezoneOffset()
  const q = useAsync(() => call<SeriesView>('usage.series', {
    group_by: group, offset_minutes: offset, ...(span ? { since: Date.now() - span } : {}),
    ...(filters.project_id !== undefined ? { project_id: filters.project_id } : {}),
    ...(filters.provider !== undefined ? { provider: filters.provider } : {}),
    ...(filters.model !== undefined ? { model: filters.model } : {}),
  }), [group, range, filters.project_id, filters.provider, filters.model, tick])

  const m = MEASURES.find(x => x.id === measure)!
  const view = q.data
  const ranked = useMemo(() => (view?.series ?? []).map(s => ({ ...s, value: m.of(s.totals) })).sort((a, b) => b.value - a.value), [view, measure])
  const drawn = ranked.slice(0, TOP_N)
  const rest = ranked.slice(TOP_N)
  const colourOf = (s: { key: string | null }, i: number) => group === 'project' ? projectColor(s.key) : PALETTE[i % PALETTE.length]!

  const pin = (key: string | null) => setFilters({ ...filters, [FILTER_OF[group]]: key })
  const unpin = (field: keyof Filters) => { const next = { ...filters }; delete next[field]; setFilters(next) }
  const grandTotal = view ? m.of(view.total) : 0
  const bottomedOut = filters.project_id !== undefined && filters.provider !== undefined && filters.model !== undefined

  return <div>
    <div className="header"><div><div className="title">Usage</div><div className="meta">
      The tokens each model response reported, booked to the project that asked for it, the Endpoint that served it and the model that answered.
      Spend is the list price of those tokens; a Free Endpoint spends nothing and still shows its tokens here.
    </div></div></div>

    <div className="toolbar">
      <div className="chips">{RANGES.map(r => <button key={r.id} className={range === r.id ? 'on' : ''} onClick={() => setRange(r.id)}>{r.label}</button>)}</div>
      <span className="sep" />
      <div className="chips">{GROUPINGS.map(g => <button key={g.id} className={group === g.id ? 'on' : ''} onClick={() => { setGroup(g.id); setExpanded(null) }}>{g.label}</button>)}</div>
      <span className="sep" />
      <div className="chips">{MEASURES.map(x => <button key={x.id} className={measure === x.id ? 'on' : ''} onClick={() => setMeasure(x.id)}>{x.label}</button>)}</div>
    </div>

    {filters.project_id !== undefined || filters.provider !== undefined || filters.model !== undefined
      ? <div className="crumbs" style={{ marginTop: 10 }}>
        {filters.project_id !== undefined ? <span>project {filters.project_id ?? 'unattributed'} <button className="disclose" onClick={() => unpin('project_id')}>×</button></span> : null}
        {filters.provider !== undefined ? <span>endpoint {filters.provider} <button className="disclose" onClick={() => unpin('provider')}>×</button></span> : null}
        {filters.model !== undefined ? <span>model {filters.model} <button className="disclose" onClick={() => unpin('model')}>×</button></span> : null}
      </div>
      : null}

    {q.error ? <div className="error">{q.error}</div> : null}
    {!view ? <div className="muted">Loading…</div> : view.total.entries === 0 ? <div className="empty">No metered calls in this range.</div> : <>
      <p className="small muted">
        {fmtMeasure(measure, grandTotal)} over {view.buckets.length} {view.bucket} bucket{view.buckets.length === 1 ? '' : 's'} · {view.total.entries} model response{view.total.entries === 1 ? '' : 's'} · {fmtUsd(view.total.cost_usd)} spent
      </p>
      <Chart view={view} drawn={drawn} rest={rest} measure={measure} colourOf={colourOf} onHover={setHover} />
      {hover ? <div className="tip" style={{ left: hover.x, top: hover.y }}>{hover.text}</div> : null}
      <table className="ranking">
        <thead><tr><th>{GROUPINGS.find(g => g.id === group)!.label}</th><th className="num">{m.label}</th><th className="num">Share</th><th className="num">Responses</th>{measure === 'cost' ? null : <th className="num">Spend</th>}</tr></thead>
        <tbody>
          {ranked.map((s, i) => <RankRow key={s.key ?? '∅'} s={s} colour={i < TOP_N ? colourOf(s, i) : '#8a919c'} measure={measure} share={grandTotal ? s.value / grandTotal : 0}
            group={group} filters={filters} expanded={expanded} setExpanded={setExpanded} onPin={() => pin(s.key)} tick={tick} range={range} />)}
        </tbody>
      </table>
      {bottomedOut ? <Sessions filters={filters} tick={tick} /> : <p className="small faint">Click a row to narrow the graph to it.</p>}
    </>}
  </div>
}

/** Stacked bars: one column per bucket, one band per series, `Other` last. */
function Chart({ view, drawn, rest, measure, colourOf, onHover }: {
  view: SeriesView; drawn: (Series & { value: number })[]; rest: (Series & { value: number })[]
  measure: MeasureId; colourOf: (s: { key: string | null }, i: number) => string
  onHover: (h: { x: number; y: number; text: string } | null) => void
}) {
  const m = MEASURES.find(x => x.id === measure)!
  // The chart is drawn at the pane's real pixel width, so the bars fill it and the labels keep their size — a
  // stretched viewBox would fill the width too, and distort every glyph doing it.
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(900)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.max(320, el.clientWidth)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const H = 240
  const pad = { l: 56, r: 8, t: 10, b: 26 }
  const plotW = W - pad.l - pad.r
  const plotH = H - pad.t - pad.b
  const bands = [
    ...drawn.map((s, i) => ({ key: s.key, label: s.label, colour: colourOf(s, i), points: s.points.map(m.of) })),
    ...(rest.length ? [{ key: '∑other', label: `Other (${rest.length})`, colour: '#8a919c', points: view.buckets.map((_, i) => rest.reduce((a, s) => a + m.of(s.points[i]!), 0)) }] : []),
  ]
  const columnTotals = view.buckets.map((_, i) => bands.reduce((a, b) => a + b.points[i]!, 0))
  const peak = Math.max(...columnTotals, 1)
  // A slot per bucket, a bar centred in it: capped, so eight buckets are eight bars and not eight slabs.
  const slot = plotW / view.buckets.length
  const barW = Math.min(56, Math.max(2, slot - Math.min(10, slot * 0.3)))
  const centre = (i: number) => pad.l + (i + 0.5) * slot
  const x = (i: number) => centre(i) - barW / 2
  const ticks = [0, 0.5, 1].map(f => f * peak)

  return <div className="graph usage" ref={box}>
    <svg width={W} height={H} onMouseLeave={() => onHover(null)}>
      {ticks.map(t => { const y = pad.t + plotH - (t / peak) * plotH
        return <g key={t}><line className="edge" x1={pad.l} x2={W - pad.r} y1={y} y2={y} /><text className="lane" x={0} y={y + 4}>{fmtMeasure(measure, t)}</text></g> })}
      {view.buckets.map((b, i) => {
        let y = pad.t + plotH
        return <g key={b}>{bands.map(band => {
          const v = band.points[i]!
          if (v <= 0) return null
          const h = (v / peak) * plotH
          y -= h
          return <rect key={band.key ?? '∅'} x={x(i)} y={y} width={barW} height={Math.max(0.5, h)} fill={band.colour}
            onMouseMove={e => onHover({ x: e.clientX + 12, y: e.clientY + 12, text: `${bucketLabel(b, view.bucket)} · ${band.label} · ${fmtMeasure(measure, v)}` })} />
        })}</g>
      })}
      {view.buckets.map((b, i) => i % Math.ceil(view.buckets.length / 10) === 0
        ? <text key={b} className="lane" textAnchor="middle" x={centre(i)} y={H - 8}>{view.bucket === 'hour' ? new Date(b).toLocaleTimeString(undefined, { hour: '2-digit' }) : new Date(b).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text>
        : null)}
    </svg>
  </div>
}

function RankRow({ s, colour, measure, share, group, filters, expanded, setExpanded, onPin, tick, range }: {
  s: Series & { value: number }; colour: string; measure: MeasureId; share: number; group: Grouping
  filters: Filters; expanded: string | null; setExpanded: (v: string | null) => void; onPin: () => void; tick: number; range: string
}) {
  const id = s.key ?? '∅'
  const open = expanded === id
  return <>
    <tr onClick={onPin} title="Narrow the graph to this row">
      <td><span className="swatch" style={{ background: colour }} />{s.label}
        {s.free ? <span className="state" style={{ marginLeft: 6 }}>free</span> : null}
        {s.removed ? <span className="state" style={{ marginLeft: 6 }}>removed</span> : null}
        {group === 'model' ? <button className="disclose" style={{ marginLeft: 8 }} onClick={e => { e.stopPropagation(); setExpanded(open ? null : id) }}>{open ? '▾ endpoints' : '▸ endpoints'}</button> : null}
      </td>
      <td className="num">{fmtMeasure(measure, s.value)}</td>
      <td className="num">{(share * 100).toFixed(1)}%</td>
      <td className="num">{s.totals.entries}</td>
      {measure === 'cost' ? null : <td className="num">{fmtUsd(s.totals.cost_usd)}</td>}
    </tr>
    {open && s.key ? <ByEndpoint model={s.key} filters={filters} measure={measure} tick={tick} range={range} /> : null}
  </>
}

/** The same model is served by several Endpoints; the split is the drill-down, not a grouping of its own. */
function ByEndpoint({ model, filters, measure, tick, range }: { model: string; filters: Filters; measure: MeasureId; tick: number; range: string }) {
  const span = RANGES.find(r => r.id === range)!.span
  const q = useAsync(() => call<SeriesView>('usage.series', {
    group_by: 'endpoint', model, offset_minutes: -new Date().getTimezoneOffset(), ...(span ? { since: Date.now() - span } : {}),
    ...(filters.project_id !== undefined ? { project_id: filters.project_id } : {}),
  }), [model, range, filters.project_id, tick])
  const m = MEASURES.find(x => x.id === measure)!
  if (q.error) return <tr><td colSpan={5} className="error">{q.error}</td></tr>
  if (!q.data) return <tr><td colSpan={5} className="muted small">Loading…</td></tr>
  // The Spend column is dropped when Spend is already the measure: the same number twice reads as two numbers.
  return <>{q.data.series.map(s => <tr key={s.key ?? '∅'} className="sub">
    <td style={{ paddingLeft: 26 }} className="muted">{s.label}{s.free ? <span className="state" style={{ marginLeft: 6 }}>free</span> : null}</td>
    <td className="num">{fmtMeasure(measure, m.of(s.totals))}</td><td className="num" /><td className="num">{s.totals.entries}</td>{measure === 'cost' ? null : <td className="num">{fmtUsd(s.totals.cost_usd)}</td>}
  </tr>)}</>
}

/** The last step of the drill-down: the model sessions behind the filtered slice. */
function Sessions({ filters, tick }: { filters: Filters; tick: number }) {
  const q = useAsync(() => call<Record<string, any>[]>('llm.sessions', { limit: 200, ...(filters.project_id ? { project_id: filters.project_id } : {}) }), [filters.project_id, tick])
  // `llm.sessions` filters by project, run, meeting and actor; the Endpoint and the model are matched here, on the page.
  const rows = (q.data ?? []).filter(r => r.provider === filters.provider && r.model === filters.model)
  if (q.error) return <p className="small error">Sessions unavailable: {q.error}</p>
  return <div className="section">
    <div className="row between"><b>Model calls</b><span className="small muted">{rows.length} of the last 200 sessions</span></div>
    <div className="rows">{rows.map(r => <div key={r.session_id} className="rowitem" onClick={() => { if (r.run_id) location.hash = `#/run/${r.run_id}` }}>
      <div><div className="t">{r.label}</div><div className="d">{r.actor ?? ''} · {r.input_tokens} in / {r.output_tokens} out · session {short(r.session_id, 8)}</div></div>
      <div className="small muted">{fmtDate(r.last_at)} · {fmtUsd(r.cost_usd)}</div>
    </div>)}</div>
    {rows.length === 0 ? <div className="empty">No session in the last 200 matches this Endpoint and model.</div> : null}
  </div>
}
