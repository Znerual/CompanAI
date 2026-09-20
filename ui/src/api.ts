/** Thin client for the CompanAI console API (same-origin, cookie-authenticated by the harness). */
export type Json = Record<string, unknown>

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); this.name = 'ApiError' }
}

const BASE = new URL('.', document.baseURI).pathname.replace(/\/$/, '') // "/companai"

type Reply<T> = { ok: boolean; value?: T; error?: { code: string; message: string }; status?: number }
const BATCH_MAX = 50
const TIMEOUT_MS = 60_000

async function post<T>(path: string, body: unknown): Promise<{ status: number; body: Reply<T> }> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${BASE}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin', signal: ctl.signal })
    const parsed = await res.json().catch(() => ({ ok: false, error: { code: 'BAD_JSON', message: res.statusText } })) as Reply<T>
    return { status: res.status, body: parsed }
  } catch (e) {
    if ((e as Error).name === 'AbortError') return { status: 0, body: { ok: false, error: { code: 'TIMEOUT', message: `no answer from the server within ${TIMEOUT_MS / 1000}s` } } }
    return { status: 0, body: { ok: false, error: { code: 'NETWORK', message: e instanceof Error ? e.message : String(e) } } }
  } finally { clearTimeout(timer) }
}

// Calls issued in the same tick travel in one HTTP request (`api/batch`): browsers allow six connections per host and
// each open console tab holds one for the event stream, so several parallel reads used to queue behind other tabs.
let queue: { op: string; params: Json; resolve: (v: unknown) => void; reject: (e: Error) => void }[] = []
let flushing = false
function flush(): void {
  flushing = false
  const batch = queue; queue = []
  if (!batch.length) return
  if (batch.length === 1) {
    const [c] = batch
    void post<unknown>(c!.op, c!.params).then(r => r.body.ok ? c!.resolve(r.body.value) : c!.reject(new ApiError(r.body.error?.code ?? 'ERROR', r.body.error?.message ?? 'request failed', r.status)))
    return
  }
  // The server caps a batch at 50 calls; larger ticks go out as several requests.
  for (let i = 0; i < batch.length; i += BATCH_MAX) {
    const chunk = batch.slice(i, i + BATCH_MAX)
    void post<Reply<unknown>[]>('batch', { calls: chunk.map(c => ({ op: c.op, params: c.params })) }).then(r => {
      if (!r.body.ok || !Array.isArray(r.body.value)) { const err = new ApiError(r.body.error?.code ?? 'ERROR', r.body.error?.message ?? 'request failed', r.status); for (const c of chunk) c.reject(err); return }
      chunk.forEach((c, j) => {
        const one = r.body.value![j]
        if (!one) { c.reject(new ApiError('BATCH_SHORT', 'the server returned fewer results than calls', r.status)); return }
        one.ok ? c.resolve(one.value) : c.reject(new ApiError(one.error?.code ?? 'ERROR', one.error?.message ?? 'request failed', one.status ?? r.status))
      })
    })
  }
}
export function call<T = unknown>(op: string, params: Json = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push({ op, params, resolve: resolve as (v: unknown) => void, reject })
    if (!flushing) { flushing = true; queueMicrotask(flush) }
  })
}

export interface CompanaiEvent { type: string; actor: string; ref_kind?: string; ref_id?: string; project_id?: string; payload: Json; ephemeral?: boolean; ts: number; seq?: number; replay?: boolean }

/**
 * Subscribe to the CompanAI event stream. Only one console tab per browser holds the server connection (Web Locks
 * leader); it rebroadcasts every event and its connection status over a BroadcastChannel to the other tabs. Browsers
 * allow six connections per host, so a stream per tab starved the other requests once a few tabs were open.
 * Falls back to a direct EventSource where Web Locks or BroadcastChannel are unavailable.
 */
export function subscribe(onEvent: (e: CompanaiEvent) => void, onStatus?: (connected: boolean) => void): () => void {
  let es: EventSource | undefined
  let closed = false
  let connected = false
  // Highest durable seq seen (from the leader or the relay). A reconnect asks the server to replay from there, so
  // nothing that happened while the stream was down is lost; `since` is shared between tabs through the relay.
  let lastSeq = 0
  let reconnect: ReturnType<typeof setTimeout> | undefined
  const setStatus = (v: boolean) => { connected = v; onStatus?.(v) }
  const seen = (raw: string): CompanaiEvent | undefined => {
    try {
      const e = JSON.parse(raw) as CompanaiEvent
      if (!e.ephemeral && typeof e.seq === 'number' && e.seq > lastSeq) lastSeq = e.seq
      return e
    } catch { return undefined }
  }
  const direct = (relay?: BroadcastChannel) => {
    if (closed) return
    es?.close()
    es = new EventSource(`${BASE}/api/events${lastSeq ? `?since=${lastSeq}` : ''}`, { withCredentials: true })
    es.addEventListener('companai', ev => {
      const raw = (ev as MessageEvent).data as string
      const e = seen(raw)
      if (e) onEvent(e)
      relay?.postMessage({ kind: 'event', raw })
    })
    es.onopen = () => { setStatus(true); relay?.postMessage({ kind: 'status', connected: true }) }
    es.onerror = () => {
      // Reopen ourselves (with `since`) instead of relying on the browser's retry, which would repeat the original URL.
      setStatus(false); relay?.postMessage({ kind: 'status', connected: false })
      es?.close()
      if (!closed && !reconnect) reconnect = setTimeout(() => { reconnect = undefined; direct(relay) }, 2000)
    }
  }
  const locks = (navigator as Navigator & { locks?: LockManager }).locks
  if (!locks || typeof BroadcastChannel === 'undefined') { direct(); return () => { closed = true; es?.close(); if (reconnect) clearTimeout(reconnect) } }

  const bus = new BroadcastChannel('companai-events')
  let leader = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  bus.onmessage = (m: MessageEvent<{ kind: string; raw?: string; connected?: boolean }>) => {
    if (leader) { if (m.data.kind === 'who') bus.postMessage({ kind: 'status', connected }); return }
    if (m.data.kind === 'event' && m.data.raw) { const e = seen(m.data.raw); if (e) onEvent(e) }
    else if (m.data.kind === 'status') setStatus(Boolean(m.data.connected))
  }
  // Ask the current leader for its status; until it answers, show "reconnecting".
  bus.postMessage({ kind: 'who' })
  let release: (() => void) | undefined
  const held = new Promise<void>(r => { release = r })
  void locks.request('companai-events', async () => {
    if (closed) return
    leader = true
    direct(bus)
    heartbeat = setInterval(() => bus.postMessage({ kind: 'status', connected }), 15_000)
    await held // hold the lock until this tab unsubscribes or closes; the browser releases it when the tab dies
  })
  return () => { closed = true; es?.close(); if (reconnect) clearTimeout(reconnect); if (heartbeat) clearInterval(heartbeat); release?.(); bus.close() }
}

export const fmtUsd = (v: number | undefined | null) => `$${(v ?? 0).toFixed(4)}`
export const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString()
export const fmtDate = (ts: number) => new Date(ts).toLocaleString()
export const short = (s: string | undefined, n = 8) => (s ? s.slice(0, n) : '—')
/** How long something has been going on, for a line that is re-rendered every second. */
export const elapsed = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`)
/** A `Turn wait` or an `Endpoint queue`, as the console writes them. Absent means never measured, not zero. */
export const fmtWait = (ms: number | undefined | null) =>
  ms === undefined || ms === null ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${Math.round(ms / 100) / 10} s` : `${Math.round(ms / 60_000)} min`
