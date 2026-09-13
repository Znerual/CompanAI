import { useState } from 'react'
import { call, fmtTime } from './api.ts'
import { useAction, useAsync } from './App.tsx'

type Any = Record<string, any>

/**
 * Saying which piece of work was better.
 *
 * A `Gate` already answers whether the work may go on; a `Rating` answers a different question the gate cannot —
 * which of two versions was better, and why. It is deliberately an order rather than a score: one rater cannot
 * calibrate a five-point scale, and what a preference dataset needs from a person is the order and the reason.
 *
 * So the control is two buttons and one line of text, offered where the comparison is already on the screen: at a
 * reworked deliverable, where the version a gate approved sits next to the version it blocked.
 */
export function Rate({ artefactId, previousId, title }: { artefactId: string; previousId?: string; title?: string }) {
  const act = useAction()
  const q = useAsync(() => call<Any[]>('artefacts.ratings', { artefact_id: artefactId }), [artefactId])
  const [reason, setReason] = useState('')
  const [open, setOpen] = useState(false)
  const rated = q.data ?? []

  const rate = (preferred: string, rejected?: string) =>
    act.run(() => call('artefacts.rate', { preferred_id: preferred, ...(rejected ? { rejected_id: rejected } : {}), reason }), () => { setReason(''); setOpen(false); q.reload() })

  if (!open) {
    return <div className="rate">
      {rated.map(r => <RatingLine key={r.id} r={r} here={artefactId} />)}
      <a className="small" onClick={() => setOpen(true)}>{rated.length ? 'Say more about this work' : previousId ? 'Which version was better?' : 'Was this good work?'}</a>
    </div>
  }
  return <div className="rate open">
    {rated.map(r => <RatingLine key={r.id} r={r} here={artefactId} />)}
    <div className="row">
      <input
        style={{ flex: 1 }}
        placeholder={previousId ? 'Why this one and not the other — one line, and it is the part that teaches' : 'What made this good — one line'}
        value={reason}
        onChange={e => setReason(e.target.value)}
      />
      <a className="small" onClick={() => { setOpen(false); setReason('') }}>cancel</a>
    </div>
    <div className="row" style={{ marginTop: 6 }}>
      {previousId ? <>
        <button disabled={act.busy} onClick={() => void rate(artefactId, previousId)}>This version is better</button>
        <button disabled={act.busy} onClick={() => void rate(previousId, artefactId)}>The earlier one was better</button>
      </> : <button disabled={act.busy} onClick={() => void rate(artefactId)}>Good work</button>}
      {title ? <span className="faint small">on {title}</span> : null}
    </div>
    {act.error ? <div className="error small" style={{ marginTop: 6 }}>{act.error}</div> : null}
  </div>
}

/**
 * One rating, read from the side of the artefact you are looking at: the same record reads "better than the
 * earlier version" on one artefact and "the earlier version was preferred" on the other.
 */
function RatingLine({ r, here }: { r: Any; here: string }) {
  const preferred = r.preferred_id === here
  const what = !r.rejected_id
    ? (preferred ? 'called good work' : '')
    : preferred ? 'better than the version before it' : 'the other version was preferred'
  // Label provenance, in words rather than a tag: a rating the company gave itself is worth less than a person's.
  const who = r.provenance === 'human' ? 'you' : r.rated_by
  return <div className="small ratingline">
    <span className={r.provenance === 'human' ? '' : 'muted'}>{what}</span>
    {r.reason ? <span> — {r.reason}</span> : null}
    <span className="faint"> · {who} · {fmtTime(r.created_at)}</span>
  </div>
}
