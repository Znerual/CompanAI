import { describe, expect, it } from 'vitest'
import { expireSnapshots, isStale, snapshotName, snapshotTime, tooBigToPull } from '../../../scripts/lib/backup.mjs'

const DAY = 86_400_000

describe('snapshot names', () => {
  it('sorts lexically in the order the snapshots were taken', () => {
    const early = snapshotName(Date.UTC(2026, 8, 6, 9, 5, 4))
    const late = snapshotName(Date.UTC(2026, 8, 16, 12, 0, 0))
    expect(early).toBe('companai-20260906-090504.sqlite.zst')
    expect(early < late).toBe(true)
  })

  it('reads its own timestamp back, and ignores a name it did not write', () => {
    const at = Date.UTC(2026, 8, 16, 12, 0, 0)
    expect(snapshotTime(snapshotName(at))).toBe(at)
    expect(snapshotTime('companai.sqlite')).toBeUndefined()
    expect(snapshotTime('notes.txt')).toBeUndefined()
  })
})

describe('expireSnapshots', () => {
  const names = [3, 1, 5, 2, 4].map(d => snapshotName(Date.UTC(2026, 8, d)))

  it('keeps the newest and names the rest for deletion', () => {
    const doomed = expireSnapshots(names, 3)
    expect(doomed).toEqual([snapshotName(Date.UTC(2026, 8, 1)), snapshotName(Date.UTC(2026, 8, 2))])
  })

  it('deletes nothing while there is room', () => {
    expect(expireSnapshots(names, 8)).toEqual([])
    expect(expireSnapshots([], 8)).toEqual([])
  })

  it('never deletes the last snapshot, whatever it is asked to keep', () => {
    expect(expireSnapshots(names, 0)).toEqual(names.slice().sort().slice(0, 4))
    expect(expireSnapshots(names, 0)).toHaveLength(4)
  })

  it('leaves files it does not recognise alone', () => {
    expect(expireSnapshots([...names, 'README.md', 'companai.sqlite'], 1)).not.toContain('README.md')
    expect(expireSnapshots([...names, 'README.md'], 1)).toHaveLength(4)
  })
})

describe('isStale', () => {
  const now = Date.UTC(2026, 8, 16)

  it('is not stale inside the window', () => {
    expect(isStale(now - 9 * DAY, now, 10)).toBe(false)
  })

  it('is stale past the window', () => {
    expect(isStale(now - 11 * DAY, now, 10)).toBe(true)
  })

  it('treats a backup that never ran as stale', () => {
    expect(isStale(undefined, now, 10)).toBe(true)
  })
})

describe('tooBigToPull', () => {
  it('passes a data directory of the size we expect', () => {
    expect(tooBigToPull(12 * 1024 ** 3, 40 * 1024 ** 3)).toBe(false)
  })

  it('refuses one that has grown past the guard', () => {
    expect(tooBigToPull(400 * 1024 ** 3, 40 * 1024 ** 3)).toBe(true)
  })
})
