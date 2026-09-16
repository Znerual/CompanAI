/**
 * Pulls the always-on box's company data onto this machine, because the box has no copy of its own.
 *
 * The box is a single NVMe with no RAID and no snapshot-capable filesystem, and it cannot reach out: its only ssh
 * material is an `authorized_keys`, so there is no direction to push in. The backup is therefore a pull, run from
 * the laptop whenever the laptop happens to be awake, and it must behave when the box is not reachable — a timer
 * firing into a closed lid is the normal case, not an error.
 *
 * The database is never copied as a file. A live SQLite copied with rsync is assembled out of pages from different
 * generations of the database, and the result passes a shallow read while `PRAGMA integrity_check` reports a
 * malformed image — we produced exactly that by accident while auditing this box. `VACUUM INTO` asks SQLite for a
 * consistent snapshot instead, and that snapshot is what travels.
 *
 * Everything else under the data directory is copied as a mirror, which is safe because the trace shards are
 * append-only. The database gets dated snapshots rather than a mirror: a mirror propagates a corruption into the
 * only copy on the next run, which is the failure this exists to survive.
 *
 * Usage:
 *   node scripts/backup.mjs [--remote companai.lan] [--dest ~/companai-backups] [--keep 8]
 *   node scripts/backup.mjs --check     # say whether the last backup is recent enough, copy nothing
 *
 * Exit codes: 0 done or nothing to do, 1 the backup failed, 2 `--check` found the backup stale.
 *
 * A file the box will not let this machine read is reported, listed in `unreadable.txt` and counted in the state
 * file — it is not allowed to fail the run, because a backup that refuses to record 11 GB it did copy is worse
 * than one that says plainly what it could not.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expireSnapshots, isStale, snapshotName, tooBigToPull } from './lib/backup.mjs'

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const has = name => argv.includes(name)

const REMOTE = flag('--remote', process.env.COMPANAI_REMOTE ?? 'companai.lan')
const REMOTE_DATA = flag('--remote-data', '/var/lib/companai/companai')
const DEST = flag('--dest', process.env.COMPANAI_BACKUP_DIR ?? join(homedir(), 'companai-backups'))
const KEEP = Number(flag('--keep', '8'))
const STALE_DAYS = Number(flag('--stale-days', '10'))
const LIMIT_GB = Number(flag('--limit-gb', '40'))
const DRY = has('--dry-run')

/** The 382 GB dataset the box bind-mounts inside the company's own project directory. It is input, not company data. */
const EXCLUDES = [
  'projects/Drone Detection--drone-detection/drone-detector/',
  'companai.sqlite',
  'companai.sqlite-wal',
  'companai.sqlite-shm',
]

const STATE = join(DEST, 'last-backup.json')
const say = (...a) => console.log('>>', ...a)

function readState() {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'))
  } catch {
    return {}
  }
}

function ssh(command, opts = {}) {
  return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', REMOTE, command], { encoding: 'utf8', ...opts })
}

function reachable() {
  try {
    ssh('true')
    return true
  } catch {
    return false
  }
}

// ---- --check: the half that runs without touching the box -------------------------------------------------------

if (has('--check')) {
  const state = readState()
  const stale = isStale(state.at, Date.now(), STALE_DAYS)
  if (!stale) {
    say(`last backup ${new Date(state.at).toISOString()}, inside ${STALE_DAYS} days`)
    process.exit(0)
  }
  const age = state.at ? `${Math.floor((Date.now() - state.at) / 86_400_000)} days old` : 'never run'
  console.error(`!! CompanAI backup is ${age} (threshold ${STALE_DAYS} days). Data on ${REMOTE} exists in one copy only.`)
  process.exit(2)
}

// ---- the backup itself ------------------------------------------------------------------------------------------

if (!reachable()) {
  // Not a failure. The laptop is often awake when the box is not on its network, and a timer must not shout for it.
  say(`${REMOTE} not reachable, nothing to do`)
  process.exit(0)
}

mkdirSync(join(DEST, 'db'), { recursive: true })
mkdirSync(join(DEST, 'data'), { recursive: true })

const excludeArgs = EXCLUDES.flatMap(e => ['--exclude', e])

// The guard that actually stops a laptop being filled: a path exclusion can be defeated by a rename, a size cannot.
const sizeOut = ssh(`du -sb ${EXCLUDES.map(e => `--exclude='${e.replace(/\/$/, '')}'`).join(' ')} ${JSON.stringify(REMOTE_DATA)}`)
const bytes = Number(sizeOut.trim().split(/\s+/)[0])
if (tooBigToPull(bytes, LIMIT_GB * 1024 ** 3)) {
  console.error(`!! ${REMOTE_DATA} is ${(bytes / 1024 ** 3).toFixed(1)} GB, past the ${LIMIT_GB} GB guard. Raise --limit-gb once you know why.`)
  process.exit(1)
}
say(`${(bytes / 1024 ** 3).toFixed(1)} GB to mirror (excluding the bind mount and the live database)`)

const at = Date.now()
const snapshot = snapshotName(at)
const stageDir = 'companai-backup-stage'
const stageDb = `${stageDir}/${snapshot.replace(/\.zst$/, '')}`

if (DRY) {
  say(`would snapshot the database to ${snapshot} and mirror ${REMOTE_DATA}`)
  process.exit(0)
}

// 1. A consistent database snapshot, made by SQLite rather than by the filesystem, then compressed on the box so
//    only the compressed bytes cross the network.
say('asking the box for a consistent database snapshot')
// Sent base64 and run from stdin rather than through `node -e`: the script crosses a shell and an ssh command line,
// and both get a say about backslashes before node ever sees it.
const vacuum = `
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(${JSON.stringify(join(REMOTE_DATA, 'companai.sqlite'))}, { readOnly: true })
db.exec(${JSON.stringify(`VACUUM INTO '${stageDb}'`)})
db.close()
`
const b64 = Buffer.from(vacuum, 'utf8').toString('base64')
try {
  ssh(`set -e; mkdir -p ${stageDir}; rm -f ${stageDir}/companai-*.sqlite*; echo ${b64} | base64 -d | node -; zstd -q -10 --rm -o ${stageDb}.zst ${stageDb}`)
} catch (e) {
  console.error('!! could not snapshot the database:', e.stderr?.toString() ?? e.message)
  process.exit(1)
}

say(`pulling ${snapshot}`)
execFileSync('rsync', ['-a', '--partial', `${REMOTE}:${stageDb}.zst`, join(DEST, 'db', snapshot)], { stdio: 'inherit' })
ssh(`rm -rf ${stageDir}`)

// 2. Everything else, as a mirror. Shards are append-only, so --delete only removes what the company removed.
//
// A source file the puller cannot read is not a reason to throw away the run. The box owns its data as the
// `companai` user and some of it is not group-readable, while `sudo -n` there is refused — so rsync exits 23
// ("partial transfer due to error") on a mirror that is otherwise complete and current. Treated as fatal, that
// left 11 GB on disk and no record that a backup had happened at all, which is the failure mode this whole
// script exists to prevent. So 23 and 24 are counted and named, and everything else still fails the run.
say(`mirroring ${REMOTE_DATA}`)
const mirror = spawnSync('rsync', ['-a', '--delete', '--partial', ...excludeArgs, `${REMOTE}:${REMOTE_DATA}/`, join(DEST, 'data') + '/'], { encoding: 'utf8' })
const unreadable = (mirror.stderr ?? '').split('\n').filter(l => /failed to open|Permission denied/.test(l))
if (mirror.status !== 0 && mirror.status !== 23 && mirror.status !== 24) {
  console.error(`!! the mirror failed (rsync exit ${mirror.status})`)
  console.error(mirror.stderr ?? '')
  process.exit(1)
}
if (unreadable.length) {
  console.error(`!! ${unreadable.length} file(s) on the box could not be read and are NOT in this backup:`)
  for (const line of unreadable.slice(0, 10)) console.error(`   ${line.trim()}`)
  if (unreadable.length > 10) console.error(`   ... and ${unreadable.length - 10} more (full list in ${join(DEST, 'unreadable.txt')})`)
  writeFileSync(join(DEST, 'unreadable.txt'), unreadable.join('\n') + '\n')
}

// 3. Age out old snapshots, never the last one.
const doomed = expireSnapshots(readdirSync(join(DEST, 'db')), KEEP)
for (const name of doomed) rmSync(join(DEST, 'db', name))
if (doomed.length) say(`removed ${doomed.length} snapshot(s) past the last ${KEEP}`)

const size = statSync(join(DEST, 'db', snapshot)).size
writeFileSync(STATE, JSON.stringify({ at, remote: REMOTE, snapshot, snapshot_bytes: size, mirrored_bytes: bytes, keep: KEEP, unreadable: unreadable.length }, null, 2) + '\n')
say(`done: ${snapshot} (${(size / 1024 ** 2).toFixed(0)} MB) and a mirror in ${join(DEST, 'data')}`)

if (!existsSync(join(DEST, 'data', 'traces'))) console.error('!! the mirror has no traces/ directory — check --remote-data')
