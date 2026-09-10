/**
 * The harness side of an Endpoint.
 *
 * An Endpoint's callable fields — base URL, credential reference, served models, headers, timeouts — belong to the
 * `llm-pi-ai` settings section, and its credential value belongs to `ctx.credentials`; CompanAI stores neither (see
 * `docs/adr/0001-settings-ownership-split.md`). This module is the only place that talks to those two services, so
 * the rest of the runtime works against one small interface and the tests can hand it a double.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type { SettingsDescriptor, SettingsPathOp } from '@deepseek-ai/dsh-settings'

/** The settings namespace the harness's OpenAI-compatible provider plugin owns. */
export const LLM_NS = 'llm-pi-ai'

/** One model an Endpoint serves, as the provider profile lists it. */
export interface EndpointModel { id: string; name?: string; contextWindow?: number; maxTokens?: number }

/** An Endpoint's provider profile, as far as CompanAI reads it. */
export interface EndpointProfile {
  displayName?: string
  api?: string
  baseURL?: string
  apiKeyEnv?: string
  models: EndpointModel[]
  streamIdleTimeoutMs?: number
}

/** Whether a credential reference currently resolves, and whether this console may write it. */
export interface CredentialState { ref: string; configured: boolean; writable: boolean; source?: string }

/** What a probe or a discovery call found. */
export interface ProbeResult { ok: boolean; status?: number; models?: EndpointModel[]; error?: string; ms: number }

/** Everything the runtime needs from the harness about Endpoints. Implemented by {@link Backends}. */
export interface BackendDirectory {
  profiles(): Record<string, EndpointProfile>
  profile(route: string): EndpointProfile | undefined
  probe(route: string, timeoutMs: number): Promise<ProbeResult>
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function readProfile(raw: unknown): EndpointProfile {
  const r = asRecord(raw)
  const models = Array.isArray(r.models) ? r.models.map(m => {
    const e = asRecord(m)
    return { id: str(e.id) ?? '', ...(str(e.name) ? { name: str(e.name)! } : {}), ...(num(e.contextWindow) !== undefined ? { contextWindow: num(e.contextWindow)! } : {}), ...(num(e.maxTokens) !== undefined ? { maxTokens: num(e.maxTokens)! } : {}) }
  }).filter(m => m.id) : []
  return {
    ...(str(r.displayName) ? { displayName: str(r.displayName)! } : {}),
    ...(str(r.api) ? { api: str(r.api)! } : {}),
    ...(str(r.baseURL) ? { baseURL: str(r.baseURL)! } : {}),
    ...(str(r.apiKeyEnv) ? { apiKeyEnv: str(r.apiKeyEnv)! } : {}),
    ...(num(r.streamIdleTimeoutMs) !== undefined ? { streamIdleTimeoutMs: num(r.streamIdleTimeoutMs)! } : {}),
    models,
  }
}

export class Backends implements BackendDirectory {
  /**
   * Cordis refuses a service read the fiber did not inject, so the two services arrive from the plugin's
   * `ctx.inject(['settings'])` / `ctx.inject(['credentials'])` scopes rather than from the plugin context itself.
   * Before they attach — a bare test context, a profile without them — every read is empty and every write says so.
   */
  private settingsCtx?: Context
  private credentialsCtx?: Context

  attachSettings(ctx: Context): void { this.settingsCtx = ctx }
  detachSettings(): void { delete this.settingsCtx }
  attachCredentials(ctx: Context): void { this.credentialsCtx = ctx }
  detachCredentials(): void { delete this.credentialsCtx }

  private get settings(): Context['settings'] | undefined { return this.settingsCtx?.settings }
  private get credentials(): Context['credentials'] | undefined { return this.credentialsCtx?.credentials }

  /** True while the harness settings service is mounted (it is not, in a bare test context). */
  get available(): boolean { return Boolean(this.settings) }

  /** Every namespace the settings service knows, redacted the way a wire surface must be. */
  describe(): SettingsDescriptor[] { return this.settings?.describe({ redactSecrets: true }) ?? [] }

  descriptor(ns: string): SettingsDescriptor | undefined { return this.describe().find(d => d.ns === ns) }

  /** Path-addressed edit of one namespace's user layer, refused when the revision moved on. */
  async mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
    const settings = this.settings
    if (!settings) throw new Error('the harness settings service is not available')
    await settings.mutate(ns as never, ops, expectedRevision)
  }

  profiles(): Record<string, EndpointProfile> {
    const value = asRecord(this.descriptor(LLM_NS)?.value)
    return Object.fromEntries(Object.entries(asRecord(value.providers)).map(([route, raw]) => [route, readProfile(raw)]))
  }

  profile(route: string): EndpointProfile | undefined { return this.profiles()[route] }

  /** Write one Endpoint's provider profile. `undefined` removes the row. */
  async writeProfile(route: string, profile: Record<string, unknown> | undefined, expectedRevision?: number): Promise<void> {
    const op: SettingsPathOp = profile === undefined ? { op: 'unset', path: ['providers', route] } : { op: 'set', path: ['providers', route], value: profile }
    await this.mutate(LLM_NS, [op], expectedRevision)
  }

  // -- credentials ---------------------------------------------------------------------
  async credentialState(ref: string): Promise<CredentialState> {
    const credentials = this.credentials
    if (!credentials || !isCredentialRefName(ref)) return { ref, configured: false, writable: false }
    const info = await credentials.describe(credentialRef(ref))
    return { ref, configured: info.configured, writable: info.writable, ...(info.source ? { source: info.source } : {}) }
  }

  /**
   * Store one credential value. The provider refuses while a read-only source (an exported environment variable)
   * shadows the reference — the write would never be the one a request reads — and that refusal is passed through
   * so the console can say so instead of pretending the key was saved.
   */
  async setCredential(ref: string, value: string): Promise<void> {
    const credentials = this.credentials
    if (!credentials) throw new Error('the harness credentials service is not available')
    if (!isCredentialRefName(ref)) throw new Error(`${ref} is not a credential reference name (expected something like MISTRAL_API_KEY)`)
    await credentials.set(credentialRef(ref), value)
  }

  async unsetCredential(ref: string): Promise<void> {
    const credentials = this.credentials
    if (!credentials) throw new Error('the harness credentials service is not available')
    if (!isCredentialRefName(ref)) throw new Error(`${ref} is not a credential reference name`)
    await credentials.unset(credentialRef(ref))
  }

  private async bearer(profile: EndpointProfile): Promise<string | undefined> {
    if (!profile.apiKeyEnv || !this.credentials || !isCredentialRefName(profile.apiKeyEnv)) return undefined
    const resolved = await this.credentials.resolve(credentialRef(profile.apiKeyEnv))
    return resolved?.value
  }

  /**
   * Ask an Endpoint for its model list. This is both the probe that brings a Down Endpoint back and the "Test"
   * the console offers: a successful call proves the base URL and the credential together.
   */
  async probe(route: string, timeoutMs: number): Promise<ProbeResult> {
    const started = Date.now()
    const profile = this.profile(route)
    if (!profile) return { ok: false, error: `endpoint ${route} has no provider profile`, ms: 0 }
    if (!profile.baseURL) return { ok: false, error: `endpoint ${route} has no baseURL`, ms: 0 }
    const url = `${profile.baseURL.replace(/\/+$/, '')}/models`
    try {
      const key = await this.bearer(profile)
      const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) } })
      const ms = Date.now() - started
      if (!res.ok) return { ok: false, status: res.status, error: `${res.status} ${res.statusText}`, ms }
      const body = await res.json().catch(() => ({})) as { data?: unknown }
      const models = Array.isArray(body.data) ? body.data.map(d => ({ id: str(asRecord(d).id) ?? '' })).filter(m => m.id) : []
      return { ok: true, status: res.status, models, ms }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), ms: Date.now() - started }
    }
  }
}
