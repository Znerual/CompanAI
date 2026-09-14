/** Who is signed in, and the way out. Identity lives in front of the console (ADR 0017), so logout leaves for it. */
import { useEffect, useState } from 'react'
import { call } from './api.ts'

type Me = { operator: { id: string; display_name: string; level: 'member' | 'admin' } | null; identity_enabled: boolean; logout_url: string }

export function OperatorMenu(): JSX.Element | null {
  const [me, setMe] = useState<Me | undefined>()
  const [open, setOpen] = useState(false)
  useEffect(() => { call('operators.me').then(v => setMe(v as Me)).catch(() => setMe(undefined)) }, [])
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
