import { useCallback, useEffect, useRef, useState } from 'react'
import { useLayout } from './layout.ts'
import { call, subscribe, type CompanaiEvent } from './api.ts'
import { Inbox } from './Inbox.tsx'
import { Calendar } from './Calendar.tsx'
import { Ops } from './Ops.tsx'

export type Route = { path: string[]; query: Record<string, string> }
export type EventSink = (handler: (e: CompanaiEvent) => void) => () => void

function parseHash(): Route {
  const raw = location.hash.replace(/^#\/?/, '')
  const [p, q] = raw.split('?')
  // Decode the segments: a project named "Drone Detection" reaches the hash as `Drone%20Detection`, and an id read
  // straight out of the URL made the server mint a second project under the encoded name.
  const seg = (x: string) => { try { return decodeURIComponent(x) } catch { return x } }
  return { path: (p ?? '').split('/').filter(Boolean).map(seg), query: Object.fromEntries(new URLSearchParams(q ?? '').entries()) }
}
/** Where Back leads when the tab has no history: the list the page belongs to. */
function parentRoute(r: Route): string {
  const [top, id] = r.path
  switch (top) {
    case 'run': case 'proposal': case 'artefact': return ''
    case 'project': return 'projects'
    case 'meeting': return 'meetings'
    case 'persona': case 'role': return 'people'
    case 'process': return 'processes'
    case 'guideline': return 'guidelines'
    case 'template': return 'templates'
    default: return id ? top ?? '' : ''
  }
}
export function go(path: string, query: Record<string, string | undefined> = {}): void {
  const qs = Object.entries(query).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&')
  // Segments are encoded on the way in and decoded on the way out, so an id with a space survives the round trip.
  location.hash = `#/${path.split('/').map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`
}

const TABS = [
  { id: 'home', label: 'Home' }, { id: 'projects', label: 'Projects' }, { id: 'processes', label: 'Processes' }, { id: 'people', label: 'People' },
  { id: 'meetings', label: 'Meetings' }, { id: 'communication', label: 'Communication' }, { id: 'library', label: 'Library' }, { id: 'guidelines', label: 'Guidelines' }, { id: 'templates', label: 'Templates' }, { id: 'usage', label: 'Usage' }, { id: 'scheduling', label: 'Scheduling' }, { id: 'audit', label: 'Audit' }, { id: 'settings', label: 'Settings' },
]
/** Routes that open the full-window view (tab roots and the pages that belong to exactly one tab). */
const TAB_OF: Record<string, string> = {
  projects: 'projects', processes: 'processes', process: 'processes', people: 'people', persona: 'people', role: 'people',
  meetings: 'meetings', meeting: 'meetings', communication: 'communication', guidelines: 'guidelines', guideline: 'guidelines',
  templates: 'templates', template: 'templates', usage: 'usage', scheduling: 'scheduling', audit: 'audit', library: 'library', settings: 'settings',
}
const FULL_ROOTS = new Set(Object.keys(TAB_OF))

export function App() {
  const [route, setRoute] = useState(parseHash())
  const [connected, setConnected] = useState(false)
  const [state, setState] = useState<Record<string, unknown> | null>(null)
  const [tick, setTick] = useState(0)
  const handlers = useRef(new Set<(e: CompanaiEvent) => void>())
  // Back: the browser history when this tab has one, else the parent view of the current page (a page opened in a new tab or
  // reached by reload has no in-app history; history.back() would then do nothing or leave the console).
  const depth = useRef(0)
  useEffect(() => { const f = () => { depth.current++; setRoute(parseHash()) }; window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f) }, [])
  const back = () => { if (depth.current > 0) { depth.current = Math.max(0, depth.current - 2); history.back() } else go(parentRoute(route)) }
  // Durable events coalesce into one refetch per 400 ms window: a burst of agent messages must not become a burst of
  // requests from every mounted view. Reconnecting also refetches once, since the replay may have carried changes.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const bump = () => { if (!timer) timer = setTimeout(() => { timer = undefined; setTick(t => t + 1) }, 400) }
    let was = false
    const off = subscribe(e => { for (const h of handlers.current) h(e); if (!e.ephemeral) bump() }, v => { setConnected(v); if (v && !was) bump(); was = v })
    return () => { off(); if (timer) clearTimeout(timer) }
  }, [])
  useEffect(() => { call<Record<string, unknown>>('state').then(setState).catch(() => setState(null)) }, [tick])
  const onEvent: EventSink = useCallback(h => { handlers.current.add(h); return () => { handlers.current.delete(h) } }, [])
  const layout = useLayout()
  const top = route.path[0] ?? ''
  // Home is the two-pane console (inbox, work, calendar). A tab opens its area in the full window; a detail page
  // (project, run, proposal, artefact) keeps the mode it was opened from, so the inbox drill-down stays at home and a
  // project opened from the Projects tab stays full-window.
  const full = useRef(false)
  if (top === '') full.current = false
  else if (FULL_ROOTS.has(top)) full.current = true
  const tab = TAB_OF[top] ?? (full.current ? 'projects' : 'home')
  const models = state?.models as { primary: { provider: string; model: string } } | undefined
  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">CompanAI</span>
        {TABS.map(t => <a key={t.id} href={`#/${t.id === 'home' ? '' : t.id}`} className={tab === t.id ? 'active' : ''}>{t.label}</a>)}
        <div className="right">
          <span><span className={`dot ${connected ? 'on' : ''}`} />{connected ? 'live' : 'reconnecting'}</span>
          {state ? <span>spent ${Number(state.spent_usd ?? 0).toFixed(2)}</span> : null}
          {models ? <span title="Default route; personas run on their own tier">{(state?.models as { tiers?: { name: string }[] })?.tiers?.map(t => t.name).join(' · ') ?? `${models.primary.provider}/${models.primary.model}`}</span> : null}
          <a href="/">Harness chat</a>
        </div>
      </header>
      {full.current ? <div className="focus"><div className="ops focusops">
        <div className="row between" style={{ marginBottom: 6 }}><button className="backbtn" onClick={back} title="Back">‹ Back</button>{top === 'meeting' ? <a className="small muted" href="#/meetings">Leave the meeting view</a> : <a className="small muted" href="#/">Home</a>}</div>
        <Ops route={route} tick={tick} onEvent={onEvent} />
      </div></div> : <div className="halves" ref={layout.rootRef} style={{ gridTemplateColumns: layout.leftCollapsed ? `34px 1fr` : layout.calCollapsed ? `1fr 34px` : `${layout.leftPx}px 6px 1fr` }}>
        {layout.leftCollapsed ? <div className="strip leftside" onClick={layout.expandLeft} title="Show inbox and projects"><span>Inbox · Projects</span></div>
          : <section className="left" ref={layout.leftRef} style={{ gridTemplateRows: layout.inboxCollapsed ? '30px 1fr' : layout.opsCollapsed ? '1fr 30px' : `${layout.inboxPx}px 6px 1fr` }}>
            {layout.inboxCollapsed ? <div className="hstrip" onClick={layout.expandInbox}>Inbox</div> : <Inbox tick={tick} full={layout.opsCollapsed} />}
            {!layout.inboxCollapsed && !layout.opsCollapsed ? <div className="hsplit" onMouseDown={layout.startInboxDrag} role="separator" aria-orientation="horizontal" aria-label="Resize inbox" /> : null}
            {layout.opsCollapsed ? <div className="hstrip" onClick={layout.expandOps}>Projects and work</div> : <div className="ops">
              <button className="backbtn" onClick={back} title="Back" style={{ marginBottom: 6 }}>‹ Back</button>
              <Ops route={route} tick={tick} onEvent={onEvent} />
            </div>}
          </section>}
        {!layout.leftCollapsed && !layout.calCollapsed ? <div className="vsplit" onMouseDown={layout.startLeftDrag} role="separator" aria-orientation="vertical" aria-label="Resize panes" /> : null}
        {layout.calCollapsed ? <div className="strip" onClick={layout.expandCal} title="Show the calendar"><span>Calendar</span></div> : <section className="right"><Calendar tick={tick} route={route} /></section>}
      </div>}
    </div>
  )
}

/** A toggle that survives a reload, per browser (never read back by the server). */
export function usePersisted<T>(key: string, initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try { const raw = localStorage.getItem(key); return raw === null ? initial : JSON.parse(raw) as T } catch { return initial }
  })
  return [value, (next: T) => { setValue(next); try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* private window */ } }]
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
