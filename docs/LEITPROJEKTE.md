# Leitprojekte — umbrella work without a deliverable

A delivery project has a focus that can be worked towards and billed. Some work has neither: strategic knowledge
creation, basic research, keeping the company's library in order. Real companies book those hours to a *Leitprojekt*.
CompanAI does the same.

## What a Leitprojekt is

A project with `kind: leit` (`Project` in `packages/domain/src/persona.ts`). It carries a **charter** — mission,
standing questions, the directory roots it may survey — an optional **monthly cap** (no deliverable bounds the spend,
so the calendar does) and possibly the **default-booking** flag. Everything else is a normal project: it has a folder,
personas, runs, meetings, memories, artefacts.

What differs:

- **Runs start at once.** No `project-start` company process, no team staffing, no topology gate
  (`ProcessEngine.createRun`). A Leitprojekt persona is created on demand like any other.
- **Work is finite; repetition is a new run.** A piece of Leitprojekt work is done when its run is done. The system
  never schedules cycles on its own; when a survey should be redone, the human starts the process again. Unchanged
  things keep their annotations, so a re-run costs what changed.
- **Booking.** Every ledger entry carries a `project_id`: the run's project, else the meeting's, else the persona's own
  project, else the Leitprojekt flagged `default_booking` (`Companai.bookingProject`). Ad hoc chats and anything else
  nobody can attribute land there — the timesheet rule that unassignable hours go to the Leitprojekt. Exactly one
  project can carry the flag; setting it on another moves it. Project spend in the console is what the ledger booked,
  including meetings (older projects fall back to the sum of their runs).
- **Monthly cap.** `preflight` refuses a stage whose worst case would push this month's booked spend over the cap
  (`blocked_budget`, message names the cap); raise the cap or wait for the next month.

Console: Projects → *New Leitprojekt* (name, mission, standing questions, roots, cap, booking). The project page shows
the charter (editable), this month's spend against the cap, catalogue counts and a *Start a process* button that
defaults to `knowledge-index`.

API: `projects.create` (`kind`, `charter`, `monthly_cap_usd`, `default_booking`), `projects.update`, `projects.list`
(with `spent_usd` and `month_spent_usd` per project).

## The catalogue: what we already have

The first Leitprojekt use is the library: know what code, publications, documents, datasets and notes exist, where they
are, what they are good for. Two halves (`packages/runtime/src/catalogue.ts`):

1. **Scanner** (deterministic code, `companai_catalogue_scan`, op `catalogue.scan`): walks the charter roots, depth 4,
   never enters `.git`, `node_modules`, caches, build output, `mlruns` and the like. A directory with more than 1500
   children, or one whose files are mostly data, becomes one *dataset* entry. A directory with `.git` is a *repo*
   (remote, branch, HEAD, commit count, last commit, language mix, README head). A PDF is a *publication* when its first page reads like a paper
   (abstract, references, DOI, venue) or it sits in a publications folder, else a *document* (pdfinfo title/author/pages,
   first page via pdftotext). md/tex/docx/pptx/… are *documents*; files under `Notizen` or named
   like daily notes are *notes*. Each entry has a change hash (commit for repos, size+mtime otherwise); an unchanged
   hash keeps the annotation, a changed one drops it. Entries under a scanned root that vanished from disk are removed.
   Sensitive entries — path contains a fragment from the built-in list (contracts, invoices, staff, licences, recovery,
   career/CV/applications/certificates, salary, passwords, private, taxes, insurance, bank/account, health, id documents;
   German and English) — are catalogued by name and folder only: no excerpt is extracted, `companai_catalogue_search`
   shows title and path without summary, the index leaves them out (and says how many). The rule is applied to the
   path at read time (`sensitivePath`), so extending the list covers entries scanned earlier. Code repositories are
   exempt: a repo is judged by its README, not by the folder it sits in (`~/Code/Privat` is code, not private life).
   The console shows the owner everything and marks such entries *sensitive*. Anything outside the charter roots is refused.
2. **Librarian** (`specialists_configs/librarian.md`, process `processes/leit/knowledge-index.yaml`): lists what lacks a
   summary (`companai_catalogue_list`), annotates in batches (`companai_catalogue_annotate`: summary, tags, related
   projects, real title), writes `Library/INDEX.md` into the Leitprojekt folder (`companai_catalogue_write_index`) and
   publishes it as an artefact. Management gates the result.

Storage: table `catalogue` plus an FTS5 index (`catalogue_fts`) over path, title, summary, tags and excerpt, plus an
embedding per annotated entry. `catalogue.search` (op and tool `companai_catalogue_search`) is full-text first, then
cosine over the embeddings to fill up. **Every step agent, worker, meeting participant and juror has the search tool**
and `companai_library_index` (the rendered `INDEX.md` of a Leitprojekt, default the largest library, one section on
request), so a project can ask "do we already have this?" or "look at the index" before starting from scratch. Console tab *Library*: search, kind filter,
entry details (facts, excerpt, who annotated when).

Audit events: `project/created`, `project/updated`, `catalogue/scanned` (report with counts, wide folders, errors),
`catalogue/annotated`, `catalogue/index-written`.

## Long steps: continuation checks

A persona tends to declare a long step finished early. A tool set may therefore register a **check** next to its tools
(`registerToolSet(name, description, factory, check)`): after the agent returns, the engine asks every tool set of the
stage whether work is visibly undone; a message reruns the same step with that message in the prompt (own step run,
audit event `process/step-continued`), at most `max_continuations` times per step (DSL default 3). The catalogue check
says how many repositories, publications or datasets of the Leitprojekt still lack a summary; documents and notes may
stay unannotated (the index rolls them up by folder).

## Adding another kind of Leitprojekt work

Write a process YAML under `processes/leit/` with `owners` set to the role that does the work. The run gets the charter
as a prompt section (`renderLeitCharter`: mission, standing questions, roots, cap). If the work needs its own tools,
register a tool set in `packages/runtime/src/toolsets.ts` and name it in the YAML; the catalogue set shows the pattern:
deterministic heavy lifting in code, judgement in the persona, results as artefacts plus rows a human can search.
