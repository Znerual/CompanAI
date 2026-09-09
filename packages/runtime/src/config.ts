/** Plugin configuration (schemastery — validated by the Loader from the patch row). */
import z from '@deepseek-ai/schemastery'

export interface ModelRoute { provider: string; model: string }
export interface ModelTier extends ModelRoute { name: string; description?: string }

export interface Config {
  /** Root for the SQLite db, artefact files and logs. */
  dataDir: string
  /** Repo-level definition folders. */
  processesDir: string
  guidelinesDir: string
  templatesDir: string
  specialistsDir: string
  pricingPath: string
  /** Built React UI (served at /companai/). */
  uiDist: string
  models: {
    primary: ModelRoute
    fallback: ModelRoute
    /** Cheap route for facilitator / summaries / classification. */
    utility: ModelRoute
    /** Ordered small → large. Personas are staffed on a tier; promotion/demotion moves along this list. */
    tiers: ModelTier[]
  }
  /** `local` runs the model in this process (no GPU contention); `openai-compatible` calls a server; `lexical` is the no-model fallback. */
  embeddings: { provider: 'local' | 'openai-compatible' | 'lexical'; baseURL?: string; apiKeyEnv?: string; model?: string; cacheDir?: string }
  budget: { defaultRunCapUsd: number; globalCapUsd?: number }
  meeting: { maxSpeakersPerTurn: number; replySentences: number; allowCrosstalk: boolean }
  memory: { reflect: boolean; reviewThreshold: number; staleDays: number; maxPerScope: number; promptChars: number; reflectMinCostUsd: number; reflectShortCostUsd: number }
  collaboration: { autoReply: boolean; replyTimeoutMs: number }
  /** Runs execute and gates are proposed without a human click; the human steers, decides when a jury cannot, interrupts. */
  autonomy: boolean
  /** How often a blocked gate may send a stage back for rework before the run stops for the human. */
  /** The secretary joins every project-process jury to check templates and guidelines. */
  secretaryReviews: boolean
  agents: {
    maxParallel: number; stepTimeoutMs: number; juryTimeoutMs: number; askTimeoutMs: number; replyTimeoutMs: number; maxTokens: number; maxTokensFree: number
    /** Turns in flight per model provider (steps, replies, votes, meeting turns). Workers spawned from a turn use their own pool so a parent waiting on its worker never blocks it. */
    maxConcurrentPerProvider: number; workerConcurrentPerProvider: number
    /** A spawned worker's wall clock. Longer than a step: it browses, downloads and reads before it can answer. */
    workerTimeoutMs: number
  }
  /** Gate types: default jury, who may decide, risk. Keys are the DSL gate types; values override the domain defaults. */
  gates: Record<string, { jury: string[]; deciders: string[]; risk: string }>
  /** Jury roster when a gate names none. */
  defaultJury: string[]
  /** Which role the console human speaks as when a call needs a role (deciding a gate, asking the jury). */
  roles: { humanDecidesAs: string; defaultAddressee: string; staffer: string }
  /** After a restart, re-fire pending jury decisions and re-execute autonomous runs the restart interrupted. `COMPANAI_RESUME_ON_RESTART=0` overrides (dev restarts). */
  resumeOnRestart: boolean
  /** Providers whose tokens cost nothing (local models): no budget metering, output cap `agents.maxTokensFree`. */
  freeProviders: string[]
  /** Seconds between SLA scans. */
  slaTickSeconds: number
  /** Directory the step agents use as cwd (sandbox for bash/edit tools). */
  workspaceDir: string
  /** Root for project folders (`<projectsDir>/<project-id>--<slug>`); default `<dataDir>/projects`. */
  projectsDir: string
}

// Schemastery materializes absent nested objects as {}, so routes are all-optional strings; empty = absent (normalized in core).
const route = z.object({ provider: z.string().default(''), model: z.string().default('') })

export const Config: z<Config> = z.object({
  dataDir: z.string().required(),
  processesDir: z.string().default('processes'),
  guidelinesDir: z.string().default('guidelines'),
  templatesDir: z.string().default(''),
  specialistsDir: z.string().default('specialists_configs'),
  pricingPath: z.string().default('pricing.yaml'),
  uiDist: z.string().default('ui/dist'),
  models: z.object({
    primary: route,
    fallback: route,
    utility: route,
    tiers: z.array(z.object({ name: z.string().required(), provider: z.string().required(), model: z.string().required(), description: z.string() })).default([]),
  }).default({} as never),
  embeddings: z.object({
    provider: z.union(['local', 'openai-compatible', 'lexical']).default('lexical'),
    baseURL: z.string(),
    apiKeyEnv: z.string(),
    model: z.string(),
    /** Where the in-process model is cached on disk (default: the transformers cache). */
    cacheDir: z.string(),
  }).default({ provider: 'lexical' } as never),
  budget: z.object({ defaultRunCapUsd: z.number().default(10), globalCapUsd: z.number() }).default({ defaultRunCapUsd: 10 } as never),
  meeting: z.object({ maxSpeakersPerTurn: z.number().default(2), replySentences: z.number().default(2), allowCrosstalk: z.boolean().default(true) }).default({ maxSpeakersPerTurn: 2, replySentences: 2, allowCrosstalk: true } as never),
  memory: z.object({ reflect: z.boolean().default(true), reviewThreshold: z.number().default(40), staleDays: z.number().default(60), maxPerScope: z.number().default(5), promptChars: z.number().default(3000), reflectMinCostUsd: z.number().default(0.05), reflectShortCostUsd: z.number().default(0.5) }).default({} as never),
  collaboration: z.object({ autoReply: z.boolean().default(true), replyTimeoutMs: z.number().default(300_000) }).default({} as never),
  autonomy: z.boolean().default(true),
  secretaryReviews: z.boolean().default(true),
  agents: z.object({ maxParallel: z.number().default(4), stepTimeoutMs: z.number().default(600_000), juryTimeoutMs: z.number().default(600_000), askTimeoutMs: z.number().default(120_000), replyTimeoutMs: z.number().default(240_000), maxTokens: z.number().default(8192), maxTokensFree: z.number().default(131_072), maxConcurrentPerProvider: z.number().default(4), workerConcurrentPerProvider: z.number().default(2), workerTimeoutMs: z.number().default(1_200_000) }).default({} as never),
  resumeOnRestart: z.boolean().default(true),
  gates: z.dict(z.object({ jury: z.array(z.string()).default([]), deciders: z.array(z.string()).default([]), risk: z.string().default('medium') })).default({} as never),
  defaultJury: z.array(z.string()).default(['budget', 'scientific', 'engineering', 'business']),
  roles: z.object({ humanDecidesAs: z.string().default('chairman'), defaultAddressee: z.string().default('management'), staffer: z.string().default('budget') }).default({} as never),
  freeProviders: z.array(z.string()).default(['lmstudio']),
  slaTickSeconds: z.number().default(60),
  workspaceDir: z.string().default(''),
  projectsDir: z.string().default(''),
})

export interface ResolvedModels { primary: ModelRoute; fallback?: ModelRoute; utility?: ModelRoute; tiers: ModelTier[] }

/** Drop empty routes; the primary route is mandatory. */
export function resolveModels(models: Config['models']): ResolvedModels {
  const has = (r: ModelRoute | undefined): r is ModelRoute => Boolean(r && r.provider && r.model)
  if (!has(models.primary)) throw new Error('companai config: models.primary.provider and models.primary.model are required')
  const tiers = models.tiers.length ? models.tiers : [{ name: 'default', provider: models.primary.provider, model: models.primary.model }]
  return { primary: models.primary, ...(has(models.fallback) ? { fallback: models.fallback } : {}), ...(has(models.utility) ? { utility: models.utility } : {}), tiers }
}
