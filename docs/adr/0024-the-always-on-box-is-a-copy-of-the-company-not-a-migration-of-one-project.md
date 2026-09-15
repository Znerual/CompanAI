# The always-on box takes a copy of the whole company, because a project is not a thing this company can hand over on its own

Moving the `Drone Detection` project to the always-on box was asked for as a transfer of one project, and it is done
as a copy of everything in `dsh_home/companai` — the SQLite database, all three project folders, the trace shards and
the whole ledger — landing on the box's `dataDir` and replacing what was there. The box becomes a copy of the
development machine's company as of the moment it was taken, and the development machine stays the original. The
only edit made to the copy is the `root_dir` on each row in `projects`, which is an absolute path and would otherwise
point at a directory that exists on one machine and not the other.

The alternative was a real one and was examined rather than waved away. Most of a project's rows can be selected:
`runs`, `artefacts`, `ledger` and the rest carry a `project_id`, so `Drone Detection`'s 45 runs, 230 artefacts and
8433 ledger rows can each be named exactly. Two things stopped it. There is nothing in the API that exports or
imports a project, so a selective migration is a tool to be written, tested and then used once, and a half-correct
one is discovered as a project with a hole in it months later. And `traces` does not carry the project at all — every
row of the RL capture has a null `project_id` — so the one table a selective export could not split is the table
whose value is that it is complete. The ledger already shows what partial bookkeeping looks like: 326 rows against
`funding-acquisition`, a project with no row in `projects` at all.

What made the copy cheap was specific to this moment and should not be read as a general licence. The box's database
was 1.2 MB with an empty `projects/` directory: there was no work there to lose, which is why overwriting it outright
was acceptable and why no backup was taken first. `deploy/systemd/README.md` documents the backup as a manual
`rsync` and there is no timer installed, so nothing was protecting that state on its own. The next time this is done
the box will hold work, and the same decision would then be destructive rather than free.

The consequences are worth writing down because they are the price. There are now two companies with the same
project ids, the same run ids and the same decisions, and nothing reconciles them: the copy is one-way and untracked,
so they drift from the moment the box starts answering. Anything created on the development machine after the copy is
invisible to the box, and anything the box does is invisible here, including Spend — the same run id can book
different tokens in two ledgers. Making the box authoritative later is not a merge but another choice of which copy
to keep. And `root_dir` being an absolute path means every copy in either direction needs the same edit, so a machine
that is not at the same path is a machine whose projects silently point nowhere.

A note added after the fact, because one of the two reasons above stopped being true the day it was written. `traces`
carried no `project_id` not because a Trace cannot belong to a project but because capture wrote the attribution's
raw field instead of resolving it the way the ledger does; every one of those rows could be placed from its run or
its persona. That is fixed, and the old rows have been backfilled — all 337 of them, every one to `Drone Detection`, none left
unplaceable — so a selective export is now possible where it was not. The decision stands as taken: the copy had
already been chosen, the box was empty, and nothing about it is worth undoing. But the next person weighing the same
question should weigh it against a `traces` table that can be split, and should not read the paragraph above as
saying otherwise.

The second reason has not changed and is the one that still carries the decision. There is nothing in the API that
exports or imports a project, so a selective migration remains a tool to be written, tested and used once. A
`project_id` that can now be selected on is what such a tool would need, not the tool itself.
