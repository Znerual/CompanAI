/**
 * The `companai` settings section: the console's write surface for this plugin's own configuration.
 *
 * The section layers over the plugin's patch row, so a saved field wins over the `!!js` expression that supplied
 * it — including across restarts — and unsetting a field returns it to that expression. Live fields reach the next
 * turn through {@link Companai.applyConfig}; the fields resolved once at construction keep what they booted with.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { Config, endpointPolicy, resolveModels } from './config.ts'

/** Namespace this plugin owns in `$DSH_HOME/settings.yaml`. */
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
}

/**
 * Install the section on a context. The change hook receives the newly resolved config, read back through the
 * source thunk the settings service hands us (`onChange` itself carries no value).
 *
 * @param ctx - the plugin context that owns the registration.
 * @param entry - the plugin's own patch-row config, which becomes the section's base layer.
 * @param onChange - called with the resolved config at attach, at detach, and after every committed write.
 * @returns a thunk for the currently authoritative config, whether or not a settings service is mounted.
 */
export function installCompanaiSettings(ctx: Context, entry: Config, onChange: (next: Config) => void): () => Config {
  let source = () => entry
  const settings = (ctx as { settings?: Context['settings'] }).settings
  if (!settings) return source
  settings.installSection(ctx, COMPANAI_NS, Config, entry, {
    setSource: current => { source = current },
    onChange: () => {
      try { onChange(source()) } catch (error) { ctx.logger.warn('companai: applying changed settings failed: %s', String(error)) }
    },
    validate: validateConfig,
  })
  return () => source()
}
