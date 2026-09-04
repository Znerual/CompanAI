/** Typed CompanAI events: fan out to Cordis (`companai/event`), the audit chain, and UI subscribers (SSE). */
import type { Context } from '@deepseek-ai/cordis'

export interface CompanaiEvent {
  type: string
  actor: string
  ref_kind?: string
  ref_id?: string
  session_id?: string
  payload: Record<string, unknown>
  /** Ephemeral events (stream deltas) are not written to the audit chain. */
  ephemeral?: boolean
  ts: number
  seq?: number
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** @mode emit */
    'companai/event'(event: CompanaiEvent): void
  }
}

export type EventListener = (event: CompanaiEvent) => void

export class EventHub {
  private readonly listeners = new Set<EventListener>()
  private counter = 0

  constructor(private readonly ctx: Context) {}

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(event: Omit<CompanaiEvent, 'ts' | 'seq'> & { seq?: number }): CompanaiEvent {
    // Durable events carry the audit seq (clients replay with `?since=`); only ephemeral ones get the local counter.
    const full: CompanaiEvent = { ...event, ts: Date.now(), seq: (event as CompanaiEvent).seq ?? ++this.counter }
    for (const l of this.listeners) {
      try { l(full) } catch (error) { this.ctx.logger.warn('companai event listener failed: %o', error) }
    }
    this.ctx.emit('companai/event', full)
    return full
  }
}
