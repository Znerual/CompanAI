import { describe, expect, it } from 'vitest'
import { KeyedMutex, Semaphore, mapLimit } from '../src/mutex.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe('concurrency primitives', () => {
  it('Semaphore bounds concurrent holders and hands slots over in order', async () => {
    const s = new Semaphore(2)
    let active = 0, peak = 0
    const order: number[] = []
    await Promise.all([1, 2, 3, 4, 5].map(async i => {
      const release = await s.acquire()
      active++; peak = Math.max(peak, active); order.push(i)
      await sleep(5)
      active--; release(); release() // double release is harmless
    }))
    expect(peak).toBe(2)
    expect(order).toEqual([1, 2, 3, 4, 5])
    expect(s.inUse).toBe(0)
    expect(s.waiting).toBe(0)
  })

  it('mapLimit settles every task before rethrowing the first error', async () => {
    const finished: number[] = []
    await expect(mapLimit([1, 2, 3, 4], 2, async i => { await sleep(i === 1 ? 1 : 10); if (i === 1) throw new Error('one'); finished.push(i) })).rejects.toThrow('one')
    expect(finished.sort()).toEqual([2, 3, 4])
  })

  it('KeyedMutex serialises one key and runs different keys in parallel', async () => {
    const m = new KeyedMutex()
    const log: string[] = []
    await Promise.all([
      m.run('a', async () => { log.push('a1-start'); await sleep(10); log.push('a1-end') }),
      m.run('a', async () => { log.push('a2-start'); await sleep(1); log.push('a2-end') }),
      m.run('b', async () => { log.push('b-start'); await sleep(1); log.push('b-end') }),
    ])
    expect(log.indexOf('a2-start')).toBeGreaterThan(log.indexOf('a1-end'))
    expect(log.indexOf('b-end')).toBeLessThan(log.indexOf('a1-end'))
    expect(m.isLocked('a')).toBe(false)
  })
})

describe('priority and the background floor', () => {
  it('admits foreground turns before background ones waiting behind them', async () => {
    const s = new Semaphore(1, 60_000)
    const order: string[] = []
    const take = async (name: string, priority: 'foreground' | 'background') => {
      const release = await s.acquire(priority)
      order.push(name)
      await sleep(2)
      release()
    }
    const first = take('fg1', 'foreground')
    await sleep(1) // fg1 holds the only slot; the rest queue behind it
    const rest = [take('bg1', 'background'), take('bg2', 'background'), take('fg2', 'foreground')]
    await Promise.all([first, ...rest])
    expect(order).toEqual(['fg1', 'fg2', 'bg1', 'bg2'])
  })

  it('admits a background turn that has waited past the floor, even with foreground work queued', async () => {
    const s = new Semaphore(1, 5)
    const order: string[] = []
    const take = async (name: string, priority: 'foreground' | 'background') => {
      const release = await s.acquire(priority)
      order.push(name)
      await sleep(2)
      release()
    }
    const first = take('fg1', 'foreground')
    await sleep(1)
    const bg = take('bg1', 'background')
    await sleep(10) // bg1 is now older than the 5ms floor
    const fg = take('fg2', 'foreground')
    await Promise.all([first, bg, fg])
    expect(order).toEqual(['fg1', 'bg1', 'fg2'])
  })

  it('counts background waiters separately', async () => {
    const s = new Semaphore(1, 60_000)
    const release = await s.acquire('foreground')
    const queued = [s.acquire('background'), s.acquire('foreground')]
    await sleep(1)
    expect(s.waiting).toBe(2)
    expect(s.waitingBackground).toBe(1)
    release()
    await Promise.all(queued.map(p => p.then(r => r())))
  })

  it('KeyedMutex reports how long the key was held before the task started', async () => {
    const m = new KeyedMutex()
    const waits: number[] = []
    await Promise.all([
      m.run('a', async waited => { waits[0] = waited; await sleep(20) }),
      m.run('a', async waited => { waits[1] = waited }),
    ])
    expect(waits[0]).toBeLessThan(10)
    expect(waits[1]).toBeGreaterThanOrEqual(15)
  })
})
