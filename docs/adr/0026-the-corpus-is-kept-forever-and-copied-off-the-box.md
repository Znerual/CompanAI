# Nothing in the corpus is ever deleted on a clock, and a copy of it lives off the box

Two decisions taken together, because they are the same decision seen from either end: what the company is allowed to
throw away, and what happens when the machine holding it fails.

Retention is off. `pruneTraces` stays, and the `traces.prune` operation stays, but neither has a default window any
more. The API used to fill in 90 days for unjudged traffic and 7 for background work, which meant that an
administrator typing `traces.prune` with no arguments deleted every background Trace older than a week — on the
always-on box that is most of the corpus — without having chosen a single number. A prune that names no window now
returns `no_policy` and deletes nothing, and a prune that names one window prunes only that kind and leaves the other
alone. The mechanism is kept because the day will come when something has to go; what is removed is the possibility
of it happening by accident, which is the only way it was ever going to happen first.

This is a change of mind about what the corpus is. Retention was written when a Trace was traffic, and traffic ages
out. A Trace is now the input to a training run that does not exist yet, and 0 Attempts have been judged by a person,
so "unjudged for 7 days" describes nearly all of it rather than the dregs. Deleting is the one operation here that
cannot be undone, and the corpus is not large: 3119 Traces occupy 9.8 MB of shards. There is nothing to reclaim that
is worth the risk of reclaiming it.

The backup exists because the box has no copy of anything. `/var/lib/companai` is on a single NVMe behind LUKS and
LVM, on ext4, with no RAID and no snapshot-capable filesystem; `systemctl list-timers` has nineteen entries and not
one of them is a backup. `deploy/systemd/README.md` described the backup as a manual rsync, and ADR 0024 already
noted in passing that no timer was installed. The only copies of the database that exist on that machine are a stale
manual one in `~/companai-state-stage` and two scratch copies inside a project directory, all three on the same disk.

It is a pull from the laptop, not a push from the box, and that is forced rather than preferred. The box's
`~/.ssh` holds an `authorized_keys` and nothing else — no private key, no `known_hosts` — and the `companai` service
account has no `.ssh` at all. The box has never connected outward and giving it the ability to would mean putting a
key for the laptop on the machine that is exposed to the tailnet. So the laptop pulls, weekly, and tolerates a box it
cannot reach: a timer firing while the lid is shut is the normal case and exits zero. What makes that safe rather
than merely quiet is `--check`, which reads the recorded time of the last successful run and exits non-zero past ten
days. A backup that silently never runs is the same thing as no backup, and the check is the part that makes the
difference visible.

The database is never copied as a file, and this is the part worth reading twice. While auditing this box we rsync'd
the live `companai.sqlite` while the service was committing, and got a file that read cleanly for thousands of rows
before failing with `database disk image is malformed` — `btreeInitPage() returns error code 11` across several
pages, and index damage in `traces`, `stage_runs`, `jobs`, `ledger` and `proposals` that a shallow read never
reached. We spent a round of investigation treating that as damage to the company's data before proving the live
database was, and is, `ok`. A hot copy of a live SQLite is not a backup, it is a file that will disappoint you later.
`VACUUM INTO` asks SQLite for a consistent snapshot, costs one rewrite of a 283 MB file, and is the only method used
here.

The rest of the data directory travels as a mirror, and the database as dated snapshots, eight of them. The asymmetry
is deliberate: the shards are append-only, so `rsync --delete` can only remove what the company removed, while a
mirrored database propagates a corruption into the only copy on the very next run. Eight weekly snapshots exist so
that a problem noticed weeks after it happened is still recoverable — which is exactly the shape of the one real
data loss we found, 310 trace pointer rows that went missing two days before anybody looked.

Everything under the data directory is copied except the 382 GB dataset the box bind-mounts inside `Drone Detection`,
which is input rather than company data. It is excluded by path, and then a size guard refuses the whole run if what
remains has grown past 40 GB — because a path exclusion is defeated by a rename and a size guard is not.

The copy is unredacted, and that is accepted rather than overlooked. Redaction happens at export (ADR 0014), not at
write, so the shards and the database hold whatever the company put in its prompts, including anything the export's
`bearer-token` or `api-key-assignment` rules would have caught. Backing up therefore widens where that data lives
from one machine to two. Both are the same person's machines, the box is not encrypted at rest beyond its LUKS
volume, and a second copy of everything is the point of the exercise — but it is a consequence of the decision and is
written down here rather than discovered later.
