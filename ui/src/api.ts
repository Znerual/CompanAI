/** Thin client for the CompanAI console API (same-origin, cookie-authenticated by the harness). */
export type Json = Record<string, unknown>

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); this.name = 'ApiError' }
}

const BASE = new URL('.', document.baseURI).pathname.replace(/\/$/, '') // "/companai"

export async function call<T = unknown>(op: string, params: Json = {}): Promise<T> {
  const res = await fetch(`${BASE}/api/${op}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), credentials: 'same-origin' })
  const body = await res.json().catch(() => ({ ok: false, error: { code: 'BAD_JSON', message: res.statusText } })) as { ok: boolean; value?: T; error?: { code: string; message: string } }
  if (!body.ok) throw new ApiError(body.error?.code ?? 'ERROR', body.error?.message ?? 'request failed', res.status)
  return body.value as T
}

export interface CompanaiEvent { type: string; actor: string; ref_kind?: string; ref_id?: string; payload: Json; ephemeral?: boolean; ts: number; seq?: number; replay?: boolean }

/** Subscribe to the server-sent event stream; reconnects automatically (EventSource). */
export function subscribe(onEvent: (e: CompanaiEvent) => void, onStatus?: (connected: boolean) => void): () => void {
  let es: EventSource | undefined
  let closed = false
  const open = () => {
    if (closed) return
    es = new EventSource(`${BASE}/api/events`, { withCredentials: true })
    es.addEventListener('companai', ev => { try { onEvent(JSON.parse((ev as MessageEvent).data) as CompanaiEvent) } catch { /* ignore */ } })
    es.onopen = () => onStatus?.(true)
    es.onerror = () => { onStatus?.(false) }
  }
  open()
  return () => { closed = true; es?.close() }
}

export const fmtUsd = (v: number | undefined | null) => `$${(v ?? 0).toFixed(4)}`
export const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString()
export const fmtDate = (ts: number) => new Date(ts).toLocaleString()
export const short = (s: string | undefined, n = 8) => (s ? s.slice(0, n) : '—')
