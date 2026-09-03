import { useCallback, useEffect, useRef, useState } from 'react'
import { call, subscribe, type CompanaiEvent } from './api.ts'
import { RunsView } from './RunsView.tsx'
import { GatesView } from './GatesView.tsx'
import { MeetingsView } from './MeetingsView.tsx'
import { PersonasView } from './PersonasView.tsx'
import { AuditView } from './AuditView.tsx'

export type Tab = 'runs' | 'gates' | 'meetings' | 'personas' | 'audit'
const TABS: { id: Tab; label: string }[] = [{ id: 'runs', label: 'Processes & runs' }, { id: 'gates', label: 'Gates' }, { id: 'meetings', label: 'Meetings' }, { id: 'personas', label: 'Personas & memory' }, { id: 'audit', label: 'Audit & budget' }]

function parseHash(): { tab: Tab; id?: string } {
  const [tab, id] = location.hash.replace(/^#\/?/, '').split('/')
  return { tab: (TABS.some(t => t.id === tab) ? tab : 'runs') as Tab, ...(id ? { id } : {}) }
}

export type EventSink = (handler: (e: CompanaiEvent) => void) => () => void

export function App() {
  const [route, setRoute] = useState(parseHash())
  const [connected, setConnected] = useState(false)
  const [state, setState] = useState<Record<string, unknown> | null>(null)
  const [tick, setTick] = useState(0)
  const handlers = useRef(new Set<(e: CompanaiEvent) => void>())

  useEffect(() => {
    const onHash = () => setRoute(parseHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => subscribe(e => {
    for (const h of handlers.current) h(e)
    if (!e.ephemeral && !e.replay) setTick(t => t + 1)
  }, setConnected), [])

  useEffect(() => { call<Record<string, unknown>>('state').then(setState).catch(() => setState(null)) }, [tick])

  const onEvent: EventSink = useCallback(handler => { handlers.current.add(handler); return () => { handlers.current.delete(handler) } }, [])
  const navigate = useCallback((tab: Tab, id?: string) => { location.hash = `#/${tab}${id ? `/${id}` : ''}` }, [])

  const view = route.tab === 'runs' ? <RunsView selectedId={route.id} navigate={navigate} tick={tick} onEvent={onEvent} />
    : route.tab === 'gates' ? <GatesView selectedId={route.id} navigate={navigate} tick={tick} onEvent={onEvent} />
    : route.tab === 'meetings' ? <MeetingsView selectedId={route.id} navigate={navigate} tick={tick} onEvent={onEvent} />
    : route.tab === 'personas' ? <PersonasView tick={tick} />
    : <AuditView tick={tick} onEvent={onEvent} />

  return (
    <div className="app">
      <nav className="nav">
        <h1>CompanAI<small>process-native company OS</small></h1>
        {TABS.map(t => <a key={t.id} href={`#/${t.id}`} className={route.tab === t.id ? 'active' : ''}>{t.label}{t.id === 'gates' && state ? <span className="badge pending">{String(state.pending_proposals ?? 0)}</span> : null}</a>)}
        <div className="status">
          <div><span className={`dot ${connected ? 'on' : ''}`} />{connected ? 'live' : 'reconnecting…'}</div>
          {state ? <div style={{ marginTop: 6 }}>spent ${Number(state.spent_usd ?? 0).toFixed(3)} · {String(state.audit_events)} audit events · {String(state.live_agents)} live agents</div> : null}
          {state ? <div className="small" style={{ marginTop: 6 }}>primary {(state.models as { primary: { provider: string; model: string } }).primary.provider}/{(state.models as { primary: { model: string } }).primary.model}</div> : null}
          <div style={{ marginTop: 8 }}><a href="/" style={{ padding: 0 }}>← harness chat</a></div>
        </div>
      </nav>
      <main className="main">{view}</main>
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

export function Badge({ v }: { v: string }) { return <span className={`badge ${v}`}>{v.replace(/_/g, ' ')}</span> }

export function useAction(): { run: (fn: () => Promise<unknown>, after?: () => void) => Promise<void>; busy: boolean; error: string; clear: () => void } {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return {
    busy, error, clear: () => setError(''),
    run: async (fn, after) => { setBusy(true); setError(''); try { await fn(); after?.() } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) } },
  }
}
