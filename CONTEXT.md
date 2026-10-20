# CompanAI

A process-native AI company OS: personas staffed on roles run defined processes, decide at gates, and meet, all inside one DeepSeek Harness plugin. This file is the glossary for the language the code and the console use. It holds no implementation detail.

## Language

### Model routing

**Endpoint**:
A named, reachable place a model can be called: one base URL, one credential, and the models served there. Two LM Studio machines are two Endpoints, not one.
_Avoid_: Backend, server, provider URL, instance

**Provider kind**:
The API dialect an Endpoint speaks (for example OpenAI-compatible chat completions). It says how to call, never where.
_Avoid_: Backend type, API type

**Tier**:
A named model size personas are staffed on, ordered small to large. A persona's Tier is a statement about how much capability its work needs, not about which machine answers.
_Avoid_: Size, level, model class

**Candidate**:
One `Endpoint` plus one model name, listed in a Tier. A Tier holds Candidates in the order they should be tried.
_Avoid_: Fallback, alternative, route

**Precedence**:
The order in which a Tier's Candidates are tried. First healthy Candidate wins. Nothing to do with `Priority`, which says which work waits for which.
_Avoid_: Ranking, weight

**Enabled**:
Whether an Endpoint may serve inference at all. A disabled Endpoint is skipped in every Tier without being removed from any.
_Avoid_: Active, on, available

**Free Endpoint**:
An Endpoint whose tokens cost nothing, because it runs on hardware the company already owns. It produces `Usage` and no `Spend`, so a `Spend cap` never stops it, and nothing else stops it either: what rations it is its `Allowance`, a throttle on contended hardware, and a `Usage cap` only where somebody asked for one. Free says something about money and nothing about size: what one of its answers may be long is read off the model, exactly as it is everywhere else.
_Avoid_: Local provider, self-hosted

**Down**:
An Endpoint that has failed in a way a retry cannot fix: refused connection, unresolvable host, a server error, or a missing credential. A slow answer is not Down; a local model may think for minutes before its first token.
_Avoid_: Offline, unhealthy, unreachable

**Failover**:
Moving a turn to the next Candidate in its Tier after the current one is found Down. A turn restarts on the new Candidate; nothing is carried over from the failed attempt.
_Avoid_: Retry, fallback, degrade

**Probe**:
A cheap call to a Down Endpoint's model list, made to find out whether it has come back. Probes go only to Endpoints believed Down.
_Avoid_: Health check, ping, heartbeat

**Endpoint schedule**:
When an `Endpoint` may be used and how hard, as an ordered list of `Windows`. An Endpoint with no schedule is unrestricted, which is what every Endpoint is until someone writes one.
_Avoid_: Rate limit, quota, plan

**Window**:
One rule in an `Endpoint schedule`: the days and the time range it covers, and the `Allowance` that applies while it is in force. The first Window matching the current time wins, and a Window may run past midnight. A Window is decided when a turn is admitted: a turn already running keeps the Window that let it in, and its tokens are booked there.
_Avoid_: Slot, period, shift

**Allowance**:
What a `Window` permits: a token rate per minute, a token total for this occurrence of the Window, and how many turns may run at once — or that the Endpoint is closed for the Window's duration. Reaching the rate makes a turn wait; spending the total, or a closed Window, makes a turn move to the next `Candidate`. An Allowance is not `Spend`: a `Free Endpoint` costs nothing and is exactly the kind that needs one, because what an Allowance rations is contended hardware rather than money.
_Avoid_: Quota, budget, cap

**Exhausted**:
An `Endpoint` that has spent its `Window`'s token total, or whose Window is closed. Unlike `Down` it is working normally, so it is never probed and it recovers on the clock rather than on a successful call.
_Avoid_: Throttled, blocked, capped

**Direct call**:
A model call the company makes itself, outside any agent session: a facilitator decision, a summary, a JSON extraction, an `Explanation`. It names a `Tier` rather than one model and walks that Tier's Candidates like a turn does, but it is not a turn — it has no tools, no session, and nothing to resume, so the failure modes it must survive are its own (ADR 0027).
_Avoid_: Utility call, one-shot call, helper call

## Tools

**Harness tool**:
A tool the harness owns and every agent everywhere shares, named but never defined by this company: `read`, `bash`, `web_search`, `skill` and the rest. A turn is given a subset of them by name, and a name nothing provides is dropped in silence.
_Avoid_: Global tool, builtin, native tool

**Scoped tool**:
A `companai_*` tool this company defines and hands to one turn, built for that turn and gone when it ends. One name may carry several definitions — what `companai_read_artefact` says and takes is not the same in a step, a meeting and a jury — because the wording that helps a persona is the wording of the place it is standing in.
_Avoid_: Custom tool, local tool, company tool

**Tool set**:
A named bundle of `Scoped tools` a process, stage or step asks for by name. It is a statement about the kind of work, not about the persona: `topology` is asked for by the stage that staffs a team, whoever is staffing it.
_Avoid_: Tool group, bundle, toolkit, permission set

**Core tool set**:
The `Scoped tools` every step gets without asking: publishing an artefact, reading one, asking for a bigger model, and reporting a result. Everything else a step sees, it either declared or earned by its situation.
_Avoid_: Base tools, default tools, standard tools

**Tool surface**:
Every tool one turn can actually call: its `Harness tools`, its `Core tool set`, the `Tool sets` it declared, and the tools its situation granted it. What a role declares is the floor of its surface, never the ceiling of it.
_Avoid_: Tool list, allowlist, available tools, tool context

**Situational tool**:
A `Scoped tool` granted by the state of the run rather than by a declaration: a workspace tool where there is a project, `companai_decide_write` where the actor may approve writes, a messaging tool where there is somebody to message. A situational tool is absent, not refused — a turn is never told about a tool it cannot call.
_Avoid_: Conditional tool, gated tool, dynamic tool

## Gates

**Gate**:
The point where a stage's work is judged and the run is told to go on, rework or stop. A Gate holds two separate things: what must be true before it can be proposed (`Requirement`), and who judges the evidence once it is (a jury, a `Final authority`, or a person). Nothing about a Gate makes a run wait on a person except `decided_by: human`.
_Avoid_: Approval step, checkpoint, sign-off

**Requirement**:
A fact about the world that the company can verify for itself before a Gate is proposed — an artefact exists, knowledge is retrievable, a workspace is laid out, a repository has commits. A Requirement is never a judgement and never a person's word: what a person thinks belongs to the Gate decision, and what a person knows enters as an `Artefact` they supply. An unsatisfied Requirement means the company has not produced its own evidence yet, so the stage reworks; it never parks the run waiting for someone.
_Avoid_: Precondition, checklist item, sign-off, manual check

**Artefact type**:
What an artefact *is* — a legal clearance, a feasibility memo — as opposed to the format it is written in. A `Requirement` names the type it needs and a step declares the types it publishes, so a process that asks for something nothing produces fails when it loads rather than stalling a run later.
_Avoid_: Artefact kind, category, tag

**Allowance debt**:
The rate bucket of an `Endpoint` after a request used more than it reserved. It is repaid by refilling at the rate, and it never outlives the hour it was incurred in: on the hour the bucket is full again. Pacing is what an Endpoint owes over an hour, not a spike repaid forever — debt that outlasts its hour is an outage, not an Allowance.
_Avoid_: Rate limit, quota, throttle backlog

**Salvage note**:
What a stage learned before it stopped, published as an artefact under that stage: which steps finished and what they published, which did not and why, and — for a fan-out — who answered. A `Gate` and the stage's next attempt read it with the rest of the work. It is never the work itself: a stage that publishes only a Salvage note produced nothing.
_Avoid_: Error report, partial result, failure summary

**Deliverable**:
What a stage owes, across every version of it: its `Artefact type` where it has one, its title otherwise. A rework republishes the same Deliverable rather than producing a new one, which is what lets a gate say "this one is done and that one is not". A rework that invents a new title for the same thing has produced something nobody can freeze and nobody can compare with what was refused.
_Avoid_: Output, document, file, artefact

**Frozen**:
A `Deliverable` every juror accepted, whatever their vote was. It is not shown to that gate again, the next rework is told not to touch it, and publishing under its key is refused — under the key however it is spelled, and under the key with a suffix that only says "again" (`-rework`, `-v2`): a renamed copy of an accepted Deliverable is the accepted Deliverable, and does not replace it. Freezing is one-way inside a stage, which is why it takes every juror rather than most of them — and why silence from an abstaining juror does not hold a Deliverable open.
_Avoid_: Approved, locked, signed off, final

**Stalled rework**:
Two blocks in a row on the deliverables still in question — same keys, same content hashes. `Frozen` ones are left out of the comparison: they are not what the rework was asked to change, and counting them would let an untouched rework of the open ones look like progress. It is the one case where blocking again cannot help, so the run fails to a person instead of reworking. A rework that changed anything is not stalled, however small the change and however many blocks came before it.
_Avoid_: Retry limit, loop breaker

**Rework cap**:
How often a Gate may send a stage back before the run stops and asks a person, with the jury's whole last verdict. It is the bound the `Stalled rework` check is not: that one sees a rework that changed nothing, this one sees a stage that changes a date every round and never converges. A stage the jury and its author cannot settle in three rounds is not going to be settled in a fourth on its own.
_Avoid_: Retry limit, max attempts

**Majority**:
How a jury decides: the Gate is approved when more than half of the jurors who judged its substance approved, blocked when they did not, rejected when more than half rejected. A form reviewer's vote is feedback the rework reads, never part of the count. Under "any block blocks" a stage needs every reader to find nothing, and three readers of a dense document almost never do.
_Avoid_: Unanimity, veto, consensus

**Author exclusion**:
Whoever did the work of a stage does not sit on the jury that judges it: the jury is drawn from the Gate's reviewers minus the actors of the judged attempt's steps. Where nobody would be left to judge substance, management judges in the owner's place.
_Avoid_: Self-review, conflict of interest check

**Continuation gap**:
A run that reached the last stage of its process without that stage declaring `ends_line`. The work is approved and the run completes; what is missing is a statement that the line of work is finished, so it is reported rather than passing quietly. A stage that genuinely ends a line says so and leaves no gap.
_Avoid_: Dangling run, incomplete process, dead end

**Unrecoverable gate**:
A Gate whose outcome cannot be undone, marked `decided_by: human`. It is the one place the company may not decide in a person's absence: when the `Grace` passes with nobody there it is decided on the safe side — blocked, recorded as decided by policy — rather than approved or left open. Says nothing about seniority, which is what `risk` says.
_Avoid_: Critical gate, high-risk gate, blocking gate

## Metering

**Usage**:
The tokens a provider reported for one model response — input, output, cache read, cache write — booked to the project that asked for the work, the `Endpoint` that served it and the model that answered. A response with no project behind it is Unattributed, never hidden.
_Avoid_: Consumption, traffic, load

**Spend**:
The list-price cost of `Usage`. A `Free Endpoint` produces Usage and no Spend, so Spend answers what the month costs and Usage answers what the company actually asked models to do.
_Avoid_: Cost, budget, burn

**Usage cap**:
The tokens one run may spend before it stops — every turn that carries the run, including workers, jury votes and gate assessments, counted as `Usage` is counted. Zero means unlimited, as it does in an `Allowance`, and that is what a run gets unless somebody gives it a cap of its own: a bound on work the company owns the hardware for is something a person asks for, never something a run inherits. A `Spend cap` and a Usage cap bound the same run for different reasons and neither replaces the other: Spend answers what the month costs, Usage answers what one piece of work was allowed to ask of the hardware.
_Avoid_: Token budget, quota, limit

**Stage split**:
A share of a run's `Usage cap` reserved for one stage. A run need not have any: without a split, a stage draws on whatever the run has left. A stage that spends its split stops even though the run has tokens elsewhere, because a split that could borrow would never bind before the cap it belongs to.
_Avoid_: Stage budget, allocation, sub-cap

**Out of tokens**:
Where a run waits when the `Usage cap` it was given, or the `Stage split` in force, is spent. A run nobody capped never arrives here. The turn that hit it is given a `Wrap-up` first, so the stage stops with its work published rather than with a step half-done, and the run then waits for a raise — the company's own bounded one, or a person's. It is not where a run waits when it runs out of money: that is the `Spend` cap, and telling them apart is what keeps a raise from adding dollars to a run that never lacked them.
_Avoid_: Blocked, exhausted, over budget

**Answer ceiling**:
How many tokens one turn may write. A turn that reaches it is cut off mid-sentence and publishes nothing. It is the model's own maximum, as the `Endpoint` serving it reports that model, and nobody staffs it: a company default applies only where an Endpoint reports no maximum at all. A persona that comes within reach of it is told so before the next answer, and may `Raise` it once it knows the work needs it. The ceiling bounds one answer; what bounds the work is the `Usage cap`.
_Avoid_: Max tokens, context limit, output cap, answer length

**Raise**:
A persona lifting its own `Answer ceiling`, up to a bounded multiple of what it started the turn with and never past what its model can write. The new ceiling applies from its very next answer and lasts as long as that turn. It is only ever offered where the `Endpoint` reports no maximum of its own: where one is reported, the persona already writes at the model's ceiling and writes its work in several shorter artefacts instead.
_Avoid_: Bump, extend, override

**Wrap-up**:
What a turn is told when its tools are closed early — the context is nearly full, or the wall clock nearly spent. The research tools go; publishing and reporting stay. It is why a long step ends in an artefact with open questions rather than in a refused request or a cancelled turn. It is the move after `Compaction`, not instead of it: a turn is shortened first and ended only when there is nothing left to shorten.
_Avoid_: Cutoff, deadline, abort

**Compaction**:
Shortening a turn's history so the turn can carry on. A turn resends everything it has said and been told, every time, so a long step grows its own request until the `Endpoint` refuses it; a pass of Compaction replaces the oldest tool results with `Stub`s and the step goes on with room it did not have. It is about surviving, where a `Wrap-up` is about ending, and a pass that frees too little asks for the Wrap-up itself. Nothing a persona wrote is ever compacted — what a persona wrote is what the company keeps `Trace`s to learn from.
_Avoid_: Compression, truncation, pruning, summarization

**Elision**:
One tool result taken out of a turn's history by `Compaction` and replaced by its `Stub`. The result itself is not deleted: it stays where it was written, which is what `Rehydration` reads and what the console keeps showing a person.
_Avoid_: Drop, trim, cut

**Stub**:
What stands where an elided tool result stood: which tool produced it, how long it was, the `Ref` it can be read back by, and — where one was worth asking for — two sentences saying what was in it. A Stub is never elided again; there is nothing left in it to take.
_Avoid_: Placeholder, marker, summary

**Ref**:
The name an elided tool result keeps, derived from the result itself rather than from where it stood. Two results that are the same text have the same Ref, and a result's Ref never changes because something ahead of it was elided.
_Avoid_: Id, handle, pointer, index

**Pin**:
A persona saying that one tool result must not be elided for the rest of its turn. It may pin at any time, including before anything has been elided, because only the persona knows that the specification it read in its first step is the thing it is still writing against in its ninth.
_Avoid_: Keep, lock, protect

**Rehydration**:
A persona reading part of an elided tool result back. It gets a slice — around a phrase it names, or from an offset it gives — never the whole result, because the whole result is what had to go, and only a few times per turn. A turn that has elided nothing is not offered it at all.
_Avoid_: Restore, expand, uncompact, recall

**Bucket**:
One slice of the time axis Usage is summed over — an hour, a day or a week — aligned to the reader's own calendar, not to UTC.
_Avoid_: Interval, window, period

## Retrieval

**Embedding mode**:
Where embeddings are computed: in this process, on an OpenAI-compatible server, or not at all (lexical scoring). Embeddings are not served by an Endpoint, and the two are configured separately on purpose.
_Avoid_: Embedding provider, embedding backend

## Meetings

**Pre-read**:
What one `Participant` prepares for a meeting: its position, the evidence behind it, the risks it sees and its ask. One artefact per participant per meeting, revised in place rather than republished, so the deck, the colleagues and the messages keep citing the same id from the first day of preparation to the meeting itself.
_Avoid_: Brief, briefing, position paper

**Revision**:
One in-place rewrite of a `Pre-read`. The whole text is replaced, never patched, and what the previous version said is in the events. A Pre-read's revision number says how often preparation actually changed its mind.
_Avoid_: Version, update, draft

**Opening**:
The first round of a live meeting, run on the agenda itself: the facilitator puts the agenda to the room the moment the meeting starts, and the participants answer it with the one point their `Pre-read` turns on. It happens once per conversation — a meeting that is restarted or reopened is continued, not opened again.
_Avoid_: Kickoff, intro round, first message

**Preparation window**:
The time between scheduling a meeting and its start, minus the margin the last revisions and the deck need. A meeting with no date has no window: it prepares once, now.
_Avoid_: Lead time, runway

**Prep round**:
One pass through the `Preparation window`: every participant that has not `Converged` takes one short turn — it reads what colleagues revised and what arrived in its messages, revises its `Pre-read`, and may hand real work to a worker. Rounds are spread across the window, and a restart resumes at the next one.
_Avoid_: Iteration, cycle, pass

**Converged**:
A participant that has said, often enough in a row, that a round added nothing to its `Pre-read`. It rests in the following rounds until a colleague writes to it. When everybody has converged, preparation is finished before the window is, and the human's inbox says the meeting is ready.
_Avoid_: Done, finished, idle

**Participant**:
Someone who prepares a `Pre-read` and attends the meeting. Participants take the floor, answer the facilitator and hear each other.
_Avoid_: Attendee, member

**Contributor**:
A role on call for a meeting it does not attend. A contributor writes no `Pre-read` and is never given the floor; it answers the messages participants send it while they prepare. Attendance is the only difference between a Contributor and a `Participant`.
_Avoid_: Guest, observer, advisor

**Preparation budget**:
What bounds a `Preparation window`: the window itself, a `Spend` ceiling per meeting, and a ceiling on turns. A `Free Endpoint` produces no Spend, so on a local company the turn ceiling is the bound that bites — the meeting-shaped answer to the question a `Usage cap` answers for a run, and one of the two should eventually absorb the other. An exhausted budget stops the next round and keeps everything already prepared; it never fails a meeting.
_Avoid_: Cap, quota, limit

## Collaboration

**Topology**:
Who may write to whom on a project: the set of `Channels` and the actors in them. A persona reaches a colleague only through a Channel they share; there is no direct line outside one.
_Avoid_: Org chart, network, graph, routing table

**Channel**:
One named place inside a `Topology` where a fixed set of actors talk. A `Message` always belongs to exactly one Channel, whether it is addressed to everybody there or to one colleague.
_Avoid_: Room, thread, group, chat

**Message**:
One thing an actor says to a `Channel`: information, a finding, a request, an answer, or a handoff. A request or a handoff addressed to a persona is one the persona owes a reply to; an answer carries the message it replies to. The human writes and reads Messages like any other actor.
_Avoid_: Note, comment, post, chat line, notification

## Scheduling

**Busy**:
A persona inside a step. One persona does one thing at a time, so a colleague who writes to a Busy persona is told so and carries on instead of waiting; the message is answered when the step ends. A persona merely answering a message is working, not Busy.
_Avoid_: Locked, occupied, blocked

**Turn wait**:
How long a turn queued behind other work of the same persona before it could start. It is the price of one persona doing one thing at a time, and it is the number that says whether a persona is a bottleneck.
_Avoid_: Lock time, delay, latency

**Endpoint queue**:
How long a turn waited for its `Endpoint` to admit it, once its persona was free. Two machines are two queues, because they are two Endpoints. A turn held back by an `Allowance` is waiting in this queue too — there is one queue per Endpoint, whatever the reason for the wait.
_Avoid_: Backlog, pool wait, throttle

**Priority**:
Which work yields to which: `foreground` is what a project asked for, `background` is what the company runs on itself (reflection, memory review, a change process) and a meeting with no date. A background turn takes the back of the `Endpoint queue` and is admitted only when no foreground turn is waiting, until the `Background floor`. A worker carries the Priority of whatever spawned it.
_Avoid_: Importance, urgency, class

**Background floor**:
How long a background turn may be held back before it is admitted ahead of foreground work anyway. Without it the company would never learn on a busy day: reflection and memory review would yield forever.
_Avoid_: Timeout, starvation guard, ageing

**Drain cap**:
How many messages a persona inside a stage may answer in one `Gap`. What it holds back is parked: scheduled again at the next Gap, or when the stage ends. Nothing is dropped: the held-back messages are parked messages until then.
_Avoid_: Throttle, rate limit, quota

**Gap**:
The pause between two groups of steps, where a persona in a stage answers its colleagues. A persona answers a bounded number of messages per Gap; the rest wait for the next one and are parked messages either way.
_Avoid_: Slot, window, break

**Parked message**:
A message to a persona that its `Drain cap` held back, waiting for the next `Gap` or for the stage to end. It belongs to the step, and no human ever reads it: the human's `Inbox` is a different thing.
_Avoid_: Step inbox, queued message, backlog

## Autonomy

**Goal**:
What a project must achieve, in the project's own words. A project with a Goal is one the company drives itself: whenever nothing is running there, management picks the next process from what the Goal still needs. Clearing it parks the project without deleting anything.
_Avoid_: Objective, target, mission

**Grace**:
How long a gate may stay open before the company decides it itself. It starts when the jury last touched the gate, not when the stage finished, so a jury that is still voting is never cut short.
_Avoid_: Timeout, deadline, SLA

**Final authority**:
The role that decides a gate the jury left open, when there is no human to ask. It reads the same management card, artefacts and votes the human would have read, and may approve, block for rework, or reject — a block is an instruction, not a stop.
_Avoid_: Override, veto, tie-breaker

**Unstick**:
What the company does to its own runs rather than waiting: a failed run is resumed, and a run that spent its `Spend` cap or its `Usage cap` gets one raise of whichever it spent — or a plain resume, where the cap that stopped it has since been cleared and there is nothing left to raise. Both are bounded and counted on the run, so a crash loop costs a few attempts instead of a night.
_Avoid_: Retry, heal, recover

**Drain**:
The company stops taking new work and waits, for a bounded time, for what is running to finish. It is asked for before a deploy, never in answer to a stop signal. A stop that follows a drain that finished is a planned stop and counts as a crash of nothing; a drain whose wait ran out has `Deploy park`ed what was still running.
_Avoid_: Graceful shutdown, quiesce

**Deploy park**:
A run set aside because a `Drain` ran out of time while one of its stages was still running. It is put back to work by the boot after the deploy, without anyone deciding anything about it, and it is not a crash: nothing failed, the company chose to stop. A run a person interrupted is not a Deploy park and stays where that person left it. Not to be confused with a `Parked message`, which is a persona's message waiting for its next `Gap`.
_Avoid_: Paused run, interrupted run, drained run

**Boot failure**:
A start of the company that never became ready: it died while its plugins were activating, before any work it had picked up could run. The stop that ends a Boot failure counts against no run, because the work in flight was already interrupted by whatever stopped the boot before, and that one was counted. Recovery starts no stage until a boot has been up long enough to be ready, so a Boot failure spends nothing.
_Avoid_: Crash loop, restart storm, failed start

## Timetables

**Timetable**:
When a process starts itself: one or more entries, each repeating on the calendar, repeating at a fixed interval, or due once at a date. A Timetable is written into the process definition and changes only with a new version of it; what changes at runtime is where it is armed. A company process's Timetable is armed for the company as soon as it loads; a project process's Timetable fires only for the projects it has been armed for, and pausing it there stops nothing already running. A process with a Timetable executes without a click, because scheduled work that waits for somebody to press start is not scheduled.
_Avoid_: Schedule, cron job, trigger, recurrence

**Occurrence**:
One moment a `Timetable` says a run is due, and the run it started. Every Occurrence is a run of its own, with its own `Attempt`s, `Gate`s and `Usage cap`, and it ends like any run — a process never loops inside one run to repeat itself. An Occurrence knows when it was due, how many came before it and which run was the last one, so its work can say what changed since then. A one-off Occurrence — this process, in four hours — can be booked without touching any Timetable.
_Avoid_: Firing, tick, instance, execution

**Skipped occurrence**:
An `Occurrence` that started no run, recorded with its reason: the previous Occurrence of the same Timetable was still open, the company was down past the moment it could still catch up, its `Due check` found nothing to do, or it waited for an idle company until the next one was due. A company that comes back after a week starts at most one missed Occurrence, never the week, and a one-off Occurrence missed by more than a day reaches a person, because it never comes again. Several skipped in a row reach a person, because a Timetable that skips silently every day is one nobody knows has stopped — except when the reason is that nothing was due, which is a Timetable working as written.
_Avoid_: Missed run, dropped job

**Due check**:
What a `Timetable` entry asks before its `Occurrence` starts a run: whether there is anything for the run to do — memories grown many or stale, `Search tree`s settled since the last `Dream cycle`. It is a fact the company checks for itself, like a `Requirement`, and a false answer is a `Skipped occurrence`, never a failure. The clock says when the company looks; the Due check says whether it works. Some entries also wait for an idle company and run one Occurrence per project.
_Avoid_: Condition, guard, filter, precondition

**Hold**:
The earliest moment a stage may start inside a run: some time after the previous stage's gate approved, not before a date, or at the next matching calendar time. The run is held before the stage, which needs nobody, so a Hold is never an `Inbox` entry; a person may release it early. A Hold applies to a stage's first `Attempt` only — a rework is not held again.
_Avoid_: Park, wait, delay, sleep

**Company time zone**:
The zone every `Timetable` and `Hold` reads its dates and times in, unless an entry names a zone of its own. "09:00" means nine in the morning where the company is, through every change of daylight saving time, whatever clock the machine running it keeps.
_Avoid_: Server time, local time, UTC

## Library

**Index**:
The catalogue of what the company already has — code, publications, datasets, documents, notes — surveyed from the roots a Leitprojekt names and searchable by text and by meaning. It records where a thing is and what it is about; it never holds the thing itself.
_Avoid_: Library, catalogue as a console name, knowledge base

**Guideline**:
One versioned document of doctrine. It reaches a prompt when it applies to the role, process and stage at hand, or when a process references it.
_Avoid_: Policy, rule, standard

**Guidelines version**:
The hash of all active `Guideline`s taken together, at one moment. A persona is created against one and carries its hash for life, which is what makes it possible to ask later what a persona was told. A Guidelines version is not a `Guideline`: it names the whole body of doctrine, never one document in it.
_Avoid_: Guideline version, doctrine snapshot

## Workspace

**Write request**:
A persona's request to write one path outside its project folder, waiting until a person or management says yes. The persona files it deliberately, saying what it will write there — touching the path does not file one: the write is refused on the spot, and nothing reaches a person until the persona decides the path is worth asking for. What it says is context for the decision, not a case anybody judges: unlike a `Write claim`, the question is still only whether that path may be written at all. An approved Write request allows exactly the path it names, never the folder it sits in.
_Avoid_: Permission request, write approval, access request

**Protected folder**:
A folder inside a project's own workspace that a persona may not write to on its own word. Protection covers the folder and everything beneath it, whether it exists yet or not, so creating a directory under one is itself a write that needs judging. Reading is never restricted. Protection stops a persona working honestly, not a persona working around it: the boundary is what the sandbox can express, and what a persona does inside a language runtime is beyond it.
_Avoid_: Restricted directory, locked folder, private folder, ACL

**Write claim**:
A persona's request to write into a `Protected folder`, carrying the intent it states and judged at a `Gate` by the folder's jury. Unlike a `Write request` it is a run of its own, because an intent is evidence and evidence is what a jury judges. An approved claim opens the folder for the rest of the process run that claimed it, from that run's next step onward — never in the step that filed it, because what the sandbox allows is fixed when a step's agent starts.
_Avoid_: Write permission, access grant, write request

**Explanation**:
The persona's own account of one `Write request`: what the write does, seen from the file, and what its step needed it for. It is written once, when someone asks, and never revised — a later question and its answer are `Chat` on the request, not a new Explanation. Asking for one is recorded on the request itself, so the question survives leaving the page, and so does the reason it never arrived — an *ask*, never an `Attempt`, which belongs to a stage's pass at its work.
_Avoid_: Reason, justification, rationale, why field

**Appeal**:
A persona's second and last ask about a `Write request` a person refused, carrying what it says has changed since. Until one is filed, the refusal stands: the write gate refuses the path and repeats the reason rather than holding the same request again, so a decision is something the work has to answer rather than something it can outwait. A refusal with no reason still stands — it just teaches nothing.
_Avoid_: Retry, re-request, escalation, second attempt

**Protection proposal**:
A persona's suggestion that a folder become `Protected`, or that a Protected one stop being. Both are judged by a jury and neither may be settled by silence. A folder whose protection would brick the project — the project root, `.git/`, the personal workspaces — is refused when the proposal is made rather than when a persona next tries to commit.
_Avoid_: Lock request, protect request, policy change

## Learning

**Trace**:
One model request and the answer it got, kept whole: what the persona was asked, what it was told it could do, what it wrote, and what the answer cost. A `Trace` is kept so the company can later learn from its own work; it is not what a reader of the `Audit` log sees, which is the harness's own record of the same moment.
_Avoid_: Log line, sample, transcript, rollout

**Attempt**:
One pass a stage made at its own work, from the first step to the `Gate` that judged it. A stage that is reworked has several Attempts, and the one that was approved is the one that stands. An Attempt is what a `Reward` is about, because it is the smallest piece of work the company actually judges. A step run again after a transient provider failure is not a second Attempt, and neither is a step that continues: both happen inside one.
_Avoid_: Try, iteration, episode, run, retry, turn

**Trajectory**:
Every `Trace` one `Attempt` produced, in the order the calls were made — several steps, each of them an agent loop of several turns. It is the shape an Attempt leaves behind, and the shape `Export` writes it in, because a `Reward` is about the Attempt and not about any one of its turns. What each turn was worth is decided when the company learns, never when it is written down.
_Avoid_: Episode, rollout, session, conversation

**Sampler**:
The settings that decide how a model picks its next word — temperature and what else the Endpoint accepts. A `Trace` records whether the company chose them or left them to the Endpoint's own configuration, because two answers produced under different settings are answers from two different distributions, and nothing else on the record would say so.
_Avoid_: Generation config, model settings, params

**Reward**:
What an `Attempt` is worth as a lesson: the gate's outcome, what the human said about the artefact, whether the persona reported its result the way it was told to, and what went wrong on the way. A Reward is never stored as a single number — the company keeps the facts and decides what they are worth when it learns, because the weighing changes and the facts do not.
_Avoid_: Score, rating, grade, return

**Rating**:
What a person says about the work: that one artefact was better than another, or simply that one was good. It is an order, never a score out of five, because one rater cannot calibrate a scale and nothing that learns from it needs them to. A Rating never moves a run — the `Gate` already said whether the work may go on.
_Avoid_: Thumbs, score, stars, feedback

**Label provenance**:
Who decided a `Reward`: a person, a jury, the `Final authority`, or a rule the company can check for itself. It matters because a gate the company decided in a person's absence is the company's own opinion, and a company that learns from its own opinions only becomes more sure of them.
_Avoid_: Source, author, origin

**Supersede**:
What a repeat says about what it repeats: a step run again after a transient failure supersedes the run that failed, and an approved `Attempt` supersedes the one that was reworked. A superseded `Trace` is never dropped — it is the record of a failure, which is a thing worth learning from — but nothing that counts samples may read it as an independent answer to the same question.
_Avoid_: Replace, overwrite, invalidate, retry

**Export**:
The deliberate act of turning `Trace`s into a set that may leave the machine. It is where what must not go out is taken out, and where what left is written down. Nothing else moves a Trace off the company's own disk.
_Avoid_: Dump, extract, dataset build

**Scoring**:
Asking the model that answered how likely its own answer was, word by word, by showing it the question and the answer it already gave. Nothing new is written, so Scoring costs a fraction of what the answer cost. It needs an `Endpoint` willing to say — not all of them are.
_Avoid_: Logprob pass, evaluation, grading

**Re-roll**:
Asking the same question again, several times, to see the spread of answers one persona gives. Unlike `Scoring` the model writes every time, so a Re-roll costs as many answers as it asks for. It is what the company falls back to when an `Endpoint` will not answer a `Scoring` question.
_Avoid_: Resample, replay, retry

**Judged attempt**:
The `Attempt` a judging turn decided, named on that turn rather than on the Attempt. A jury vote is about an Attempt without being part of one: it is not work the Attempt did, and putting it in that `Trajectory` would make the `Reward` partly a function of the turn that assigned it. So the vote carries which Attempt it judged and joins to it from outside.
_Avoid_: Vote trace, gate turn, review attempt

**Migration**:
One numbered, forward-only step in the store's history, run once and recorded. Steps are append-only and never reversed: undoing a backfill is guesswork, and what a bad step is recovered from is the `Backup`.
_Avoid_: Schema sync, upgrade script, patch

**Backup**:
A copy of the company's data on a machine that is not the one running it. The database travels as a snapshot the database itself made, never as a copy of its file — a file copied while the company writes is assembled from two different databases and reads cleanly until it does not.
_Avoid_: Mirror, sync, archive

## Search

**Search tree**:
Every candidate one search considered, with the edges that produced them — including the candidates nobody expanded and the ones that were given up. A `Trace` says what one call was, an `Attempt` says what one stage did; a Search tree says what else was on the table at the time, which is the only record from which the company can be asked whether it spent its budget well. A tree that kept only its winner answers that question for no policy but the one that ran.
_Avoid_: Search log, history, run tree, trajectory

**Search node**:
One candidate: the `Move` that produced it, the configuration it stands for, what it scored, what it cost, and what it emitted while it ran. A node is written when it is proposed rather than when it succeeds — a candidate recorded only on success is a candidate that cost nothing, and a tree of those prices exploration at zero.
_Avoid_: Trial, sample, branch, experiment

**Move**:
What was changed to get from a `Search node` to its child, in one line a person can read: `resolution 640 -> 1280`, `swap assigner to simota`. It is the edge of the tree, and it is prose rather than a diff because what a replay needs is to tell two siblings apart, not to reconstruct either.
_Avoid_: Mutation, edit, change, action

**Signal**:
What a candidate produced before it was finished: the objective measured at an epoch, the error it died on, a resource ceiling it hit. It exists because a final score says a candidate lost without saying it was going to lose by epoch five or that a smaller batch would have saved it, and those facts are gone by the time the score is written.
_Avoid_: Log, metric, telemetry, intermediate result

**Abandoned**:
A `Search node` the search decided not to spend more on. It is kept apart from a candidate that broke, because abandoning is the decision a `Replay` second-guesses while breaking says nothing about the policy that chose the candidate — counted together, a policy is blamed for the crashes it had no part in.
_Avoid_: Failed, pruned, killed, rejected

**Repair**:
A candidate tried again after somebody read why it broke: a smaller batch for the one that ran out of memory, a lower rate for the one that diverged. It is a child of what it repairs and it is never counted as a choice the search made, because it had no alternatives — what it answers is an accident, not a question. A repair is bounded, and only ever made from a candidate that broke: one that was `Abandoned` was a decision, and repairing it is that decision being taken back.
_Avoid_: Retry, fix, rerun, patch

**Exploration policy**:
Executable code deciding how a search spends its budget: how wide to fan out, which sibling to expand, when to abandon a line, when to ask for a bigger `Tier`. It is versioned, published as an `Artefact`, and judged by `Replay` rather than by opinion. A policy is never the work — a run whose only output is a better policy produced nothing for the project it was charged to.
_Avoid_: Strategy, heuristic, controller, search config

**Replay**:
Scoring an `Exploration policy` by walking a recorded `Search tree` and making the choices that policy would have made, reading each node's stored score and cost instead of calling a model or an evaluator again. It is what makes comparing many policies affordable: the counterfactual was paid for when the tree was recorded. It is not a `Re-roll`, which asks a model the same question again and pays for every answer.
_Avoid_: Simulation, backtest, dry run, re-roll

**Caveat**:
A reason one `Replay`'s numbers are not exact, carried with the result rather than footnoted next to it. Every caveat makes the replay conservative and never flattering: a stop the tree never priced is charged in full, a candidate that measured nothing where the rule judges is run to the end. A replay without caveats is one whose savings are real as stated.
_Avoid_: Warning, note, uncertainty, error bar

**Policy code**:
An `Exploration policy` written as something the company executes rather than as knobs: a CEL expression, which has no loops and no way to name a file or a socket, or a JavaScript function body, which has both and therefore runs behind a wall. Either way it answers one question about one candidate — stop it or do not — and it is given the candidate's facts and its siblings' reduced to numbers, never the search's running best, because a decision that depends on how far the walk had got is not a function of the search.
_Avoid_: Script, program, custom policy, rule

**Sandbox**:
Where `Policy code` runs: a child process with no network, no writable filesystem, no subprocesses and a clock its parent enforces (ADR 0037). A machine that cannot start one refuses code policies and says what failed, rather than running them anyway — which is the always-on box's answer and the laptop's, permanently and in that order.
_Avoid_: Jail, container, isolate, VM

**Dream cycle**:
The company's own pass over its `Search tree`s: harvest, `Replay`, a rewritten `Exploration policy`, a `Gate`. It runs offline and costs almost nothing, and it promotes a policy only on a replay improvement together with one live round at the old budget — a policy that only ever beat the record it was written from has learned the shape of that history and nothing about the problem.
_Avoid_: Self-improvement loop, optimisation pass, meta-learning

## Operators

**Operator**:
A person who signs in to the console. An Operator is not a `Persona`: personas are staffed on roles and do the work, while an Operator watches that work, decides what `decided_by: human` reserves for a person, and is named on whatever they decide. Who an Operator is comes from outside the company, which never holds a password of its own; what the company keeps is an identifier nothing outside it may rename.
_Avoid_: User, account, login, the human

**Admin**:
An Operator who may change what the company's work costs and where it runs: `Endpoint`s, credentials, caps, `Guidelines`, and the roster of Operators. Every other Operator may do everything else, deciding `Gate`s included. Admin says nothing about standing inside the company, which is what a persona's role says.
_Avoid_: Owner, superuser, root, role

**Roster**:
The `Operator`s the company has seen. A person joins it the first time they sign in and never before, because who may sign in at all is decided outside the company. So the Roster answers who has arrived, not who is allowed: a colleague who was given an account this morning is absent from it until they open the console.
_Avoid_: User list, accounts, directory, team, members

**Deactivated**:
An `Operator` the company will no longer act for. They keep every decision they made — the record of who decided is hashed and cannot be rewritten — and they are refused before anything they ask for is done. It says nothing about whether they can still sign in, which is `Locked out`.
_Avoid_: Disabled, removed, revoked, suspended

**Locked out**:
A person who can no longer sign in at all. It is decided where accounts are, outside the company, so CompanAI can neither see it nor set it. `Deactivated` and Locked out are the same person judged in two places and they can disagree: one stops you entering, the other stops you acting.
_Avoid_: Disabled, banned, blocked

**Watching**:
An Operator's own statement that a `Project` is theirs to follow. Watching decides what reaches that Operator's `Inbox`, calendar and channels, and decides nothing else: it hides, it never forbids, and any Operator may open any project by asking for it. An Operator begins Watching by subscribing or by acting in the project, and ends it by unsubscribing.
_Avoid_: Membership, assignment, access, permission

## The console

**Inbox**:
An `Operator`'s list of what needs a person: gates to decide, requirements to supply, meetings ready or live, questions asked, writes and model requests to approve, runs that fell over. It is derived from live state and holds nothing of its own — an entry is there exactly as long as the thing behind it still needs a person. A gate whose jury is still voting is not there. Every entry carries a summary a person can read without the rest of the console — what happened, where in plain names, why a person — and the options open to them with what each one does. An entry that names a `Project` reaches the `Operator`s Watching it; an entry that names none is the company's own and reaches every Operator. A `Parked message` is not an Inbox entry: it belongs to a step and no human reads it.
_Avoid_: Notifications, alerts, task list, todo, feed

**Tab**:
One destination in the top bar, a group of `Page`s: Home, Work (Projects, Meetings), Company (People, Communication, Library, Index), Records (Audit, Scheduling, Usage), Settings. A tab that holds more than one list holds them as `Page`s, never as more tabs.
_Avoid_: Section, view, screen

**Page**:
One list or view inside a `Tab`, named in the strip under the top bar and addressable on its own (`library/guidelines`, `audit/scheduling`). Library has Processes, Guidelines and Templates; Audit has Log and Scheduling.
_Avoid_: Sub-tab, pane, panel

**Tier**:
Where on a page something stands, decided by what the reader needs from it (ADR 0039). Tier one is what `Needs you`; tier two is the state and why it is that state, always open; tier three is the `Ledger`. Every page has the three, in that order.
_Avoid_: Section, above/below the fold as a name

**Needs you**:
Tier one of a page: the `Inbox` entries about the thing on the page, drawn with their reason, buttons and deadline, or one green line saying nothing does. Home, a project and a run show the same entry the same way.
_Avoid_: Attention, action items, alerts

**Ledger**:
Tier three of a page: closed rows, each a label, a count, one fact from inside and a chevron, opened on intent. Housekeeping runs, older runs, artefacts, bookkeeping (ids, hashes, token counts) and manual intervention live here.
_Avoid_: Details section, accordion, drawer, disclosure as a console name
