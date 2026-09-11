import type { Priority } from '@companai/domain'

/** Per-key async mutex: serializes mutations of one run/meeting while others proceed in parallel. */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>()

  /** `fn` is handed the Turn wait: how long this call queued behind other work on the same key. */
  async run<T>(key: string, fn: (waitedMs: number) => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const tail = prev.then(() => gate)
    this.tails.set(key, tail)
    const queuedAt = Date.now()
    await prev
    try { return await fn(Date.now() - queuedAt) } finally {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  isLocked(key: string): boolean { return this.tails.has(key) }
}

interface Waiter { admit: () => void; since: number }

/** The background floor when no config says otherwise (`agents.backgroundFloorMs` is the one the company edits). */
export const DEFAULT_BACKGROUND_FLOOR_MS = 900_000

/**
 * Counting semaphore: bounds how many turns hit one Endpoint at a time, and says which turn goes first.
 *
 * Foreground turns (project work) are admitted before background ones (what the company runs on itself).
 * Background is not starved: a background turn that has waited longer than the floor is admitted ahead of the
 * foreground queue. The floor is checked when a slot is handed over, so it needs no timer of its own.
 */
export class Semaphore {
  private active = 0
  private readonly waiters: Waiter[] = []
  private readonly background: Waiter[] = []
  constructor(readonly limit: number, readonly backgroundFloorMs = DEFAULT_BACKGROUND_FLOOR_MS) {}
  get inUse(): number { return this.active }
  get waiting(): number { return this.waiters.length + this.background.length }
  get waitingBackground(): number { return this.background.length }
  async acquire(priority: Priority = 'foreground'): Promise<() => void> {
    if (this.active < this.limit) { this.active++; return this.releaser() }
    const queue = priority === 'background' ? this.background : this.waiters
    await new Promise<void>(admit => queue.push({ admit, since: Date.now() }))
    this.active++
    return this.releaser()
  }
  /** Whose turn it is: the background head once it is older than the floor, else the foreground head, else background. */
  private next(): Waiter | undefined {
    const bg = this.background[0]
    if (bg && (!this.waiters.length || Date.now() - bg.since >= this.backgroundFloorMs)) return this.background.shift()
    return this.waiters.shift() ?? this.background.shift()
  }
  private releaser(): () => void {
    let done = false
    return () => { if (done) return; done = true; this.active--; this.next()?.admit() }
  }
}

/** Run async tasks with bounded concurrency, preserving result order. All tasks settle before the first error is rethrown, so siblings are never abandoned mid-flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  let firstError: unknown
  let failed = false
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++
      try { results[i] = await fn(items[i]!, i) } catch (error) { if (!failed) { failed = true; firstError = error } }
    }
  })
  await Promise.all(workers)
  if (failed) throw firstError
  return results
}
