# A gate is decided by the majority of those who did not write the work

On the always-on box, between 2026-09-17 and 2026-09-19, the `design` stage of two `experiment-series` runs was blocked
23 times each. 136 million tokens went into one of those stages; the pilot stage was never reached. Of 433 gate
decisions the company had taken, 280 were blocks. The jurors' own words explain the mechanism better than any
reading of the code: "The science passes and I checked it myself … block." Thirteen block rationales begin by
conceding the substance. What they block on is a digest that does not occur in a file, a "mint" that was not
re-run, a register copy not tracked in git — vocabulary the personas invented, nowhere in the repository.

Four rules of the gate made that loop the normal outcome rather than an accident. Any single block blocked the
stage, so three readers of a dense document had to agree on approve, which they almost never did. The juror saw
nothing of its own previous verdict, so each round's `missing` list was new (7, 9, 9, 8, 12, 5, 14 items …) and the
guideline sentence "blocking twice for new reasons means you did not read carefully" could not be enforced against
anyone. The author sat on the jury: the check was against the run's initiator, not the actors of the judged
attempt, and the scientific persona wrote both `design` deliverables and then voted on them. And nothing bounded
the loop: `maxReworks` had been removed on 2026-09-07 on the reasoning that bookkeeping blocks are for the personas
to fix, leaving only the stall check, which a rework defeats by changing a date.

The decision is four rules in the other direction. A jury decides by the majority of its substantive jurors; a form
reviewer's vote is feedback the rework reads and never a verdict. The jury is drawn from the gate's reviewers minus
whoever did the judged attempt's steps; where that leaves nobody to judge substance, management judges in the
owner's place, and where management wrote it too the authors stay, audited. A juror is shown the previous round's
votes and, per deliverable, whether its bytes changed since, and is told to judge whether the fixes asked for were
made. And a stage may be sent back `maxReworks` times (three) before the run stops and asks a person with the
jury's whole last verdict; the 200-character cut that ended the inbox entry mid-sentence goes with it.

Two things were considered and not done. Dropping the jury altogether in favour of the stage owner's own judgement
would remove the loop and the review with it; the review is the point of a gate. Keeping "any block" but capping
reworks would stop the loop at three and hand every dense stage to a person; a gate that always ends with a person
is a gate the company does not decide (ADR 0005). The `human-question` triage is the exception where the jury was
dropped: it blocked its own stage 175 times judging two short notes about answers that live on another run, and
what it guards — which questions reach the human — is a marking the steps make, not a judgement a jury can add to.

What this does not fix, and is written down so it is not read as fixed. A scientific persona instructed that
"hallucinated citations are career-ending" and to "reproduce before you opine" builds verification machinery and
blocks on it; the persona text now says what verification is for. A persona with `bash` can still open the
company's own database read-only, as the triage notes on the box did; the harness sandbox has read-only roots and
no read-denied ones, so that stays a rule in the persona text until the sandbox can express it.
