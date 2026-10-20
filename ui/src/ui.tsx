/**
 * The parts every page is built from, so every page reads the same way (see docs: "one shape for every page").
 *
 * Three tiers, top to bottom: what needs a person (`NeedsYou`), the state and why it is that state (the page's own
 * markup, always open), and everything else as closed `Fold` rows — label, count, one fact from the hidden content,
 * chevron — opened on intent. Text a persona wrote is clipped to one line (`Clip`); relative time and rounded money
 * above the fold (`rel`, `money`); raw ids, hashes and token counts only inside opened rows, in mono.
 */
import type React from 'react'
import { useState } from 'react'
import { call } from './api.ts'
import { useAction, useAsync } from './App.tsx'
import { TaskActions, openTask, type Task } from './Inbox.tsx'

type Any = Record<string, any>

// -- text -----------------------------------------------------------------------------------------

/** Markdown markers a persona puts in a title ("# Questions from…", backticks, bold) do not belong on a page. */
export function plain(text: string | undefined | null): string {
  return String(text ?? '').replace(/^\s*#{1,6}\s*/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()
}
/** One sentence of a text: up to the first sentence end, or the first line. */
export function firstSentence(text: string | undefined | null): string {
  const t = plain(text)
  const m = /^(.{20,}?[.!?])(\s|$)/.exec(t)
  return m ? m[1]! : t
}
/** A persona's title split where its author put the break: before " — ", ": ", " - " or " (". */
export function splitTitle(text: string): { head: string; rest: string } {
  const t = plain(text)
  const m = /\s[—–-]\s|:\s|\s\(/.exec(t.slice(8))
  if (!m || m.index === undefined) return { head: t, rest: '' }
  const at = m.index + 8
  return { head: t.slice(0, at), rest: t.slice(at).replace(/^[\s—–:(-]+/, '') }
}
/** One line, never wrapping: the head in ink, the rest grey, the whole text on hover. */
export function Clip({ text, href, className, onClick }: { text: string; href?: string; className?: string; onClick?: (e: React.MouseEvent) => void }) {
  const { head, rest } = splitTitle(text)
  const full = plain(text)
  const body = <>{head}{rest ? <span className="faint"> {rest}</span> : null}</>
  return <span className={`clip ${className ?? ''}`} title={full}>{href ? <a href={href} onClick={onClick}>{body}</a> : body}</span>
}

// -- numbers and time --------------------------------------------------------------------------------

/** "9 h ago", "3 d ago", or the date beyond a fortnight. */
export function rel(ts: number | undefined | null): string {
  if (!ts) return '—'
  const s = (Date.now() - ts) / 1000
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  if (s < 14 * 86400) return `${Math.round(s / 86400)} d ago`
  return new Date(ts).toLocaleDateString()
}
/** "in 8 h", "tomorrow 10:19", "overdue". */
export function until(ts: number | undefined | null): string {
  if (!ts) return ''
  const s = (ts - Date.now()) / 1000
  if (s < 0) return 'overdue'
  if (s < 3600) return `in ${Math.max(1, Math.ceil(s / 60))} min`
  if (s < 86400) return `in ${Math.ceil(s / 3600)} h`
  const d = new Date(ts)
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1)
  const day = d.toDateString() === tomorrow.toDateString() ? 'tomorrow' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  return `${day} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
}
/** Money as a person reads it: $0.45, $12, "< $0.01". The four decimals stay in Bookkeeping. */
export function money(v: number | undefined | null): string {
  const n = v ?? 0
  if (n === 0) return '$0'
  if (n < 0.01) return '< $0.01'
  if (n < 100) return `$${n.toFixed(2)}`
  return `$${Math.round(n).toLocaleString()}`
}
/** 2 000 000 → "2.0 M", 338 267 → "338 k". */
export function tokens(n: number | undefined | null): string {
  const v = n ?? 0
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)} B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} M`
  if (v >= 1e3) return `${Math.round(v / 1e3)} k`
  return String(v)
}
export function plural(n: number, one: string, many = `${one}s`): string { return `${n} ${n === 1 ? one : many}` }

// -- layout parts -----------------------------------------------------------------------------------

/** A page's first line: the name, its state beside it, one line of facts under it, the actions on the right. */
export function PageHeader({ title, pill, meta, meta2, actions, crumbs }: { title: React.ReactNode; pill?: React.ReactNode; meta?: React.ReactNode; meta2?: React.ReactNode; actions?: React.ReactNode; crumbs?: React.ReactNode }) {
  return <>
    {crumbs}
    <header className="pagehead">
      <div className="pagehead-main">
        <div className="pagehead-title"><h1>{title}</h1>{pill}</div>
        {meta ? <div className="pagehead-meta">{meta}</div> : null}
        {meta2 ? <div className="pagehead-meta">{meta2}</div> : null}
      </div>
      {actions ? <div className="pagehead-actions">{actions}</div> : null}
    </header>
  </>
}

/**
 * One closed row of the ledger. `hint` is the one fact from inside (latest item, a count, a time) that lets the
 * reader decide whether to open it. `lazy` mounts the children only once opened, for bodies that fetch or poll.
 */
export function Fold({ label, count, hint, children, open, defaultOpen, onToggle, lazy, id, className }: { label: React.ReactNode; count?: number | string; hint?: React.ReactNode; children?: React.ReactNode; open?: boolean; defaultOpen?: boolean; onToggle?: (open: boolean) => void; lazy?: boolean; id?: string; className?: string }) {
  const [inner, setInner] = useState(Boolean(defaultOpen))
  const isOpen = open ?? inner
  return <details id={id} className={`fold ${className ?? ''}`} open={isOpen} onToggle={e => { const o = (e.currentTarget as HTMLDetailsElement).open; if (o === isOpen) return; setInner(o); onToggle?.(o) }}>
    <summary>
      <span className="fold-label">{label}{count !== undefined && count !== '' ? <span className="fold-count">{count}</span> : null}</span>
      <span className="fold-hint">{hint}</span>
      <span className="fold-chev" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
    </summary>
    <div className="fold-body">{lazy && !isOpen ? null : children}</div>
  </details>
}

/** A `Fold` whose body is fetched the first time it opens and refetched on the tick only while open. */
export function LazyFold<T>({ load, children, tick = 0, ...rest }: { load: () => Promise<T>; children: (data: T) => React.ReactNode; tick?: number } & Omit<Parameters<typeof Fold>[0], 'children' | 'lazy'>) {
  const [open, setOpen] = useState(Boolean(rest.defaultOpen))
  const q = useAsync(() => open ? load() : Promise.resolve(undefined as T | undefined), [open, open ? tick : 0])
  return <Fold {...rest} open={open} onToggle={o => { setOpen(o); rest.onToggle?.(o) }}>
    {open ? (q.error ? <div className="error">{q.error}</div> : q.data === undefined ? <div className="muted small">Loading…</div> : children(q.data)) : null}
  </Fold>
}

/** Where a summary of the ledger has nothing to say. */
export const none = <span className="faint">none</span>

/**
 * Tier one: what a person has to do, one block per Inbox entry. The title, the jury's one-line reason, the
 * buttons, the deadline. The paragraph that explains what a gate is sits behind "why".
 */
export function NeedsYou({ items, onDone, title = 'Needs you', where }: { items: Task[]; onDone: () => void; title?: string | null; where?: (t: Task) => React.ReactNode }) {
  const act = useAction()
  if (!items.length) return null
  return <section className="needs">
    {title ? <h2 className="tier-h">{title} <span className="bad">{items.length}</span></h2> : null}
    {items.map(t => <NeedsYouItem key={t.id} t={t} act={act} onDone={onDone} where={where?.(t)} />)}
    {act.error ? <div className="error small">{act.error}</div> : null}
  </section>
}
function NeedsYouItem({ t, act, onDone, where }: { t: Task; act: ReturnType<typeof useAction>; onDone: () => void; where?: React.ReactNode }) {
  const [why, setWhy] = useState(false)
  // `detail` is "process · <gate headline>" for a decision, and the error or the question for the rest.
  // `detail` is "<process> · <where> · <jury said…>" for a decision: the last part is the reason, the rest is said by the title and `where`.
  const parts = t.detail.split(' · ')
  const jury = parts.findIndex(x => /^Jury\b/i.test(x))
  const reason = plain(jury >= 0 ? parts.slice(jury).join(' · ').replace(/^Jury\s+/i, 'Jury ') : parts.length > 1 ? parts[parts.length - 1]! : t.detail)
  return <div className={`decision ${t.parent_run_id ? 'housekeeping' : ''}`}>
    <div className="decision-head">
      <a className="decision-title" onClick={() => openTask(t)}>{plain(t.title)}</a>
      {where ? <span className="decision-where">{where}</span> : null}
    </div>
    <div className="decision-reason"><Clip text={reason} /> {t.summary ? <a className="small" onClick={() => setWhy(w => !w)}>{why ? 'less' : 'why'}</a> : null}</div>
    {why ? <div className="decision-why small muted">{t.summary}{t.deadline ? <div>If nobody decides by {new Date(t.deadline.at).toLocaleString()}, {t.deadline.then}.</div> : null}</div> : null}
    <div className="decision-actions">
      <TaskActions task={t} open={openTask} onDone={onDone} act={act} />
      <span className="decision-due small muted">{t.due_at ? `due ${until(t.due_at)}${t.deadline ? ', then ' + t.deadline.then.replace(/^the /, '') : ''}` : rel(t.created_at)}</span>
    </div>
  </div>
}

/** A green band where the decision block would be, so a page never has an empty space where the reader looks first. */
export function AllClear({ children }: { children: React.ReactNode }) {
  return <section className="allclear"><span className="allclear-t">Nothing needs you.</span> <span className="muted">{children}</span></section>
}

/** The Inbox entries about one project or one run: the same words and buttons as on Home. */
export function useAttention(filter: (t: Task) => boolean, deps: unknown[]): { items: Task[]; reload: () => void } {
  const q = useAsync(() => call<Task[]>('inbox.list', { all: true }), deps)
  return { items: (q.data ?? []).filter(filter), reload: q.reload }
}

/** "stage 3 of 4, Full run" for a run row, from its process definition. */
export function stageOf(run: Any, process: Any | undefined): string {
  const stages: Any[] = process?.stages ?? []
  if (!run.current_stage_id) return run.finished ? 'finished' : ''
  const i = stages.findIndex(s => s.id === run.current_stage_id)
  const name = stages[i]?.display_name ?? run.current_stage_id
  return i >= 0 ? `stage ${i + 1} of ${stages.length}, ${name}` : name
}
/** A run's state in the words of the page: "agents working", "at the chairman gate", "needs you". */
export function runStateWords(run: Any, opts: { needsYou?: boolean; gate?: string } = {}): { text: string; cls: string } {
  if (opts.needsYou) return { text: 'needs you', cls: 'rejected' }
  switch (run.state) {
    case 'executing': return { text: 'agents working', cls: 'running' }
    case 'running': return { text: 'runs on its own', cls: 'running' }
    case 'waiting_gate': return { text: opts.gate ? `at the ${opts.gate.replace('_', ' ')} gate` : 'at a gate', cls: 'pending' }
    case 'waiting_requirements': return { text: 'waits for evidence', cls: 'pending' }
    case 'waiting_project_start': return { text: 'waits for project start', cls: 'pending' }
    case 'held': return { text: run.run_context?.hold?.until ? `held ${until(run.run_context.hold.until)}` : 'held', cls: 'pending' }
    case 'completed': return { text: 'completed', cls: 'completed' }
    case 'aborted': return { text: 'stopped', cls: 'rejected' }
    case 'failed': return { text: 'failed', cls: 'failed' }
    default: return { text: String(run.state).replace(/_/g, ' '), cls: String(run.state) }
  }
}
export function Pill({ text, cls }: { text: string; cls: string }) { return <span className={`state ${cls}`}>{text}</span> }

/** Group housekeeping runs into the counts a ledger row shows: "158 reflections · 156 questions answered in company". */
export function housekeepingWords(runs: Any[] | Record<string, number>): string {
  const by = new Map<string, number>()
  if (Array.isArray(runs)) for (const r of runs) by.set(r.process_id, (by.get(r.process_id) ?? 0) + 1)
  else for (const [k, v] of Object.entries(runs)) by.set(k, v)
  const label = (id: string, n: number) => id === 'reflection' ? plural(n, 'reflection') : id === 'human-question' ? `${n} question${n === 1 ? '' : 's'} triaged in company` : `${n} ${id.replace(/-/g, ' ')}`
  return [...by.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => label(id, n)).join(' · ')
}
