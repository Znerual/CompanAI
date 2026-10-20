import { useEffect, useState } from 'react'
import { call } from './api.ts'
import { useAction, useAsync, useScopedTick, type EventSink } from './App.tsx'
import { useMe } from './Operator.tsx'
import { Operators } from './Operators.tsx'

type Any = Record<string, any>

interface NamespaceView { ns: string; schema: unknown; value: Any; base: Any | null; user: Any | null; applies: 'live' | 'restart'; revision: number }
/** One `Window` of an endpoint schedule, as the settings tree stores it. */
interface ScheduleWindow { days: string[]; from: string; to: string; closed: boolean; rate: number; total: number; concurrency: number; label: string }
interface EndpointRow {
  route: string
  policy: { enabled: boolean; free: boolean; displayName?: string; schedule?: ScheduleWindow[] }
  health: { down: boolean; since: number; failures: number; last_error: string | null }
  allowance: { reason: 'ok' | 'exhausted' | 'closed'; window?: string; rate: number; total: number; used: number }
  profile: { displayName?: string; api?: string; baseURL?: string; apiKeyEnv?: string; models: { id: string; name?: string; contextWindow?: number; maxTokens?: number }[]; streamIdleTimeoutMs?: number } | null
  credential: { ref: string; configured: boolean; writable: boolean; source?: string } | null
}
interface SettingsView {
  namespaces: NamespaceView[]
  endpoints: EndpointRow[]
  tiers: { name: string; rank: number; description?: string; candidates: { provider: string; model: string }[] }[]
  default_tier: string
  utility_tier: string
  boot_only: string[]
  restart_fields: string[]
  embedding_mode: string
  available: boolean
}

/** What `settings.disk` answers with. */
interface DiskArea { id: string; label: string; path: string; bytes: number; files: number; hint: string; missing: boolean }
interface DiskUsage {
  data_dir: string
  total: number
  areas: DiskArea[]
  db: { path: string; bytes: number; wal: number; page_size: number; free_bytes: number; tables: { name: string; bytes: number; rows: number }[]; breakdown: boolean }
  volume: { size: number; free: number } | null
  measured_at: number
  took_ms: number
}

const COMPANAI = 'companai'
/** An endpoint route is its identity in the settings tree, so the console holds it to the same shape the API does. */
const ROUTE_SLUG = /^[a-z][a-z0-9-]*$/
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const emptyWindow = (): ScheduleWindow => ({ days: [], from: '06:00', to: '19:00', closed: false, rate: 0, total: 0, concurrency: 0, label: '' })
/** Bytes in the unit a person reads them in. Binary units, because that is what a filesystem reports. */
const bytes = (n: number) => {
  if (n < 1024) return `${n} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}
const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
/** What the schedule is doing to this endpoint right now, in one clause. */
function allowanceLine(a: EndpointRow['allowance']): string {
  if (!a?.window) return ''
  const where = a.window
  if (a.reason === 'closed') return ` · closed (${where})`
  const parts = [where]
  if (a.rate) parts.push(`${fmtTokens(a.rate)} tokens/min`)
  if (a.total) parts.push(`${fmtTokens(a.used)} of ${fmtTokens(a.total)} used${a.reason === 'exhausted' ? ' — exhausted' : ''}`)
  return ` · ${parts.join(', ')}`
}
const slugify = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^[^a-z]+/, '') || 'endpoint'

const LLM = 'llm-pi-ai'

/**
 * The pages of the Settings tab. Each is addressable (`settings/tiers`), so one can be linked to — they were a
 * local `useState` before, which made every settings screen unreachable except by clicking.
 */
const SECTIONS = [
  { id: 'endpoints', label: 'Endpoints', hint: 'where models are called' },
  { id: 'tiers', label: 'Tiers', hint: 'model sizes and their fallbacks' },
  { id: 'embeddings', label: 'Embeddings', hint: 'retrieval, in this process' },
  { id: 'company', label: 'Budget and autonomy', hint: 'caps, autonomy, the secretary' },
  { id: 'health', label: 'Health', hint: 'when an endpoint counts as down' },
  { id: 'agents', label: 'Agents and meetings', hint: 'timeouts, concurrency, rounds' },
  { id: 'other', label: 'Everything else', hint: 'memory, gates, roles, jury' },
  { id: 'paths', label: 'Paths', hint: 'resolved at boot, read-only' },
  { id: 'disk', label: 'Disk usage', hint: 'what the company has written' },
]
/** The roster is an admin's screen. With identity off it is shown to everyone, because then there is no member to hide it from. */
const OPERATORS_PAGE = { id: 'operators', label: 'Operators', hint: 'who has signed in, and who may act' }

/** The events a settings screen is about: a setting or credential written, an endpoint's health or allowance moving,
 * the roster changing. A busy company emits several durable events a second; on the page-wide tick the screen fetched
 * `settings.describe` at every one of them (measured: a steady stream of it in the network tab), for a view that shows none of it. */
const concernsSettings = (e: { type: string; payload: Record<string, unknown> }) =>
  e.type.startsWith('settings/') || e.type.startsWith('endpoint/') || e.type.startsWith('credentials/') || e.type.startsWith('embeddings/')
  || (e.type === 'user/action' && typeof e.payload.op === 'string' && (e.payload.op.startsWith('operators.') || e.payload.op.startsWith('settings.')))

/** Settings: endpoints, tiers, and the rest of this plugin's configuration. Sections left, fields right. */
export function Settings({ onEvent, page }: { onEvent: EventSink; page: string }) {
  const tick = useScopedTick(onEvent, concernsSettings)
  const q = useAsync(() => call<SettingsView>('settings.describe'), [tick])
  const meq = useMe()
  const me = meq.data
  // Only an admin is offered the roster; the server refuses its writes to anyone else either way (ADR 0022).
  // A link straight to the roster arrives before `operators.me` does; until it lands the roster stays in the nav,
  // so the page neither renders Endpoints nor jumps once identity is known.
  const sections = !me
    ? (page === 'operators' ? [...SECTIONS, OPERATORS_PAGE] : SECTIONS)
    : (!me.identity_enabled || me.operator?.level === 'admin' ? [...SECTIONS, OPERATORS_PAGE] : SECTIONS)
  const section = sections.some(s => s.id === page) ? page : 'endpoints'
  const v = q.data
  const companai = v?.namespaces.find(n => n.ns === COMPANAI)
  const llm = v?.namespaces.find(n => n.ns === LLM)
  // The roster is its own service, so it neither waits on `settings.describe` nor fails with it.
  const body = section === 'operators'
    ? (meq.error ? <div className="error">{meq.error}</div> : !me ? <div className="muted">Loading…</div> : <Operators tick={tick} />)
    : q.error ? <div className="error">{q.error}</div>
    : !v ? <div className="muted">Loading…</div>
    : <>
      {section === 'endpoints' ? <EndpointsSection view={v} llm={llm} companai={companai} reload={q.reload} /> : null}
      {section === 'tiers' ? <TiersSection view={v} companai={companai} reload={q.reload} /> : null}
      {section === 'embeddings' ? <EmbeddingsSection view={v} companai={companai} reload={q.reload} /> : null}
      {section === 'company' ? <FieldsSection ns={companai} keys={['budget', 'autonomy', 'secretaryReviews', 'collaboration', 'companyTimeZone', 'slaTickSeconds']} view={v} reload={q.reload} /> : null}
      {section === 'health' ? <FieldsSection ns={companai} keys={['health']} view={v} reload={q.reload} note="A qualifying failure is a refused connection, a gateway error, an evicted model or a missing credential — never a slow answer: a local 27B model thinks for minutes before its first token." /> : null}
      {section === 'agents' ? <FieldsSection ns={companai} keys={['agents', 'meeting']} view={v} reload={q.reload} note="A turn reads these when it starts; a turn already in flight keeps what it began with. The per-Endpoint concurrency limit and the background floor are the exception: a pool already in use keeps both until the next boot." /> : null}
      {section === 'other' ? <FieldsSection ns={companai} keys={['memory', 'gates', 'defaultJury', 'roles', 'resumeOnRestart', 'freeProviders']} view={v} reload={q.reload} note="freeProviders is the old shape of an endpoint's free flag; set it per endpoint instead." /> : null}
      {section === 'paths' ? <PathsSection ns={companai} view={v} /> : null}
      {section === 'disk' ? <DiskSection /> : null}
    </>
  return <div>
    <div className="header"><div><div className="title">Settings</div><div className="meta">
      Endpoint fields live in the harness <code>{LLM}</code> section, credential values in the harness credential store; this console writes both and stores neither.
      {!v || v.available ? null : ' The harness settings service is not mounted in this profile, so everything here is read-only.'}
    </div></div></div>
    <div className="split">
      <div className="list">
        {sections.map(s => <a key={s.id} href={`#/settings/${s.id}`} className={`item ${section === s.id ? 'active' : ''}`}>
          <div className="t">{s.label}</div><div className="d small muted">{s.hint}</div>
        </a>)}
      </div>
      <div>{body}</div>
    </div>
  </div>
}

// -- endpoints ------------------------------------------------------------------------------

function EndpointsSection({ view, llm, companai, reload }: { view: SettingsView; llm?: NamespaceView; companai?: NamespaceView; reload: () => void }) {
  const [selected, setSelected] = useState<string | null>(view.endpoints[0]?.route ?? null)
  const [adding, setAdding] = useState(false)
  const act = useAction()
  const row = view.endpoints.find(e => e.route === selected)
  const setPolicy = (route: string, patch: Any) => act.run(() => call('settings.mutate', {
    ns: COMPANAI, revision: companai?.revision,
    ops: [{ op: 'set', path: ['endpoints', route], value: { ...(view.endpoints.find(e => e.route === route)?.policy ?? {}), ...patch } }],
  }), reload)
  return <div>
    <div className="row between"><h2>Endpoints</h2><button onClick={() => { setAdding(a => !a); setSelected(null) }} disabled={!view.available}>Add an endpoint</button></div>
    <p className="small muted">An endpoint is one base URL, one credential and the models served there. Two LM Studio machines are two endpoints. The route name is the endpoint's identity — it is what a tier's candidates reference — so it is chosen once and never renamed; the display name is free to change.</p>
    {act.error ? <div className="error">{act.error}</div> : null}
    <div className="rows">
      {view.endpoints.map(e => <div key={e.route} className="rowitem" onClick={() => { setSelected(e.route); setAdding(false) }}>
        <div>
          <div className="t"><span className={`dot ${e.health.down ? '' : 'on'}`} title={e.health.down ? `down since ${new Date(e.health.since).toLocaleString()}: ${e.health.last_error ?? 'unknown'}` : 'up'} />
            {e.policy.displayName || e.profile?.displayName || e.route} <span className="faint">{e.route}</span></div>
          <div className="d">{e.profile?.baseURL ?? 'no provider profile'} · {e.profile?.models.length ?? 0} model{e.profile?.models.length === 1 ? '' : 's'}
            {e.policy.free ? ' · free' : ' · metered'}{e.policy.enabled ? '' : ' · disabled'}{allowanceLine(e.allowance)}
            {e.credential ? ` · ${e.credential.ref}: ${e.credential.configured ? `set (${e.credential.source ?? 'unknown source'})` : 'not set'}${e.credential.writable ? '' : ', read-only here'}` : ''}
            {e.health.failures ? ` · ${e.health.failures} failure${e.health.failures === 1 ? '' : 's'} since the last success` : ''}</div>
        </div>
        <div className="row small">
          <button className="quiet" disabled={act.busy || !view.available} onClick={ev => { ev.stopPropagation(); setPolicy(e.route, { enabled: !e.policy.enabled }) }}>{e.policy.enabled ? 'Disable' : 'Enable'}</button>
          <button className="quiet" disabled={act.busy} onClick={ev => { ev.stopPropagation(); act.run(() => call('endpoints.test', { route: e.route }).then(r => { const res = r as Any; if (!res.ok) throw new Error(res.error ?? `status ${res.status}`) }), reload) }}>Test</button>
        </div>
      </div>)}
    </div>
    {adding ? <EndpointEditor key="new" view={view} llm={llm} row={null} reload={() => { setAdding(false); reload() }} onSaved={setSelected} /> : null}
    {row && !adding ? <EndpointEditor key={row.route} view={view} llm={llm} row={row} reload={reload} onSaved={setSelected} /> : null}
  </div>
}

function EndpointEditor({ view, llm, row, reload, onSaved }: { view: SettingsView; llm?: NamespaceView; row: EndpointRow | null; reload: () => void; onSaved: (route: string) => void }) {
  const p = row?.profile
  const [route, setRoute] = useState(row?.route ?? '')
  const [form, setForm] = useState({
    displayName: p?.displayName ?? '', api: p?.api ?? 'openai-completions', baseURL: p?.baseURL ?? '', apiKeyEnv: p?.apiKeyEnv ?? '',
    streamIdleTimeoutMs: String(p?.streamIdleTimeoutMs ?? ''), models: (p?.models ?? []).map(m => ({ ...m })),
  })
  const [free, setFree] = useState(row?.policy.free ?? false)
  const [schedule, setSchedule] = useState<ScheduleWindow[]>((row?.policy.schedule ?? []).map(w => ({ ...emptyWindow(), ...w })))
  const [key, setKey] = useState('')
  type Discovered = { id: string; name?: string; contextWindow?: number; maxTokens?: number }
  const [discovered, setDiscovered] = useState<Discovered[] | null>(null)
  const act = useAction()
  const companai = view.namespaces.find(n => n.ns === COMPANAI)
  const save = () => act.run(async () => {
    await call('endpoints.save', {
      route, revision: llm?.revision,
      profile: {
        ...(form.displayName ? { displayName: form.displayName } : {}), api: form.api, baseURL: form.baseURL,
        ...(form.apiKeyEnv ? { apiKeyEnv: form.apiKeyEnv } : {}),
        ...(form.streamIdleTimeoutMs ? { streamIdleTimeoutMs: Number(form.streamIdleTimeoutMs) } : {}),
        models: form.models.filter(m => m.id),
      },
    })
    const scheduleChanged = JSON.stringify(schedule) !== JSON.stringify(row?.policy.schedule ?? [])
    if (free !== (row?.policy.free ?? false) || scheduleChanged) {
      await call('settings.mutate', { ns: COMPANAI, revision: companai?.revision, ops: [{ op: 'set', path: ['endpoints', route], value: { ...(row?.policy ?? { enabled: true }), free, schedule } }] })
    }
    if (key) await call('credentials.set', { ref: form.apiKeyEnv, value: key })
  }, () => { setKey(''); onSaved(route); reload() })
  // The typed fields, not the saved row: this runs before the first save, when `providers.<route>` does not exist
  // yet. A key typed above is sent for this one call so a fresh endpoint can be probed before the key is stored.
  const discover = () => act.run(async () => {
    const r = await call<Any>('endpoints.test', {
      ...(route ? { route } : {}), base_url: form.baseURL,
      ...(form.apiKeyEnv ? { api_key_env: form.apiKeyEnv } : {}), ...(key ? { api_key: key } : {}),
    })
    if (!r.ok) throw new Error(r.error ?? `status ${r.status}`)
    const served = r.models as Discovered[]
    setDiscovered(served)
    // Backfill the rows already in the form: a model saved before the endpoint reported its width keeps its id and
    // gains the numbers. A number already typed here wins — a deliberately narrowed context window is not overwritten.
    setForm(f => ({ ...f, models: f.models.map(m => {
      const hit = served.find(x => x.id === m.id)
      if (!hit) return m
      return { ...m, ...(m.name ? {} : hit.name ? { name: hit.name } : {}), ...(m.contextWindow ? {} : hit.contextWindow ? { contextWindow: hit.contextWindow } : {}), ...(m.maxTokens ? {} : hit.maxTokens ? { maxTokens: hit.maxTokens } : {}) }
    }) }))
  })
  return <div className="form" style={{ marginTop: 14 }}>
    <h3>{row ? row.route : 'New endpoint'}</h3>
    {row ? null : <label>Route name (lowercase slug: letters, digits, hyphens; never renamed)<input value={route} onChange={e => setRoute(e.target.value)} placeholder="lmstudio-laptop" /></label>}
    {row || !route || ROUTE_SLUG.test(route) ? null : <p className="small error">A route name is a lowercase slug — letters, digits and hyphens, starting with a letter. Put the human name in the display name below: <code>{slugify(route)}</code> would do.</p>}
    <label>Display name<input value={form.displayName} onChange={e => setForm({ ...form, displayName: e.target.value })} placeholder="LM Studio (LAN)" /></label>
    <label>Base URL<input value={form.baseURL} onChange={e => setForm({ ...form, baseURL: e.target.value })} placeholder="http://10.0.0.2:11242/v1" /></label>
    <label>API dialect<input value={form.api} onChange={e => setForm({ ...form, api: e.target.value })} /></label>
    <label>Credential reference (environment-variable name)<input value={form.apiKeyEnv} onChange={e => setForm({ ...form, apiKeyEnv: e.target.value })} placeholder="MISTRAL_API_KEY" /></label>
    {form.apiKeyEnv ? <label>API key{row?.credential?.configured ? ` (currently set from ${row.credential.source ?? 'an unknown source'})` : ' (not set)'}
      <input type="password" value={key} onChange={e => setKey(e.target.value)} placeholder={row?.credential?.configured ? 'leave empty to keep the stored key' : 'paste the key'} />
    </label> : null}
    {row?.credential && !row.credential.writable ? <p className="small error">An exported environment variable supplies {row.credential.ref}; a key typed here would never be the one a request reads. Unset it in the shell first.</p> : null}
    <label>Stream idle timeout in ms (empty = the harness default)<input value={form.streamIdleTimeoutMs} onChange={e => setForm({ ...form, streamIdleTimeoutMs: e.target.value })} placeholder="180000" /></label>
    <label className="row"><input type="checkbox" checked={free} onChange={e => setFree(e.target.checked)} /> Tokens cost nothing here (local hardware): no metering, full context width</label>
    <ScheduleSection schedule={schedule} setSchedule={setSchedule} />
    <div className="section">
      <div className="row between"><b className="small">Models</b><div className="row"><button className="quiet" disabled={act.busy || !form.baseURL} onClick={discover}>Ask the endpoint for its models</button><button className="quiet" onClick={() => setForm({ ...form, models: [...form.models, { id: '' }] })}>Add a model</button></div></div>
      {discovered ? <p className="small muted">The endpoint serves: {discovered.map(m => <a key={m.id} onClick={() => setForm({ ...form, models: [...form.models, { ...m }] })} style={{ marginRight: 8 }} title={m.contextWindow ? `context ${m.contextWindow}${m.maxTokens ? `, max out ${m.maxTokens}` : ''}` : 'no context window reported'}>{m.id}{m.contextWindow ? ` (${m.contextWindow})` : ''}</a>)} — click one to add it, with whatever context window and output cap it reported.
        <button className="quiet" style={{ marginLeft: 8 }} onClick={() => setForm({ ...form, models: [...form.models, ...discovered.filter(m => !form.models.some(x => x.id === m.id)).map(m => ({ ...m }))] })}>Add all</button>
        {discovered.some(m => !m.contextWindow) ? <><br />These reported no context window: {discovered.filter(m => !m.contextWindow).map(m => m.id).join(', ')}. Fill it in — a wrong context window truncates silently.</> : null}
        {form.models.some(m => m.id && !discovered.some(x => x.id === m.id)) ? <><br />The endpoint does not serve these, and a turn on them fails: {form.models.filter(m => m.id && !discovered.some(x => x.id === m.id)).map(m => m.id).join(', ')}.</> : null}</p> : null}
      {form.models.map((m, i) => <div key={i} className="setmodel">
        <input value={m.id} placeholder="model id" onChange={e => setForm({ ...form, models: form.models.map((x, j) => (i === j ? { ...x, id: e.target.value } : x)) })} />
        <input value={m.name ?? ''} placeholder="label" onChange={e => setForm({ ...form, models: form.models.map((x, j) => (i === j ? { ...x, name: e.target.value } : x)) })} />
        <input value={m.contextWindow ?? ''} placeholder="context" onChange={e => setForm({ ...form, models: form.models.map((x, j) => (i === j ? { ...x, contextWindow: Number(e.target.value) || undefined } : x)) })} />
        <input value={m.maxTokens ?? ''} placeholder="max out" onChange={e => setForm({ ...form, models: form.models.map((x, j) => (i === j ? { ...x, maxTokens: Number(e.target.value) || undefined } : x)) })} />
        <button className="quiet" onClick={() => setForm({ ...form, models: form.models.filter((_, j) => j !== i) })}>Remove</button>
      </div>)}
    </div>
    {act.error ? <div className="error">{act.error}</div> : null}
    <div className="row">
      <button className="primary" disabled={act.busy || !ROUTE_SLUG.test(route) || !form.baseURL || !view.available} onClick={save}>Save endpoint</button>
      {row ? <button className="quiet" disabled={act.busy || !view.available} onClick={() => act.run(() => call('endpoints.delete', { route: row.route, revision: llm?.revision }), reload)}>Delete</button> : null}
      {row?.credential?.configured && row.credential.writable ? <button className="quiet" disabled={act.busy} onClick={() => act.run(() => call('credentials.unset', { ref: row.credential!.ref }), reload)}>Clear the stored key</button> : null}
    </div>
  </div>
}

/**
 * The endpoint schedule: an ordered list of windows, first match wins. A time no window covers is unrestricted,
 * so a schedule says what is limited rather than what is allowed.
 */
function ScheduleSection({ schedule, setSchedule }: { schedule: ScheduleWindow[]; setSchedule: (s: ScheduleWindow[]) => void }) {
  const patch = (i: number, w: Partial<ScheduleWindow>) => setSchedule(schedule.map((x, j) => (i === j ? { ...x, ...w } : x)))
  const move = (i: number, by: number) => {
    const to = i + by
    if (to < 0 || to >= schedule.length) return
    const next = [...schedule]
    next.splice(to, 0, ...next.splice(i, 1))
    setSchedule(next)
  }
  return <div className="section">
    <div className="row between"><b className="small">Schedule</b><button className="quiet" onClick={() => setSchedule([...schedule, emptyWindow()])}>Add a window</button></div>
    <p className="small muted">Windows are tried in order and the first one matching the current time holds; a time no window covers has no limits. A window whose end is at or before its start runs past midnight, and belongs to the day it opened. Reaching the rate makes a turn wait here; spending the total sends the turn to the next candidate of its tier, and a closed window does the same for as long as it lasts.</p>
    {schedule.map((w, i) => <div key={i} className="form" style={{ marginTop: 8 }}>
      <div className="row">
        {WEEKDAYS.map(d => <label key={d} className="row small" style={{ marginRight: 8 }}>
          <input type="checkbox" checked={w.days.includes(d)} onChange={e => patch(i, { days: e.target.checked ? [...w.days, d] : w.days.filter(x => x !== d) })} /> {d}
        </label>)}
        <span className="faint small">{w.days.length ? '' : 'every day'}</span>
      </div>
      <div className="setmodel">
        <input value={w.from} placeholder="from 06:00" onChange={e => patch(i, { from: e.target.value })} />
        <input value={w.to} placeholder="to 19:00" onChange={e => patch(i, { to: e.target.value })} />
        <input value={w.label} placeholder="label" onChange={e => patch(i, { label: e.target.value })} />
        <button className="quiet" onClick={() => move(i, -1)} disabled={i === 0}>Up</button>
        <button className="quiet" onClick={() => setSchedule(schedule.filter((_, j) => j !== i))}>Remove</button>
      </div>
      <label className="row"><input type="checkbox" checked={w.closed} onChange={e => patch(i, { closed: e.target.checked })} /> Closed: do not use this endpoint while the window holds</label>
      {w.closed ? null : <div className="setmodel">
        <input value={w.rate || ''} placeholder="tokens / minute" onChange={e => patch(i, { rate: Number(e.target.value) || 0 })} />
        <input value={w.total || ''} placeholder="tokens in the window" onChange={e => patch(i, { total: Number(e.target.value) || 0 })} />
        <input value={w.concurrency || ''} placeholder="turns at once" onChange={e => patch(i, { concurrency: Number(e.target.value) || 0 })} />
        <span className="faint small">empty = no limit</span>
      </div>}
    </div>)}
  </div>
}

// -- tiers ----------------------------------------------------------------------------------

function TiersSection({ view, companai, reload }: { view: SettingsView; companai?: NamespaceView; reload: () => void }) {
  const act = useAction()
  const models = (companai?.value.models ?? {}) as Any
  const [draft, setDraft] = useState<Record<string, { rank: number; description: string; candidates: { endpoint: string; model: string }[] }>>(
    Object.fromEntries(view.tiers.map(t => [t.name, { rank: t.rank, description: t.description ?? '', candidates: t.candidates.map(c => ({ endpoint: c.provider, model: c.model })) }])),
  )
  const endpointsFor = (route: string) => view.endpoints.find(e => e.route === route)
  const saveTier = (name: string) => act.run(() => call('settings.mutate', {
    ns: COMPANAI, revision: companai?.revision,
    ops: [{ op: 'set', path: ['models', 'tiers', name], value: { ...draft[name], candidates: draft[name]!.candidates.filter(c => c.endpoint && c.model) } }],
  }), reload)
  const move = (name: string, i: number, by: number) => setDraft(d => {
    const list = [...d[name]!.candidates]
    const j = i + by
    if (j < 0 || j >= list.length) return d
    ;[list[i], list[j]] = [list[j]!, list[i]!]
    return { ...d, [name]: { ...d[name]!, candidates: list } }
  })
  return <div>
    <div className="row between"><h2>Tiers</h2><button disabled={!view.available} onClick={() => { const name = prompt('Tier name (small, medium, large, …)')?.trim(); if (name) setDraft(d => ({ ...d, [name]: { rank: Object.keys(d).length + 1, description: '', candidates: [] } })) }}>Add a tier</button></div>
    <p className="small muted">A tier is a model size personas are staffed on, ordered by rank, small to large. Its candidates are tried in order: the first whose endpoint is enabled and not down takes the turn, and a turn walks at most two. A candidate carries its own model name, because two endpoints serve different models.</p>
    <p className="small muted">Plain calls run on <b>{view.default_tier}</b>, the cheap facilitator calls on <b>{view.utility_tier}</b>.</p>
    {act.error ? <div className="error">{act.error}</div> : null}
    {Object.entries(draft).sort((a, b) => a[1].rank - b[1].rank).map(([name, t]) => <div key={name} className="section">
      <div className="row between"><b>{name}</b><div className="row small">
        <label>rank <input style={{ width: 54 }} value={t.rank} onChange={e => setDraft(d => ({ ...d, [name]: { ...t, rank: Number(e.target.value) || t.rank } }))} /></label>
        <button className="quiet" onClick={() => setDraft(d => ({ ...d, [name]: { ...t, candidates: [...t.candidates, { endpoint: view.endpoints[0]?.route ?? '', model: '' }] } }))}>Add a candidate</button>
        <button disabled={act.busy || !view.available} onClick={() => saveTier(name)}>Save tier</button>
      </div></div>
      <input placeholder="what this tier is for" value={t.description} onChange={e => setDraft(d => ({ ...d, [name]: { ...t, description: e.target.value } }))} />
      {t.candidates.length ? null : <p className="small error">No candidate: this tier cannot run a turn, and a save will be refused.</p>}
      {t.candidates.map((c, i) => <div key={i} className="setcand">
        <span className="faint">{i + 1}</span>
        <select value={c.endpoint} onChange={e => setDraft(d => ({ ...d, [name]: { ...t, candidates: t.candidates.map((x, j) => (i === j ? { ...x, endpoint: e.target.value, model: '' } : x)) } }))}>
          {view.endpoints.map(e => <option key={e.route} value={e.route}>{e.route}{e.policy.enabled ? '' : ' (disabled)'}{e.policy.free ? '' : ' — metered'}</option>)}
        </select>
        <select value={c.model} onChange={e => setDraft(d => ({ ...d, [name]: { ...t, candidates: t.candidates.map((x, j) => (i === j ? { ...x, model: e.target.value } : x)) } }))}>
          <option value="">choose a model…</option>
          {(endpointsFor(c.endpoint)?.profile?.models ?? []).map(m => <option key={m.id} value={m.id}>{m.name ? `${m.name} (${m.id})` : m.id}</option>)}
          {c.model && !(endpointsFor(c.endpoint)?.profile?.models ?? []).some(m => m.id === c.model) ? <option value={c.model}>{c.model} (not in the endpoint's list)</option> : null}
        </select>
        <button className="quiet" onClick={() => move(name, i, -1)} title="Earlier">↑</button>
        <button className="quiet" onClick={() => move(name, i, 1)} title="Later">↓</button>
        <button className="quiet" onClick={() => setDraft(d => ({ ...d, [name]: { ...t, candidates: t.candidates.filter((_, j) => j !== i) } }))}>Remove</button>
      </div>)}
    </div>)}
    <div className="section">
      <b className="small">Which tier answers the plain calls</b>
      <div className="row">
        <Leaf ns={companai} path={['models', 'defaultTier']} value={models.defaultTier ?? ''} label="defaultTier" reload={reload} disabled={!view.available} />
        <Leaf ns={companai} path={['models', 'utilityTier']} value={models.utilityTier ?? ''} label="utilityTier" reload={reload} disabled={!view.available} />
      </div>
    </div>
  </div>
}

// -- embeddings -----------------------------------------------------------------------------

function EmbeddingsSection({ view, companai, reload }: { view: SettingsView; companai?: NamespaceView; reload: () => void }) {
  const e = (companai?.value.embeddings ?? {}) as Any
  const mode = view.embedding_mode
  return <div>
    <h2>Embeddings</h2>
    <p className="small muted">Embeddings are computed here, not on an endpoint: <code>local</code> runs the model in this process, <code>lexical</code> needs no model, <code>openai-compatible</code> calls a server of its own. Measured on this machine, the local route costs ~7 s once and ~0.01 s per text, while the LM Studio route evicted the chat model on every call.</p>
    <p className="small error">Changing the model re-embeds the whole corpus in a background job. Until it finishes, search sees only the rows already converted.</p>
    <p className="small muted">Running now: <b>{mode}</b>. This section takes effect on the next boot.</p>
    <Leaf ns={companai} path={['embeddings', 'mode']} value={e.mode || ''} label="mode (local · openai-compatible · lexical)" reload={reload} disabled={!view.available} />
    <Leaf ns={companai} path={['embeddings', 'model']} value={e.model || ''} label="model" reload={reload} disabled={!view.available} />
    <Leaf ns={companai} path={['embeddings', 'cacheDir']} value={e.cacheDir || ''} label="cacheDir (where the in-process model is cached)" reload={reload} disabled={!view.available} />
    {mode === 'openai-compatible' || e.baseURL ? <>
      <Leaf ns={companai} path={['embeddings', 'baseURL']} value={e.baseURL || ''} label="baseURL (only for the openai-compatible mode)" reload={reload} disabled={!view.available} />
      <Leaf ns={companai} path={['embeddings', 'apiKeyEnv']} value={e.apiKeyEnv || ''} label="apiKeyEnv" reload={reload} disabled={!view.available} />
    </> : null}
  </div>
}

// -- generic, schema-shaped fields ----------------------------------------------------------

function FieldsSection({ ns, keys, view, reload, note }: { ns?: NamespaceView; keys: string[]; view: SettingsView; reload: () => void; note?: string }) {
  if (!ns) return <div className="empty">This section is written through the harness settings service, which is not mounted in this profile.</div>
  return <div>
    <h2>{keys.length === 1 ? keys[0] : 'Configuration'}</h2>
    {note ? <p className="small muted">{note}</p> : null}
    <p className="small muted">A field the console has written wins over the value the patch row supplies, including across restarts; Reset returns it to that value. {ns.applies === 'restart' ? 'This namespace takes effect on the next boot.' : 'A change reaches the next turn.'}</p>
    {keys.map(k => <div key={k} className="section"><Node ns={ns} path={[k]} value={ns.value[k]} reload={reload} disabled={!view.available} /></div>)}
  </div>
}

function Node({ ns, path, value, reload, disabled }: { ns: NamespaceView; path: string[]; value: unknown; reload: () => void; disabled: boolean }) {
  const label = path[path.length - 1]!
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Any)
    // A nested map (a per-gate jury) and an empty one alike get the JSON editor: the plain form has no shape to
    // render for either, and an empty dict is exactly where a first override is typed.
    const complex = entries.some(([, v]) => v !== null && typeof v === 'object' && !Array.isArray(v))
    if (complex || !entries.length) return <Raw ns={ns} path={path} value={value} reload={reload} disabled={disabled} />
    return <div>
      <b className="small">{path.join('.')}</b>
      {entries.map(([k, v]) => <Node key={k} ns={ns} path={[...path, k]} value={v} reload={reload} disabled={disabled} />)}
    </div>
  }
  return <Leaf ns={ns} path={path} value={value as string | number | boolean | string[]} label={label} reload={reload} disabled={disabled} />
}

/** One editable value, with what it would fall back to and a reset that unsets it. */
function Leaf({ ns, path, value, label, reload, disabled }: { ns?: NamespaceView; path: string[]; value: string | number | boolean | string[]; label: string; reload: () => void; disabled: boolean }) {
  const shown = Array.isArray(value) ? value.join(', ') : String(value)
  const [draft, setDraft] = useState(shown)
  // A reset unsets the override and the field falls back to the patch row's value; without this the input would
  // still show what was removed and the next blur would save it again.
  useEffect(() => { setDraft(shown) }, [shown])
  const act = useAction()
  const overridden = Boolean(ns && at(ns.user, path) !== undefined)
  const baseValue = ns ? at(ns.base, path) : undefined
  const save = (next: unknown) => act.run(() => call('settings.mutate', { ns: ns?.ns ?? COMPANAI, revision: ns?.revision, ops: [{ op: 'set', path, value: next }] }), reload)
  const reset = () => act.run(() => call('settings.mutate', { ns: ns?.ns ?? COMPANAI, revision: ns?.revision, ops: [{ op: 'unset', path }] }), reload)
  if (typeof value === 'boolean') return <div className="setfield check">
    <label><input type="checkbox" checked={value} disabled={disabled || act.busy} onChange={e => save(e.target.checked)} /> {label}</label>
    {overridden ? <button className="quiet" disabled={act.busy} onClick={reset}>Reset{baseValue === undefined ? '' : ` to ${String(baseValue)}`}</button> : null}
    {act.error ? <span className="error">{act.error}</span> : null}
  </div>
  const commit = () => {
    if (Array.isArray(value)) return save(draft.split(',').map(s => s.trim()).filter(Boolean))
    if (typeof value === 'number') { const n = Number(draft); if (Number.isFinite(n)) return save(n); return undefined }
    return save(draft)
  }
  return <div className="setfield">
    <label>{label}{Array.isArray(value) ? ' (comma-separated)' : ''}</label>
    <input value={draft} disabled={disabled || act.busy} onChange={e => setDraft(e.target.value)} onBlur={() => { if (draft !== shown) void commit() }} />
    {overridden ? <button className="quiet" disabled={act.busy} onClick={reset}>Reset{baseValue === undefined || typeof baseValue === 'object' ? '' : ` to ${String(baseValue)}`}</button> : <span className="faint">from the patch row</span>}
    {act.error ? <span className="error">{act.error}</span> : null}
  </div>
}

/** The escape hatch for a shape the plain form cannot express (a per-gate jury map). */
function Raw({ ns, path, value, reload, disabled }: { ns: NamespaceView; path: string[]; value: unknown; reload: () => void; disabled: boolean }) {
  const serialized = JSON.stringify(value, null, 2)
  const [text, setText] = useState(serialized)
  useEffect(() => { setText(serialized) }, [serialized])
  const act = useAction()
  return <div>
    <div className="row between"><b className="small">{path.join('.')}</b>
      <button disabled={disabled || act.busy} onClick={() => act.run(async () => {
        let parsed: unknown
        try { parsed = JSON.parse(text) } catch (e) { throw new Error(`not valid JSON: ${e instanceof Error ? e.message : String(e)}`) }
        await call('settings.mutate', { ns: ns.ns, revision: ns.revision, ops: [{ op: 'set', path, value: parsed }] })
      }, reload)}>Save</button></div>
    <textarea className="mono" rows={Math.min(18, text.split('\n').length + 1)} value={text} onChange={e => setText(e.target.value)} disabled={disabled} />
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}

function PathsSection({ ns, view }: { ns?: NamespaceView; view: SettingsView }) {
  const value = (ns?.value ?? {}) as Any
  return <div>
    <h2>Paths</h2>
    <p className="small muted">Resolved once when the plugin starts: the database, the artefact files and the definition folders hang off them. They are shown here because they are what you want when something is missing, and they are not writable from the console — a changed data directory would orphan the whole store.</p>
    <div className="facts"><dl>
      {view.boot_only.map(k => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{String(value[k] ?? '(default)')}</dd></div>)}
    </dl></div>
    <p className="small muted">Saved but only applied on the next boot: {view.restart_fields.join(', ')}.</p>
  </div>
}

/** What the company has written to disk. Measured on demand — see `settings.disk`. */
function DiskSection() {
  const [nonce, setNonce] = useState(0)
  const q = useAsync(() => call<DiskUsage>('settings.disk'), [nonce])
  const v = q.data
  return <div>
    <div className="row between"><h2>Disk usage</h2><button onClick={() => setNonce(n => n + 1)} disabled={!v && !q.error}>Measure again</button></div>
    <p className="small muted">Every area under the data directory, measured when this screen asks for it. The walk reads the whole tree and the database breakdown scans every page, so it is not on the live tick: nothing here moves until you measure again.</p>
    {q.error ? <div className="error">{q.error}</div> : null}
    {!v ? (q.error ? null : <div className="muted">Measuring…</div>) : <>
      <div className="facts"><dl>
        <div style={{ display: 'contents' }}><dt>Data directory</dt><dd className="mono">{v.data_dir}</dd></div>
        <div style={{ display: 'contents' }}><dt>Written</dt><dd>{bytes(v.total)}{v.volume ? ` · ${bytes(v.volume.free)} free of ${bytes(v.volume.size)} on the volume` : ''}</dd></div>
        <div style={{ display: 'contents' }}><dt>Measured</dt><dd>{new Date(v.measured_at).toLocaleString()} · took {v.took_ms} ms</dd></div>
      </dl></div>
      <table className="ranking">
        <thead><tr><th>Area</th><th className="num">Size</th><th className="num">Share</th><th className="num">Files</th></tr></thead>
        <tbody>
          {v.areas.map(a => <tr key={a.id} className="sub">
            <td><div>{a.label}{a.missing ? <span className="faint"> · not written yet</span> : null}</div><div className="d small muted">{a.hint}</div><div className="small mono muted">{a.path}</div></td>
            <td className="num">{bytes(a.bytes)}</td>
            <td className="num"><div className="bar" style={{ minWidth: 60 }}><div style={{ width: `${v.total ? Math.round((a.bytes / v.total) * 100) : 0}%` }} /></div></td>
            <td className="num">{a.files.toLocaleString()}</td>
          </tr>)}
        </tbody>
      </table>
      <details className="disclosure">
        <summary>Inside the database <span className="faint">{bytes(v.db.bytes)}{v.db.wal ? ` + ${bytes(v.db.wal)} write-ahead log` : ''}</span></summary>
        <div>
          <p className="small muted">
            {v.db.breakdown
              ? 'Each table with its indexes charged to it. Space a delete freed stays in the file until it is reused: '
              : 'This SQLite build has no dbstat, so a table is ranked by its rows and its bytes are unknown. Space a delete freed stays in the file until it is reused: '}
            {bytes(v.db.free_bytes)} of the file is free pages.
          </p>
          <table className="ranking">
            <thead><tr><th>Table</th><th className="num">Size</th><th className="num">Rows</th></tr></thead>
            <tbody>
              {v.db.tables.map(t => <tr key={t.name} className="sub">
                <td className="mono">{t.name}</td>
                <td className="num">{v.db.breakdown ? bytes(t.bytes) : '—'}</td>
                <td className="num">{t.rows.toLocaleString()}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </details>
    </>}
  </div>
}

function at(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj
  for (const part of path) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Any)[part]
  }
  return cur
}
