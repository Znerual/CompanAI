/**
 * The decisions a backup makes, separated from the machinery that carries them out.
 *
 * Everything here is a pure function of names, sizes and clocks, so the rules that decide what gets deleted and
 * when an alarm is raised can be tested without a box to copy from. `scripts/backup.mjs` holds the ssh, the
 * `VACUUM INTO` and the rsync; this file holds the parts that would be uncomfortable to get wrong.
 *
 * @module scripts/lib/backup
 */

/** What a database snapshot is called. UTC, and padded, so a plain lexical sort is chronological. */
export function snapshotName(at) {
  const d = new Date(at)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  const stamp = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
  return `companai-${stamp}.sqlite.zst`
}

const SNAPSHOT = /^companai-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.sqlite\.zst$/

/** When a snapshot was taken, read back out of its name, or `undefined` if this file is not one of ours. */
export function snapshotTime(name) {
  const m = SNAPSHOT.exec(name)
  if (!m) return undefined
  const [, y, mo, d, h, mi, s] = m.map(Number)
  return Date.UTC(y, mo - 1, d, h, mi, s)
}

/**
 * Which snapshots to delete so that `keep` of them remain, oldest first.
 *
 * Two refusals are deliberate. A file this module did not write is never returned, because the destination is a
 * directory on someone's laptop and not a scratch space we own. And the newest snapshot is never returned, however
 * small `keep` is: a retention setting of zero should leave a usable backup rather than none at all.
 */
export function expireSnapshots(names, keep) {
  const mine = names.filter(n => snapshotTime(n) !== undefined).sort()
  const room = Math.max(1, keep)
  return mine.length <= room ? [] : mine.slice(0, mine.length - room)
}

/** Whether the last backup is old enough to complain about. A backup that never ran is always stale. */
export function isStale(lastAt, now, staleDays) {
  if (lastAt === undefined || lastAt === null) return true
  return now - lastAt > staleDays * 86_400_000
}

/**
 * Whether the remote directory has grown past what we agreed to pull.
 *
 * The box bind-mounts a 382 GB dataset inside the company's own project directory, which the backup excludes by
 * path. A path can be renamed; this guard cannot, so it is what actually stops a laptop from being filled.
 */
export function tooBigToPull(bytes, limitBytes) {
  return bytes > limitBytes
}
