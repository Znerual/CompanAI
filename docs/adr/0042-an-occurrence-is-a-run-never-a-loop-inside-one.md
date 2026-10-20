# An occurrence is a run, never a loop inside one

A process that repeats itself declares a `Timetable`, and every time it is due the engine starts a new run of it: an `Occurrence`. A run never loops a stage to repeat it. Inside a run, the only timed thing is a `Hold`, which delays a stage's first Attempt and repeats nothing. The engine owns Timetables itself. It keeps the next due time of each one in the store and arms it with the harness `timer` service, and recovery re-arms it on a ready boot.

A looping stage in one long-lived run was the obvious alternative, and it breaks everything that assumes a run ends. Attempts would pile up forever under one stage, so a `Rework cap` would count across days. A `Continuation gap` could never be reported. A `Reward` would be about an Attempt with no end, and a `Usage cap` would bound the whole life of the process rather than one day of it. With one run per Occurrence, every one of those keeps its meaning.

Two rules follow from making each Occurrence a run. First, an Occurrence that comes due while the previous one of the same Timetable is still open is skipped and recorded, never started beside it. Two runs of the same work on one project contend for the same personas and the same Endpoint, and the second one learns nothing the first has not finished finding out. Second, a company that was down catches up at most one missed Occurrence per Timetable, within a grace of half its period. After a week's outage, replaying the backlog would start seven runs of yesterday's question.

The harness has two scheduling primitives and neither one fits. The `timer` service is memory only. `dsh-schedule` is durable, but it is bound to one agent session: it wakes a model turn rather than the engine, it fires only once that session is live again, and it has no rule for a time of day or a weekday. Adding a durable scheduler service to the harness fork would make the fork carry more that upstream lacks (ADR 0040) for a single consumer. If a second plugin ever needs one, the engine's scheduler can move into the fork then.

## Consequences

- A process with a Timetable must set `auto_execute: true` or it fails to load, because scheduled work that waits for a click is not scheduled.
- `auto_execute` no longer implies background Priority for an Occurrence. A project process's Occurrence is foreground, and a company process's Occurrence is background.
- Times are read in the `Company time zone`, never in the clock the machine keeps.
- Memory review and the `Dream cycle` move onto Timetables, each entry with a `Due check` and an idle-only start. A closed stage that leaves a settled `Search tree` now only marks a dream as due, and one nightly Occurrence dreams over everything marked. Reflection stays a direct answer to a gate, because its context is that gate.
