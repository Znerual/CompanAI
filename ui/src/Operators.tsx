/**
 * The Roster: the Operators the company has seen. Accounts live in the proxy's user file, so a person appears here
 * the first time they sign in and not before, and this screen creates nobody (ADR 0022). What it owns is
 * deactivation and rebinding; what it does instead of a create button is render the block to paste.
 */
import { useState } from 'react'
import { call, fmtDate } from './api.ts'
import { useAction, useAsync } from './App.tsx'
import { useMe } from './Operator.tsx'

type Row = { id: string; external_name?: string; display_name: string; level: 'member' | 'admin'; disabled: boolean; created_at: number; last_seen_at: number }

export function Operators({ tick }: { tick: number }) {
  const meq = useMe()
  const me = meq.data
  const q = useAsync(() => call<Row[]>('operators.list'), [tick])
  const act = useAction()
  const [rebinding, setRebinding] = useState('')
  const rows = q.data ?? []
  const admins = rows.filter(r => r.level === 'admin' && !r.disabled)

  if (meq.error) return <div><h2>Operators</h2><div className="error">{meq.error}</div></div>
  if (!me) return <div><h2>Operators</h2><div className="muted">Loading…</div></div>
  if (!me.identity_enabled) return <div>
    <h2>Operators</h2>
    <p className="small muted">Identity is off, so the console is one unnamed seat: everything is done by <code>human</code>, nobody is an admin and there is no roster to manage. Turn it on by putting the authenticating proxy in front and applying <code>deploy/companai.lan.patch.yml</code> — see <code>deploy/README.md</code>.</p>
  </div>

  return <div>
    <h2>Operators <span className="faint">{rows.length} on the roster</span></h2>
    <p className="small muted">Everyone the company has seen. A person joins this list the first time they sign in — adding them to the user file is not enough on its own. Deactivating stops an Operator acting here; it does not stop them signing in, which is set where the accounts are.</p>
    {act.error ? <div className="error">{act.error}</div> : null}
    <div className="rows">
      {rows.map(r => {
        const isSelf = r.id === me?.operator?.id
        const lastAdmin = r.level === 'admin' && !r.disabled && admins.length <= 1
        const why = isSelf ? 'You cannot deactivate yourself' : lastAdmin ? 'The only admin left; make someone else an admin first' : ''
        return <div key={r.id} className="rowitem static">
          <div>
            <div className="t">{r.display_name} {r.level === 'admin' ? <span className="state">admin</span> : null}{r.disabled ? <span className="state aborted">deactivated</span> : null}</div>
            <div className="d">{r.id}{r.external_name ? ` · signs in as ${r.external_name}` : ''} · last seen {fmtDate(r.last_seen_at)}</div>
          </div>
          <div className="row">
            <button className="quiet small" onClick={() => setRebinding(rebinding === r.id ? '' : r.id)}>Rebind…</button>
            {r.disabled
              ? <button className="quiet small" disabled={act.busy} onClick={() => act.run(() => call('operators.set_disabled', { id: r.id, disabled: false }), () => q.reload())}>Reactivate</button>
              : <button className="quiet small" disabled={act.busy || Boolean(why)} title={why} onClick={() => act.run(() => call('operators.set_disabled', { id: r.id, disabled: true }), () => q.reload())}>Deactivate</button>}
          </div>
          {rebinding === r.id ? <Rebind row={r} onDone={() => { setRebinding(''); q.reload() }} /> : null}
        </div>
      })}
      {rows.length === 0 ? <div className="empty">Nobody has signed in yet.</div> : null}
    </div>
    {me.admin_group ? <AddSomeone adminGroup={me.admin_group} /> : null}
  </div>
}

/**
 * Rebinding points an Operator at a different sign-in name, so what they decided keeps resolving to them. It is
 * silent when wrong — nothing breaks until that person next tries to work — so it asks for the id back, the way
 * removing a run or a project already does.
 */
function Rebind({ row, onDone }: { row: Row; onDone: () => void }) {
  const [name, setName] = useState(row.external_name ?? '')
  const [confirm, setConfirm] = useState('')
  const act = useAction()
  const ready = Boolean(name.trim()) && confirm === row.id && name.trim() !== row.external_name
  return <div className="rebind">
    <div className="small muted">Point {row.display_name} at a different sign-in name. It must be a name that exists in the user file, or they will not be able to sign in again. Their decisions and artefacts stay theirs.</div>
    <div className="row">
      <input placeholder="New sign-in name" value={name} onChange={e => setName(e.target.value)} />
      <input placeholder={`Type ${row.id} to confirm`} value={confirm} onChange={e => setConfirm(e.target.value)} />
      <button className="primary" disabled={!ready || act.busy} onClick={() => act.run(() => call('operators.rebind', { id: row.id, external_name: name.trim() }), onDone)}>Rebind</button>
      <button className="quiet" onClick={onDone}>Cancel</button>
    </div>
    {act.error ? <div className="error">{act.error}</div> : null}
  </div>
}

/**
 * There is no create button, because CompanAI does not own the accounts (ADR 0022). What it can do is write out the
 * two things an admin would otherwise look up: the block for the user file, and the command that hashes a password.
 * The password is generated here and never sent anywhere — it is meant to last one login, until a passkey replaces it.
 */
function AddSomeone({ adminGroup }: { adminGroup: string }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [display, setDisplay] = useState('')
  const [admin, setAdmin] = useState(false)
  const [password, setPassword] = useState('')
  // A sign-in name is a YAML key and an email local part; anything else is not a name this file can hold.
  const user = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'newcomer'
  const block = [
    `  ${user}:`,
    `    disabled: false`,
    `    displayname: ${yaml(display.trim() || user)}`,
    `    password: '<paste the hash from the command below>'`,
    `    email: ${yaml(`${user}@companai.lan`)}`,
    admin ? `    groups:\n      - ${yaml(adminGroup)}` : `    groups: []`,
  ].join('\n')
  const command = `authelia crypto hash generate argon2 --password '${password || '<password>'}'`
  return <div className="addsomeone">
    <button className="quiet" onClick={() => { setOpen(!open); if (!open && !password) setPassword(newPassword()) }}>{open ? 'Close' : 'Add someone…'}</button>
    {open ? <>
      <p className="small muted">Accounts are not kept here. Create one by adding this block to <code>/etc/authelia/users.yml</code> on the machine and handing over the password once — they replace it with a passkey the first time they sign in, and they appear on this roster then.</p>
      <div className="row">
        <input placeholder="Sign-in name" value={name} onChange={e => setName(e.target.value)} />
        <input placeholder="Display name" value={display} onChange={e => setDisplay(e.target.value)} />
        <label className="small"><input type="checkbox" checked={admin} onChange={e => setAdmin(e.target.checked)} /> Admin</label>
        <button className="quiet small" onClick={() => setPassword(newPassword())}>New password</button>
      </div>
      <div className="small muted">Throwaway password, generated in this browser and never sent to the company: <code>{password}</code></div>
      <pre className="snippet">{command}</pre>
      <pre className="snippet">{block}</pre>
      <p className="small muted">The file is watched, so it needs no restart. Keep its mode at <code>600</code>.</p>
    </> : null}
  </div>
}

/** A single-quoted YAML scalar: the only escape inside one is a doubled quote. */
function yaml(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** One login's worth of password. Alphanumeric on purpose: it is pasted into a shell command. */
function newPassword(): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint32Array(20)
  crypto.getRandomValues(bytes)
  return [...bytes].map(b => alphabet[b % alphabet.length]).join('')
}
