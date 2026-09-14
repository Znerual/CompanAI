/** Who is signed in, and the way out. Identity lives in front of the console (ADR 0017), so logout leaves for it. */
import { useEffect, useState } from 'react'
import { call } from './api.ts'

type Me = { operator: { id: string; display_name: string; level: 'member' | 'admin' } | null; identity_enabled: boolean; logout_url: string }

/** The person at this console, once. Undefined while it loads, and when identity is off. */
export function useMe(): Me | undefined {
  const [me, setMe] = useState<Me | undefined>()
  useEffect(() => { call('operators.me').then(v => setMe(v as Me)).catch(() => setMe(undefined)) }, [])
  return me
}

/** Whether an actor reference is this Operator's own. A person's own answer reads differently from a colleague's. */
export function isMe(ref: string | undefined, me: Me | undefined): boolean {
  if (!ref) return false
  if (!me?.operator) return ref === 'human'
  return ref === `human:${me.operator.id}` || ref === 'human'
}

export function OperatorMenu(): JSX.Element | null {
  const me = useMe()
  const [open, setOpen] = useState(false)
  // One unnamed seat: nothing to show and nowhere to sign out to.
  if (!me || !me.identity_enabled || !me.operator) return null
  const op = me.operator
  return (
    <span className="operator">
      <button className="linkish" onClick={() => setOpen(!open)} title={op.level === 'admin' ? 'Admin' : 'Member'}>{op.display_name}{op.level === 'admin' ? ' ·' : ''}</button>
      {open ? <span className="operatormenu">
        <span className="small muted">{op.id} · {op.level}</span>
        <a href={me.logout_url}>Sign out</a>
      </span> : null}
    </span>
  )
}
