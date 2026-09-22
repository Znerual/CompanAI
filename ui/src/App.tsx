import { useCallback, useEffect, useRef, useState } from 'react'
import { useLayout } from './layout.ts'
import { subscribe, type CompanaiEvent } from './api.ts'
import { Inbox } from './Inbox.tsx'
import { OperatorMenu } from './Operator.tsx'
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
/** Where Back leads: one level up the route, and the inbox for the pages the inbox opens. */
function parentRoute(r: Route): string {
  const [top, id, sub] = r.path
  // A gate belongs to its run: Back from `run/<id>/gate/<stage>` is the run, not the inbox two levels up.
  if (top === 'run' && id && sub) return `run/${id}`
  // The chat about a held write belongs to that write, not to the inbox the write came from.
  if (top === 'write' && id && sub) return `write/${id}`
  switch (top) {
    // A message belongs to its project, and the link that opened it says which one; without that, the inbox it came from.
    case 'message': return r.query.project ? `project/${r.query.project}` : ''
    case 'run': case 'proposal': case 'artefact': case 'write': return ''
    // A claim chat belongs to the claim's run, which is the page that shows what the jury saw.
    case 'claim': return id ? `run/${id}` : ''
    case 'project': return 'projects'
    case 'meeting': return 'meetings'
    case 'persona': case 'role': return 'people'
    // A definition belongs to the Library page that lists it, so Back lands with the right page selected.
    case 'process': return 'library/processes'
    case 'guideline': return 'library/guidelines'
    case 'template': return 'library/templates'
    default: return id ? top ?? '' : ''
  }
}
export function go(path: string, query: Record<string, string | undefined> = {}): void {
  const qs = Object.entries(query).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&')
  // Segments are encoded on the way in and decoded on the way out, so an id with a space survives the round trip.
  location.hash = `#/${path.split('/').map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`
}

/**
 * Five doors, not ten. Each tab is a group of pages; the pages of the open group are listed under the top bar
 * (`GroupNav`), so nothing that used to be a tab is more than one click further away.
 */
const TABS: { id: string; label: string; pages: { id: string; label: string }[] }[] = [
  { id: 'home', label: 'Home', pages: [] },
  { id: 'work', label: 'Work', pages: [{ id: 'projects', label: 'Projects' }, { id: 'meetings', label: 'Meetings' }] },
  { id: 'company', label: 'Company', pages: [{ id: 'people', label: 'People' }, { id: 'communication', label: 'Communication' }, { id: 'library', label: 'Library' }, { id: 'index', label: 'Index' }] },
  { id: 'records', label: 'Records', pages: [{ id: 'audit', label: 'Audit' }, { id: 'audit/scheduling', label: 'Scheduling' }, { id: 'usage', label: 'Usage' }] },
  { id: 'settings', label: 'Settings', pages: [] },
]
/** Which tab a page belongs under, for the highlight in the top bar. Every page renders in the full window. */
const TAB_OF: Record<string, string> = {
  projects: 'work', project: 'work', run: 'work', proposal: 'work', artefact: 'work', write: 'work', claim: 'work', message: 'work', meetings: 'work', meeting: 'work',
  people: 'company', persona: 'company', role: 'company', communication: 'company',
  // Processes, guidelines and templates are pages of the Library; the things they hold belong to it too.
  library: 'company', process: 'company', guideline: 'company', template: 'company', index: 'company',
  usage: 'records', audit: 'records', settings: 'settings',
}
/** The page of the group that is open: the route's first segment, or `audit/scheduling` for that page of Audit. */
function pageOf(route: Route): string {
  const [top, id] = route.path
  if (top === 'audit' && id === 'scheduling') return 'audit/scheduling'
  const tab = TAB_OF[top ?? ''] ?? ''
  const group = TABS.find(t => t.id === tab)
  if (!group) return ''
  const direct = group.pages.find(p => p.id === top)
  if (direct) return direct.id
  // A detail page belongs to the list it came from.
  switch (top) { case 'meeting': return 'meetings'; case 'persona': case 'role': return 'people'; case 'process': case 'guideline': case 'template': return 'library'; default: return group.pages[0]?.id ?? '' }
}
function GroupNav({ route }: { route: Route }) {
  const top = route.path[0] ?? ''
  const group = TABS.find(t => t.id === (TAB_OF[top] ?? ''))
  if (!group || group.pages.length < 2) return <span />
  const page = pageOf(route)
  return <nav className="groupnav">{group.pages.map(p => <a key={p.id} href={`#/${p.id}`} className={p.id === page ? 'active' : ''}>{p.label}</a>)}</nav>
}

export function App() {
  const [route, setRoute] = useState(parseHash())
  const [connected, setConnected] = useState(false)
  const [tick, setTick] = useState(0)
  const handlers = useRef(new Set<(e: CompanaiEvent) => void>())
  // Back walks the route hierarchy — gate to run to home, artefact to home, project to the projects list — rather than the
  // browser history: one of the routes it would walk through is a redirect (`proposal` replaces itself with its gate), and a
  // page opened in a new tab or reached by reload has no in-app history to walk at all.
  useEffect(() => { const f = () => setRoute(parseHash()); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f) }, [])
  const back = () => go(parentRoute(route))
  // Durable events coalesce into one refetch per 400 ms window: a burst of agent messages must not become a burst of
  // requests from every mounted view. Connecting does not refetch by itself: a reconnect replays what was missed,
  // and every replayed durable event bumps the tick like a live one — the extra bump on connect made every page
  // fetch everything twice on open (measured on the box: 767 KB of Home, twice).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const bump = () => { if (!timer) timer = setTimeout(() => { timer = undefined; setTick(t => t + 1) }, 400) }
    const off = subscribe(e => { for (const h of handlers.current) h(e); if (!e.ephemeral) bump() }, v => setConnected(v))
    return () => { off(); if (timer) clearTimeout(timer) }
  }, [])
  const onEvent: EventSink = useCallback(h => { handlers.current.add(h); return () => { handlers.current.delete(h) } }, [])
  const layout = useLayout()
  // What the inbox did is a change the calendar must see at once. The server's event for it arrives, but a stage that takes
  // a second to start arrives with it: until then the calendar would keep painting a run red that the reader just resumed.
  const [acted, setActed] = useState(0)
  const top = route.path[0] ?? ''
  // Home is the inbox and the calendar, and nothing else. Everything else is a page in the full window: clicking an inbox
  // row or a calendar mark opens the thing itself, not a letterboxed copy of it in a third of the screen.
  const full = top !== ''
  const tab = TAB_OF[top] ?? (full ? 'work' : 'home')
  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">CompanAI</span>
        {TABS.map(t => <a key={t.id} href={`#/${t.id === 'home' ? '' : t.pages[0]?.id ?? t.id}`} className={tab === t.id ? 'active' : ''}>{t.label}</a>)}
        <div className="right">
          <span><span className={`dot ${connected ? 'on' : ''}`} />{connected ? 'live' : 'reconnecting'}</span>
          <a href="/">Harness chat</a>
          <OperatorMenu />
        </div>
      </header>
      {full ? <div className="focus"><div className="ops focusops">
        <div className="row between" style={{ marginBottom: 6 }}><button className="backbtn" onClick={back} title="Back">‹ Back</button><GroupNav route={route} />{top === 'meeting' ? <a className="small muted" href="#/meetings">Leave the meeting view</a> : <a className="small muted" href="#/">Home</a>}</div>
        <Ops route={route} tick={tick} onEvent={onEvent} />
      </div></div> : <div className="halves" ref={layout.rootRef} style={{ gridTemplateColumns: layout.leftCollapsed ? `34px 1fr` : layout.calCollapsed ? `1fr 34px` : `${layout.leftPx}px 6px 1fr` }}>
        {layout.leftCollapsed ? <div className="strip leftside" onClick={layout.expandLeft} title="Show the inbox"><span>Inbox</span></div> : <Inbox tick={tick} onEvent={onEvent} onChanged={() => setActed(n => n + 1)} />}
        {!layout.leftCollapsed && !layout.calCollapsed ? <div className="vsplit" onMouseDown={layout.startLeftDrag} role="separator" aria-orientation="vertical" aria-label="Resize panes" /> : null}
        {layout.calCollapsed ? <div className="strip" onClick={layout.expandCal} title="Show the calendar"><span>Calendar</span></div> : <section className="right"><Calendar tick={tick + acted} /></section>}
      </div>}
    </div>
  )
}

/**
 * A toggle that survives a reload, per browser (never read back by the server). Every holder of the same key moves
 * together: the two halves of Home read the same "show all" flag, and without this the one that was not clicked kept
 * its mount-time value until the page was reloaded.
 */
const PERSISTED_EVENT = 'companai:persisted'
export function usePersisted<T>(key: string, initial: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try { const raw = localStorage.getItem(key); return raw === null ? initial : JSON.parse(raw) as T } catch { return initial }
  })
  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent<{ key: string; value: unknown }>).detail; if (d && d.key === key) setValue(d.value as T) }
    window.addEventListener(PERSISTED_EVENT, on)
    return () => window.removeEventListener(PERSISTED_EVENT, on)
  }, [key])
  return [value, (next: T) => {
    setValue(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* private window */ }
    window.dispatchEvent(new CustomEvent(PERSISTED_EVENT, { detail: { key, value: next } }))
  }]
}

/**
 * A refresh counter that moves only for the events a view is about. The page-wide `tick` moves for every durable
 * event in the company; a run page that refetched on all of them was doing so several times a second while a hundred
 * jobs ran elsewhere. Same 400 ms coalescing as the page. An event with neither a project nor a ref is about the
 * company as a whole and always counts (ADR 0019).
 */
export function useScopedTick(onEvent: EventSink, concerns: (e: CompanaiEvent) => boolean): number {
  const [tick, setTick] = useState(0)
  const pred = useRef(concerns); pred.current = concerns
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = onEvent(e => { if (e.ephemeral) return; if ((!e.project_id && !e.ref_id) || pred.current(e)) { if (!timer) timer = setTimeout(() => { timer = undefined; setTick(t => t + 1) }, 400) } })
    return () => { off(); if (timer) clearTimeout(timer) }
  }, [onEvent])
  return tick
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

/** The pages of one tab: where you are and the way to the others. The page is part of the address, so it can be linked. */
export function SubNav({ tab, pages, active }: { tab: string; pages: { id: string; label: string }[]; active: string }) {
  return <nav className="subnav">{pages.map(p => <a key={p.id} href={`#/${tab}/${p.id}`} className={p.id === active ? 'active' : ''}>{p.label}</a>)}</nav>
}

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
