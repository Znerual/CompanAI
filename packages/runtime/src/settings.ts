/**
 * The console's write surface for this plugin's own configuration.
 *
 * The configuration lives in the plugin's own Cordis Config, in the profile the Loader composed it from. A field
 * the console may change while the company runs is `.volatile()` in that schema, so a committed edit is written to
 * the profile, reconciled by the Loader, and read by whoever next reads the reference — no section of our own, no
 * second durable document, and no remount. Fields resolved once at construction keep what they booted with, and
 * `RESTART_FIELDS` are saved but take effect on the next boot.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { validZone } from '@companai/domain'
import { configSnapshot, endpointPolicy, resolveModels, type Config, type LiveConfig } from './config.ts'

/** The profile entry this plugin is addressed by, which is what the settings service keys a form on. */
export const COMPANAI_NS = 'companai'

/** Config fields resolved once at construction: the console shows them, nobody may write them. */
export const BOOT_ONLY_FIELDS = ['dataDir', 'processesDir', 'guidelinesDir', 'templatesDir', 'specialistsDir', 'pricingPath', 'uiDist', 'workspaceDir', 'projectsDir'] as const

/** Config fields that are saved but only take effect on the next boot. */
export const RESTART_FIELDS = ['embeddings', 'resumeOnRestart', 'slaTickSeconds'] as const

/**
 * Cross-field rules the schema cannot express. Throwing here refuses the write that produced the value, so a
 * console save fails loudly instead of storing a section that would leave the company unable to run a turn.
 */
export function validateConfig(value: Config): void {
  const models = resolveModels(value.models) // throws when no tier has a candidate at all
  for (const tier of models.tiers) {
    const usable = tier.candidates.filter(c => endpointPolicy(value, c.provider).enabled)
    if (!usable.length) throw new Error(`tier ${tier.name} has no enabled endpoint: every candidate (${tier.candidates.map(c => c.provider).join(', ')}) is disabled`)
  }
  const names = new Set(models.tiers.map(t => t.name))
  if (value.models.defaultTier && !names.has(value.models.defaultTier)) throw new Error(`models.defaultTier "${value.models.defaultTier}" is not a tier (have ${[...names].join(', ')})`)
  if (value.models.utilityTier && !names.has(value.models.utilityTier)) throw new Error(`models.utilityTier "${value.models.utilityTier}" is not a tier (have ${[...names].join(', ')})`)
  if (value.health.failureThreshold < 1) throw new Error('health.failureThreshold must be at least 1')
  if (value.health.successThreshold < 1) throw new Error('health.successThreshold must be at least 1')
  if (!validZone(value.companyTimeZone)) throw new Error(`companyTimeZone "${value.companyTimeZone}" is not an IANA time zone (for example Europe/Vienna)`)
}

/**
 * Refuse a console write that would leave the company unable to run a turn.
 *
 * The cross-field rules used to run inside the settings section's own `validate`, which no longer exists: the
 * profile takes the write and the Loader reconciles it, and neither knows that a tier with no enabled endpoint is
 * a company that cannot staff a stage. So the ops are applied to the configuration as it stands and the result is
 * validated here, before anything is persisted — a refusal the operator sees, rather than a company that boots
 * into a state nothing can run in.
 *
 * @param current - the configuration as it stands.
 * @param ops - the edits the console is asking for.
 * @throws whatever {@link validateConfig} throws, naming the rule the write would break.
 */
export function checkCompanaiWrite(current: Config, ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[]): void {
  const next = structuredClone(current) as unknown as Record<string, unknown>
  for (const op of ops) {
    let node = next
    for (const part of op.path.slice(0, -1)) {
      const child = node[part]
      if (child === null || typeof child !== 'object') { node[part] = {}; }
      node = node[part] as Record<string, unknown>
    }
    const last = op.path[op.path.length - 1]!
    if (op.op === 'set') node[last] = op.value
    else delete node[last]
  }
  validateConfig(next as unknown as Config)
}

/**
 * Let the console show this plugin's configuration, and hand back the reader for it.
 *
 * There is no section to install any more. A plugin declares every configurable value in its own Cordis Config,
 * marks the live ones `.volatile()`, and the settings service enumerates those fields for its forms; a committed
 * edit is written to the profile and reaches the plugin through the Loader's ordinary reconciliation, with no
 * remount and no notification. So this registers the page policy and nothing else.
 *
 * What replaces the old `onChange` is reading at the point of use: {@link configSnapshot} re-reads every live
 * reference, and a reference hands back the same frozen snapshot until the value behind it changes. A caller can
 * therefore tell a changed configuration from an unchanged one by identity alone, which is what
 * {@link Companai.config} does.
 *
 * @param ctx - the plugin context that owns the registration.
 * @param live - the plugin's own config as the Loader validated it, live fields still as references.
 * @returns a thunk for the current configuration, whether or not a settings service is mounted.
 */
export function installCompanaiSettings(ctx: Context, live: LiveConfig): () => Config {
  const settings = (ctx as { settings?: Context['settings'] }).settings
  if (settings) ctx.effect(() => settings.configure({ auto: true }), 'companai: settings page')
  return () => configSnapshot(live)
}
