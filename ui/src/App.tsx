import { useCallback, useEffect, useRef, useState } from 'react'
import { call, subscribe, type CompanaiEvent } from './api.ts'
import { Inbox } from './Inbox.tsx'
import { Calendar } from './Calendar.tsx'
import { Ops } from './Ops.tsx'

export type Route = { path: string[]; query: Record<string, string> }
export type EventSink = (handler: (e: CompanaiEvent) => void) => () => void

function parseHash(): Route {
  const raw = location.hash.replace(/^#\/?/, '')
  const [p, q] = raw.split('?')
  return { path: (p ?? '').split('/').filter(Boolean), query: Object.fromEntries(new URLSearchParams(q ?? '').entries()) }
}
export function go(path: string, query: Record<string, string | undefined> = {}): void {
  const qs = Object.entries(query).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&')
  location.hash = `#/${path}${qs ? `?${qs}` : ''}`
}

export function App() {
  const [route, setRoute] = useState(parseHash())
  const [connected, setConnected] = useState(false)
  const [state, setState] = useState<Record<string, unknown> | null>(null)
  const [tick, setTick] = useState(0)
  const handlers = useRef(new Set<(e: CompanaiEvent) => void>())
  useEffect(() => { const f = () => setRoute(parseHash()); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f) }, [])
  useEffect(() => subscribe(e => { for (const h of handlers.current) h(e); if (!e.ephemeral && !e.replay) setTick(t => t + 1) }, setConnected), [])
  useEffect(() => { call<Record<string, unknown>>('state').then(setState).catch(() => setState(null)) }, [tick])
  const onEvent: EventSink = useCallback(h => { handlers.current.add(h); return () => { handlers.current.delete(h) } }, [])
  type Left = 'both' | 'inbox' | 'ops'
  const [layout, setLayout] = useState<{ left: Left; ops: boolean; cal: boolean }>(() => { try { return { left: 'both', ops: true, cal: true, ...JSON.parse(localStorage.getItem('companai.layout') ?? '{}') } } catch { return { left: 'both', ops: true, cal: true } } })
  const update = (patch: Partial<{ left: Left; ops: boolean; cal: boolean }>) => setLayout(l => { const n = { ...l, ...patch }; if (!n.ops && !n.cal) n.cal = true; try { localStorage.setItem('companai.layout', JSON.stringify(n)) } catch { /* ignore */ } return n })
  const top = route.path[0] ?? ''
  const models = state?.models as { primary: { provider: string; model: string } } | undefined
  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">CompanAI</span>
        <a href="#/" className={top === '' || top === 'projects' || top === 'project' || top === 'run' || top === 'proposal' ? 'active' : ''}>Projects</a>
        <a href="#/processes" className={top === 'processes' || top === 'process' ? 'active' : ''}>Processes</a>
        <a href="#/people" className={top === 'people' || top === 'persona' ? 'active' : ''}>People</a>
        <a href="#/meetings" className={top === 'meetings' || top === 'meeting' ? 'active' : ''}>Meetings</a>
        <a href="#/audit" className={top === 'audit' ? 'active' : ''}>Audit</a>
        <div className="right">
          <span><span className={`dot ${connected ? 'on' : ''}`} />{connected ? 'live' : 'reconnecting'}</span>
          {state ? <span>spent ${Number(state.spent_usd ?? 0).toFixed(2)}</span> : null}
          {models ? <span title="Default route; personas run on their own tier">{(state?.models as { tiers?: { name: string }[] })?.tiers?.map(t => t.name).join(' · ') ?? `${models.primary.provider}/${models.primary.model}`}</span> : null}
          <a href="/">Harness chat</a>
        </div>
      </header>
      <div className={`halves ${!layout.cal ? 'cal-collapsed' : ''} ${!layout.ops ? 'ops-collapsed' : ''}`}>
        {layout.ops ? <section className={`left ${layout.left}`}>
          {layout.left === 'ops' ? <div className="hstrip" onClick={() => update({ left: 'both' })}>Inbox</div> : <Inbox tick={tick} full={layout.left === 'inbox'} onFull={() => update({ left: layout.left === 'inbox' ? 'both' : 'inbox' })} />}
          {layout.left === 'inbox' ? <div className="hstrip" onClick={() => update({ left: 'both' })}>Projects and work</div> : <div className="ops">
            <div className="pane-head" style={{ marginBottom: 6 }}><button className="backbtn" onClick={() => history.back()} title="Back">‹ Back</button><span className="pane-ctl"><button className="link" onClick={() => update({ left: layout.left === 'ops' ? 'both' : 'ops' })}>{layout.left === 'ops' ? 'Show inbox' : 'Full height'}</button>{layout.cal ? <button className="link" onClick={() => update({ cal: false })}>Hide calendar</button> : <button className="link" onClick={() => update({ cal: true })}>Show calendar</button>}{layout.cal ? <button className="link" onClick={() => update({ ops: false })}>Hide this pane</button> : null}</span></div>
            <Ops route={route} tick={tick} onEvent={onEvent} />
          </div>}
        </section> : <div className="strip leftside" onClick={() => update({ ops: true })} title="Show inbox and projects"><span>Inbox · Projects</span></div>}
        {layout.cal ? <section className="right"><Calendar tick={tick} route={route} onCollapse={() => update({ cal: false })} onFull={layout.ops ? () => update({ ops: false }) : undefined} /></section> : <div className="strip" onClick={() => update({ cal: true })} title="Show the calendar"><span>Calendar</span></div>}
      </div>
    </div>
  )
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string; reload: () => void; loading: boolean } {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [n, setN] = useState(0)
  useEffect(() => {
    let alive = true
    setLoading(true)
    fn().then(d => { if (alive) { setData(d); setError('') } }).catch(e => { if (alive) setError(e instanceof Error ? e.message : String(e)) }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n])
  return { data, error, reload: () => setN(x => x + 1), loading }
}

export function State({ v }: { v: string }) { return <span className={`state ${v}`}>{v.replace(/_/g, ' ')}</span> }

export function useAction(): { run: (fn: () => Promise<unknown>, after?: () => void) => Promise<void>; busy: boolean; error: string; clear: () => void } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return { busy, error, clear: () => setError(''), run: async (fn, after) => { setBusy(true); setError(''); try { await fn(); after?.() } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) } } }
}

/** Stable colour per project id. */
export function projectColor(id: string | null | undefined): string {
  if (!id) return '#8a919c'
  const palette = ['#2c5282', '#2f7d4f', '#8a4fbf', '#b7791f', '#c2410c', '#0e7490', '#9d174d', '#4d7c0f']
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return palette[h % palette.length]!
}
