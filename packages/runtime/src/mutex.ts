/** Per-key async mutex: serializes mutations of one run/meeting while others proceed in parallel. */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>()

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const tail = prev.then(() => gate)
    this.tails.set(key, tail)
    await prev
    try { return await fn() } finally {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  isLocked(key: string): boolean { return this.tails.has(key) }
}

/** Counting semaphore: bounds how many turns hit one model provider at a time. */
export class Semaphore {
  private active = 0
  private readonly waiters: (() => void)[] = []
  constructor(readonly limit: number) {}
  get inUse(): number { return this.active }
  get waiting(): number { return this.waiters.length }
  async acquire(): Promise<() => void> {
    if (this.active < this.limit) { this.active++; return this.releaser() }
    await new Promise<void>(r => this.waiters.push(r))
    this.active++
    return this.releaser()
  }
  private releaser(): () => void {
    let done = false
    return () => { if (done) return; done = true; this.active--; this.waiters.shift()?.() }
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
