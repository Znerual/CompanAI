/**
 * Mint the harness's browser-session cookie, so the proxy can present it and nobody has to paste a launch token.
 *
 * The harness keeps a second door of its own (ADR 0017): a possession cookie, signed with a secret in
 * `.credentials.yaml`, minted only by opening the URL it prints at boot. That is one click per browser per device,
 * and it is re-minted on every restart, which is a poor thing to hand a colleague. The cookie is deterministic —
 * `v1.<base64url(payload)>.<base64url(HMAC-SHA256(secret, body))>`, bound to the authority it will be sent to — so
 * the proxy can hold one and add it to requests it has already authenticated.
 *
 * This does not weaken the door. The signature still cannot be forged without the secret, the harness still binds
 * the cookie to the authority, and the machine still answers only on loopback: what changes is that the thing
 * holding the cookie is Caddy rather than each person's browser.
 *
 *   node mint-harness-cookie.mjs <credentials.yaml> <authority> <days>
 *
 * Prints `<name>=<value>` on stdout, and nothing else.
 */
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'

const [file, authority, days] = process.argv.slice(2)
if (!file || !authority || !days) {
  console.error('usage: mint-harness-cookie.mjs <credentials.yaml> <authority> <days>')
  process.exit(2)
}

const b64url = buf => Buffer.from(buf).toString('base64url')

// The record is `client-connection/browser-session`, whose payload holds a base64url secret. Read it narrowly rather
// than parsing the whole document: this file holds every other credential the company has, and it is not ours.
const text = readFileSync(file, 'utf8')
const record = text.split(/^\s*client-connection\/browser-session:\s*$/m)[1]
const secret = record && /^\s*secret:\s*["']?([A-Za-z0-9_-]+)["']?\s*$/m.exec(record)?.[1]
if (!secret) {
  console.error(`no client-connection/browser-session secret in ${file} — start the harness once so it creates one`)
  process.exit(1)
}

const issuedAt = Date.now()
const expiresAt = issuedAt + Number(days) * 86400_000
const body = b64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'))
const value = `v1.${body}.${b64url(createHmac('sha256', Buffer.from(secret, 'base64url')).update(body).digest())}`
const name = `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}`
process.stdout.write(`${name}=${value}\n`)
