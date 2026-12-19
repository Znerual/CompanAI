/** Plugin configuration (schemastery — validated by the Loader from the patch row). */
import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { DEFAULT_BACKGROUND_FLOOR_MS } from './mutex.ts'
import type { ScheduleWindow } from './allowance.ts'
import type { CompactionSettings } from './compaction.ts'

export interface ModelRoute { provider: string; model: string }
/** One place a Tier may run: an Endpoint (by route key) and the model that Endpoint serves. */
export interface Candidate { endpoint: string; model: string }
/**
 * A resolved Tier: its Candidates in the order they are tried, plus the head route (`candidates[0]`)
 * for the call sites that need a single route (staffing prices, a persona's stored provider/model).
 */
export interface ModelTier extends ModelRoute { name: string; rank: number; description?: string; candidates: ModelRoute[] }
/** What CompanAI knows about an Endpoint beyond the harness's own provider profile. */
export interface EndpointPolicy { enabled: boolean; free: boolean; displayName?: string; schedule: ScheduleWindow[] }
/** One Tier as it is written in the config: the dict form keys it by name, the legacy array form carries `name`. */
export interface TierConfig { name?: string; rank?: number; description?: string; candidates?: Candidate[]; provider?: string; model?: string }
export type EmbeddingMode = 'local' | 'openai-compatible' | 'lexical'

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
    /** Legacy single routes. Migrated into `tiers` on read; kept so an existing patch row still boots. */
    primary: ModelRoute
    fallback: ModelRoute
    /** Cheap route for facilitator / summaries / classification. */
    utility: ModelRoute
    /** Tier the plain calls run on; empty picks the tier holding the legacy primary route, else the smallest. */
    defaultTier: string
    /** Tier the utility calls run on; empty falls back to the default tier. */
    utilityTier: string
    /**
     * Tiers by name, ordered by `rank` (small → large). Personas are staffed on a Tier; promotion and demotion
     * move along the ranks. Each Tier lists its Candidates in the order they are tried.
     * The legacy array form (`[{ name, provider, model }]`) is still accepted and migrated on read.
     */
    tiers: Record<string, TierConfig> | TierConfig[]
  }
  /**
   * Per-Endpoint policy, keyed by the harness provider route. Absent key = enabled, not free, unrestricted.
   * `schedule` is the `Endpoint schedule`: an ordered list of `Windows`, first match wins, empty = no limits.
   */
  endpoints: Record<string, { enabled: boolean; free: boolean; displayName: string; schedule: ScheduleWindow[] }>
  /** When an Endpoint counts as Down, and what brings it back. */
  health: {
    /** Qualifying failures in a row before an Endpoint is Down (a missing credential marks it at once). */
    failureThreshold: number
    /** Successful probes in a row before a Down Endpoint is used again. */
    successThreshold: number
    /** How often a Down Endpoint's model list is probed. 0 disables probing. */
    probeIntervalMs: number
    probeTimeoutMs: number
    /** Safety net when probes cannot run: after this long Down, one request is allowed through. */
    downCooldownMs: number
  }
  /**
   * Where embeddings are computed. `local` runs the model in this process (no GPU contention);
   * `openai-compatible` calls a server; `lexical` is the no-model fallback. Deliberately not an Endpoint:
   * embeddings and inference are configured apart. `provider` is the old name for `mode`, migrated on read.
   */
  embeddings: { mode: EmbeddingMode | ''; provider: EmbeddingMode | ''; baseURL?: string; apiKeyEnv?: string; model?: string; cacheDir?: string }
  budget: { defaultRunCapUsd: number; globalCapUsd?: number; defaultRunUsageTokens: number }
  /**
   * Facilitator settings, and the preparation window: `prep*` decides how a meeting scheduled for next week spends the
   * days before it (see `prep.ts`). `prepRounds` 0 derives the round count from the window.
   */
  meeting: {
    maxSpeakersPerTurn: number; replySentences: number; allowCrosstalk: boolean
    prepRounds: number; prepRoundDivisor: number; prepRoundMinSpacingMs: number; prepRoundMaxSpacingMs: number
    prepSpendUsd: number; prepMaxTurns: number; prepConvergedRounds: number
    prepWorkersFromRound: number; prepNoWorkerLastRounds: number; prepRefreshGraceMs: number
    /** The wrap-up turn after a round's research budget is spent: tools closed, write the Pre-read from what you found. */
    prepWrapupTimeoutMs: number
  }
  memory: { reflect: boolean; reviewThreshold: number; /** Where a review started by a persona's count must bring that persona: well below `reviewThreshold`, or the next reflection starts the next review. */ reviewTarget: number; /** After a review ends, how long before the scheduler starts another for the same project. */ reviewCooldownMs: number; staleDays: number; maxPerScope: number; promptChars: number; reflectMinCostUsd: number; reflectShortCostUsd: number; /** How many deferred housekeeping runs (reflections, dream cycles) may execute at once; one of them beside project work. */ housekeepingLanes: number }
  /** `auto`: a stage that recorded a search starts a dream cycle when its gate closes. */
  dream: { auto: boolean }
  /**
   * Who may change a process definition, and how large one may grow. `fromPersonas` false (the default) withholds
   * `companai_propose_process_change` from reflections, so a definition changes only when a person asks for it
   * (`processes.request_change`). `maxDefinitionChars` bounds the YAML a process change may install: the Drone
   * Detection company grew experiment-series from 5.7k to ~98k characters over 194 persona-driven changes while
   * running 125 experiment series, and every stage turn read that text. 0 = unbounded.
   */
  processChanges: { fromPersonas: boolean; maxDefinitionChars: number }
  collaboration: { autoReply: boolean; replyTimeoutMs: number }
  /** Runs execute and gates are proposed without a human click; the human steers, decides when a jury cannot, interrupts. */
  autonomy: boolean
  /** What the autonomy supervisor may do when there is no human at all: decide open gates, unstick runs, start the next run. */
  autonomyPolicy: {
    /** How often the company looks at itself. */
    tickSeconds: number
    /** How long a gate may stay open before the chairman decides it. */
    gateGraceMs: number
    /**
     * How long a question escalated to the human waits before management answers it in the human's place. Days, not
     * the gate's half hour: a question reaches the human because only a person can settle it (a funding act, a fact
     * nobody here has), and at 30 minutes 24 of the 26 that reached the inbox were answered before anyone looked.
     */
    questionGraceMs: number
    /** How often one run may be resumed after it failed before it is left alone. */
    maxRunResumes: number
    /** A run its Endpoint failed waits this long before its first resume, doubling with each resume after. */
    endpointResumeBackoffMs: number
    /** How often one run's cap may be raised, and by how much each time. */
    maxCapRaises: number
    capStepUsd: number
    /** Runs the supervisor may start per project per day. */
    maxRunsPerDay: number
    /** After management says "nothing sensible to start", how long before the project is asked again. */
    nextStepBackoffMs: number
    /** How often one run's `Usage cap` may be doubled after it ran out of tokens, and how far it may go. */
    maxUsageRaises: number
    usageCeilingTokens: number
    /** The `Usage cap` a run the supervisor starts is given. 0 = none (the default): a Free Endpoint is throttled, not capped (ADR 0025); set it only where the tokens cost money. */
    defaultRunUsageTokens: number
    /** After management says the goal is met, how long before the project is asked again unless one of its own runs finishes. */
    goalReachedHoldMs: number
  }
  /** How often a blocked gate may send a stage back for rework before the run stops for the human. */
  /** The secretary joins every project-process jury to check templates and guidelines. */
  secretaryReviews: boolean
  /** How often a stage may be sent back by its gate before the run stops and asks a person. 0 = unbounded. */
  maxReworks: number
  /** Stage artefact digests: after how many versions of one deliverable a stage gets a digest, and how long it may be. */
  artefactDigest: { afterVersions: number; maxChars: number }
  agents: {
    /**
     * Wall clocks for agent turns, in ms. 0 — the default for every one of them — means the turn runs until it is
     * done: a juror, a persona answering a colleague, a meeting turn and a spawned worker are all work, and work cut
     * off mid-thought publishes nothing. What bounds them instead is the context watchdog, the answer ceiling, the
     * Endpoint's Allowance and the Endpoint's own stream idle timeout.
     */
    /** Tool calls one turn may make before its research tools close and it is asked for the result. 0 = unbounded; a box step made 162. */
    maxToolCallsPerTurn: number
    maxParallel: number; stepTimeoutMs: number; juryTimeoutMs: number; askTimeoutMs: number; replyTimeoutMs: number; maxTokens: number
    wrapUpContextFraction: number; wrapUpTimeFraction: number; answerSoftFraction: number; answerCeilingRaiseMax: number
    /** `Compaction`: when a turn shortens its own history rather than being wrapped up (`compaction.ts`). */
    compaction: CompactionSettings
    /** Turns in flight per model provider (steps, replies, votes, meeting turns). Workers spawned from a turn use their own pool so a parent waiting on its worker never blocks it. */
    maxConcurrentPerProvider: number; workerConcurrentPerProvider: number
    /** A spawned worker's wall clock. Longer than a step: it browses, downloads and reads before it can answer. */
    workerTimeoutMs: number
    /** The background floor: a background turn waiting longer than this is admitted ahead of the foreground queue, so the company's own work never starves. */
    backgroundFloorMs: number
    /** How many messages a persona may answer in one gap between step groups. The rest wait for the next gap; the step prompt shows them in its inbox anyway. */
    replyDrainPerGap: number
    /**
     * The `Sampler` the company chooses for every model call that names none of its own — agent turns included,
     * carried on the session for an agent turn, and applied at the `llm/stream` waterfall for everything else. Unset
     * leaves it to whatever the Endpoint was configured with, which is a setting nobody here chose and nobody
     * here records a change to; a `Trace` says which of the two produced it (`sampler_pinned`).
     *
     * All four reach the wire as far as each endpoint's API takes them (ADR 0040), and a `Trace` records what was
     * actually sent.
     */
    temperature?: number
    topP?: number
    topK?: number
    seed?: number
  }
  /** Gate types: default jury, who may decide, risk. Keys are the DSL gate types; values override the domain defaults. */
  gates: Record<string, { jury: string[]; deciders: string[]; risk: string }>
  /** Jury roster when a gate names none. */
  defaultJury: string[]
  /**
   * Which role the company speaks as when a call needs one and no actor is named — asking the jury, an agent tool
   * that decides on the company's behalf. Not the console human: a human decides as `human`, which no
   * author≠reviewer rule can refuse and which the audit records as a person rather than as a role.
   */
  roles: { humanDecidesAs: string; defaultAddressee: string; staffer: string }
  /** After a restart, re-fire pending jury decisions and re-execute autonomous runs the restart interrupted. `COMPANAI_RESUME_ON_RESTART=0` overrides (dev restarts). */
  resumeOnRestart: boolean
  /** Who is at the console: the headers the authenticating proxy sets, and the group that makes an Operator an Admin. */
  identity: { enabled: boolean; userHeader: string; displayHeader: string; groupsHeader: string; adminGroup: string; logoutUrl: string }
  /** Legacy list of free provider names; migrated into `endpoints.<route>.free` on read. */
  freeProviders: string[]
  /** The `Company time zone`, an IANA zone. */
  companyTimeZone: string
  /** Seconds between SLA scans. */
  slaTickSeconds: number
  /** Directory the step agents use as cwd (sandbox for bash/edit tools). */
  workspaceDir: string
  /** Root for project folders (`<projectsDir>/<project-id>--<slug>`); default `<dataDir>/projects`. */
  projectsDir: string
}

// Schemastery materializes absent nested objects as {}, so routes are all-optional strings; empty = absent (normalized in core).
const route = z.object({ provider: z.string().default(''), model: z.string().default('') })
const candidate = z.object({ endpoint: z.string().required(), model: z.string().required() })
const tier = z.object({
  name: z.string().default(''),
  rank: z.number().default(0),
  description: z.string().default(''),
  candidates: z.array(candidate).default([]),
  /** Legacy single-route form of a tier; read as a one-Candidate list. */
  provider: z.string().default(''),
  model: z.string().default(''),
})

/** One `Window` of an `Endpoint schedule`. Times are local `HH:MM`; `to` at or before `from` runs past midnight. */
const scheduleWindow = z.object({
  /** Days the Window opens on; empty is every day. */
  days: z.array(z.union(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const)).default([]),
  from: z.string().default('00:00'),
  to: z.string().default('24:00'),
  /** The Endpoint is not used while this Window is in force. */
  closed: z.boolean().default(false),
  /** Tokens per minute; 0 is unlimited. Reaching it makes a turn wait. */
  rate: z.number().min(0).default(0),
  /** Tokens for one occurrence of the Window; 0 is unlimited. Spending it makes the Endpoint Exhausted. */
  total: z.number().min(0).default(0),
  /** Turns at once while the Window holds; 0 leaves the Endpoint pool width in charge. */
  concurrency: z.number().min(0).default(0),
  label: z.string().default(''),
})

/**
 * The plugin's configuration, as the Loader validates it.
 *
 * Every field the console may change while the company runs is `.volatile()`: the Loader hands back a stable
 * reference per field rather than a value, and a committed edit reaches the next read of that reference without
 * remounting the plugin (the harness's profile-owned live configuration). Everything else is read once — the
 * directories a company is opened from, and the fields whose effect is a restart — and is left plain.
 *
 * Nothing in the company reads this shape. {@link configSnapshot} turns it back into a plain {@link Config}, which
 * is what every call site has always held; the references are re-read there, once, on each snapshot.
 */
export const Config: z<Config, LiveConfig> = z.object({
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
    defaultTier: z.string().default(''),
    utilityTier: z.string().default(''),
    // A dict keyed by tier name is what the settings window writes (a dict key is path-addressable, an array index
    // is not); the array form is the shape the patch rows used before and is migrated by `resolveModels`.
    tiers: z.union([z.dict(tier), z.array(tier)]).default({} as never),
  }).default({} as never).volatile(),
  endpoints: z.dict(z.object({
    enabled: z.boolean().default(true),
    free: z.boolean().default(false),
    displayName: z.string().default(''),
    schedule: z.array(scheduleWindow).default([]),
  })).default({} as never).volatile(),
  health: z.object({
    failureThreshold: z.number().default(2),
    successThreshold: z.number().default(1),
    probeIntervalMs: z.number().default(30_000),
    probeTimeoutMs: z.number().default(5_000),
    downCooldownMs: z.number().default(300_000),
  }).default({} as never).volatile(),
  embeddings: z.object({
    mode: z.union(['local', 'openai-compatible', 'lexical', '']).default(''),
    /** Old name for `mode`; still read when `mode` is empty. */
    provider: z.union(['local', 'openai-compatible', 'lexical', '']).default(''),
    baseURL: z.string(),
    apiKeyEnv: z.string(),
    model: z.string(),
    /** Where the in-process model is cached on disk (default: the transformers cache). */
    cacheDir: z.string(),
  }).default({} as never),
  budget: z.object({
    defaultRunCapUsd: z.number().default(10),
    globalCapUsd: z.number(),
    /**
     * The `Usage cap` a run gets when it was started without one: the tokens it may spend before it stops. 0 —
     * the default — is unlimited, which is what a run on a `Free Endpoint` gets: the hardware is the company's
     * own, so what rations it is the Endpoint's `Allowance`, a throttle that slows the work rather than a wall
     * that ends it. A cap is still worth setting per run on a paid route or on an experiment somebody wants
     * bounded (ADR 0025 supersedes the cap half of ADR 0016).
     */
    defaultRunUsageTokens: z.number().min(0).default(0),
  }).default({ defaultRunCapUsd: 10 } as never).volatile(),
  meeting: z.object({
    maxSpeakersPerTurn: z.number().default(2), replySentences: z.number().default(2), allowCrosstalk: z.boolean().default(true),
    /** Rounds of preparation; 0 = as many as the window carries. */
    prepRounds: z.number().default(0),
    /** The window is cut into `window / divisor`, clamped between the two spacings. */
    prepRoundDivisor: z.number().default(12),
    prepRoundMinSpacingMs: z.number().default(900_000),
    prepRoundMaxSpacingMs: z.number().default(43_200_000),
    /** Preparation stops when a meeting's Spend passes this. A Free Endpoint never reaches it — that is what the turn ceiling is for. */
    prepSpendUsd: z.number().default(2),
    prepMaxTurns: z.number().default(400),
    /** `no_change` this many rounds in a row and a persona is left out of the following ones. */
    prepConvergedRounds: z.number().default(2),
    prepWorkersFromRound: z.number().default(2),
    prepNoWorkerLastRounds: z.number().default(2),
    /** A meeting nobody started refreshes its pre-reads once per grace. */
    prepRefreshGraceMs: z.number().default(86_400_000),
    /** The wrap-up turn's own wall clock. A local 27B writing a Pre-read from a full context needs more than the two and a half minutes this used to get. */
    prepWrapupTimeoutMs: z.number().default(300_000),
  }).default({ maxSpeakersPerTurn: 2, replySentences: 2, allowCrosstalk: true } as never).volatile(),
  memory: z.object({ reflect: z.boolean().default(true), reviewThreshold: z.number().default(40), reviewTarget: z.number().min(0).default(30), reviewCooldownMs: z.number().min(0).default(12 * 3600_000), staleDays: z.number().default(60), maxPerScope: z.number().default(5), promptChars: z.number().default(3000), reflectMinCostUsd: z.number().default(0.05), reflectShortCostUsd: z.number().default(0.5), housekeepingLanes: z.number().min(0).default(2) }).default({} as never).volatile(),
  dream: z.object({ auto: z.boolean().default(true) }).default({} as never).volatile(),
  processChanges: z.object({ fromPersonas: z.boolean().default(false), maxDefinitionChars: z.number().min(0).default(24000) }).default({} as never).volatile(),
  collaboration: z.object({ autoReply: z.boolean().default(true), replyTimeoutMs: z.number().min(0).default(0) }).default({} as never).volatile(),
  autonomy: z.boolean().default(true).volatile(),
  autonomyPolicy: z.object({
    tickSeconds: z.number().default(120),
    gateGraceMs: z.number().default(1_800_000),
    questionGraceMs: z.number().min(0).default(3 * 24 * 3600_000),
    maxRunResumes: z.number().default(3),
    endpointResumeBackoffMs: z.number().min(0).default(600_000),
    maxCapRaises: z.number().default(2),
    capStepUsd: z.number().default(5),
    maxRunsPerDay: z.number().default(8),
    nextStepBackoffMs: z.number().default(900_000),
    maxUsageRaises: z.number().default(2),
    usageCeilingTokens: z.number().default(16_000_000),
    defaultRunUsageTokens: z.number().min(0).default(0),
    goalReachedHoldMs: z.number().min(0).default(6 * 3600_000),
  }).default({} as never).volatile(),
  secretaryReviews: z.boolean().default(true).volatile(),
  maxReworks: z.number().min(0).default(3).volatile(),
  artefactDigest: z.object({ afterVersions: z.number().min(2).default(4), maxChars: z.number().default(2_000) }).default({} as never).volatile(),
  agents: z.object({ maxParallel: z.number().default(4), maxToolCallsPerTurn: z.number().min(0).default(80), stepTimeoutMs: z.number().min(0).default(0), juryTimeoutMs: z.number().min(0).default(0), askTimeoutMs: z.number().min(0).default(0), replyTimeoutMs: z.number().min(0).default(0), /** Fallback `Answer ceiling` for an Endpoint that reports no maximum of its own. Where one is reported, the model's own number wins. */
    maxTokens: z.number().default(16_384), maxConcurrentPerProvider: z.number().default(4), workerConcurrentPerProvider: z.number().default(2), workerTimeoutMs: z.number().min(0).default(0), backgroundFloorMs: z.number().default(DEFAULT_BACKGROUND_FLOOR_MS), replyDrainPerGap: z.number().min(0).default(3),
    /**
     * When a turn's tools are closed and the persona is asked for its result: at this share of the model's context
     * window, and at this share of the turn's wall clock. Both exist because a runaway step used to end as a refused
     * request or a cancelled turn, publishing nothing at all.
     */
    wrapUpContextFraction: z.number().min(0.1).max(0.99).default(0.8),
    wrapUpTimeFraction: z.number().min(0.1).max(0.99).default(0.8),
    /**
     * The soft `Answer ceiling`: at this share of it a persona is told that its next answer may be cut off, and how
     * to ask for a higher one. `answerCeilingRaiseMax` is how many times the staffed ceiling it may raise itself to —
     * 1 takes the tool away.
     */
    answerSoftFraction: z.number().min(0.1).max(0.99).default(0.9),
    answerCeilingRaiseMax: z.number().min(1).default(4),
    /**
     * `Compaction`: what a turn does before it is wrapped up. At `contextFraction` of the room one request has, the
     * oldest tool results are replaced by a `Stub` and the step carries on; `wrapUpContextFraction` above is the
     * share at which it stops instead. Compaction has to trigger well below it, because the loop derives a
     * request's messages before the pass runs and a pass therefore reaches the request after the one that
     * triggered it (`compaction.ts`).
     */
    compaction: z.object({
      enabled: z.boolean().default(true),
      contextFraction: z.number().min(0.1).max(0.99).default(0.7),
      /** Where a pass tries to get back to. Below `contextFraction`, or a pass would have nothing to free. */
      targetFraction: z.number().min(0.05).max(0.99).default(0.5),
      /** A pass that frees less than this is a pass with nothing left to take: the turn wraps up instead. */
      minFreedChars: z.number().default(2_000),
      /** Results this size or smaller are left alone: the stub would cost more than the body saves. */
      minBodyChars: z.number().default(1_000),
      /** The most recent results are never elided — they are what the persona is working with. */
      protectRecent: z.number().min(0).default(3),
      protectRecentMaxChars: z.number().default(12_000),
      protectRecentReasoning: z.number().min(0).default(2),
      /** Bodies at least this long are worth a summarizing `Direct call` on the utility tier. */
      summarizeMinChars: z.number().default(4_000),
      /** How many elided results one turn may read back, and how much of one it gets. */
      maxRecallCalls: z.number().min(0).default(2),
      recallSliceChars: z.number().default(4_000),
      /** How many summarizing `Direct call`s one pass may make: the persona's own request waits behind them. */
      maxSummaries: z.number().min(0).default(3),
    }).default({} as never),
    temperature: z.number(),
    topP: z.number(),
    topK: z.number(),
    seed: z.number(),
  }).default({} as never).volatile(),
  resumeOnRestart: z.boolean().default(true),
  /**
   * Who is at the console. Authentication happens in front of the harness (ADR 0017); these are the headers the
   * authenticating proxy is trusted to set, which is safe only while nothing but the proxy can reach the port.
   * Off — the default, and what a dev checkout runs — means one unnamed seat and no admin distinction.
   */
  identity: z.object({
    enabled: z.boolean().default(false),
    userHeader: z.string().default('remote-user'),
    displayHeader: z.string().default('remote-name'),
    groupsHeader: z.string().default('remote-groups'),
    adminGroup: z.string().default('companai-admins'),
    logoutUrl: z.string().default('/logout'),
  }).default({} as never).volatile(),
  gates: z.dict(z.object({ jury: z.array(z.string()).default([]), deciders: z.array(z.string()).default([]), risk: z.string().default('medium') })).default({} as never).volatile(),
  defaultJury: z.array(z.string()).default(['budget', 'scientific', 'engineering', 'business']).volatile(),
  roles: z.object({ humanDecidesAs: z.string().default('chairman'), defaultAddressee: z.string().default('management'), staffer: z.string().default('budget') }).default({} as never).volatile(),
  freeProviders: z.array(z.string()).default(['lmstudio']).volatile(),
  /**
   * The `Company time zone`: the IANA zone every Timetable and Hold reads its dates and times in, unless an entry
   * names its own. Never the machine's clock — the box and a laptop may disagree, and "09:00" must survive DST.
   */
  companyTimeZone: z.string().default('Europe/Vienna').volatile(),
  slaTickSeconds: z.number().default(60),
  workspaceDir: z.string().default(''),
  projectsDir: z.string().default(''),
})
/** Config fields that change while the company runs, held as references the Loader keeps current. */
export const LIVE_FIELDS = ['models', 'endpoints', 'health', 'budget', 'meeting', 'memory', 'dream', 'processChanges', 'collaboration', 'autonomy', 'autonomyPolicy', 'secretaryReviews', 'maxReworks', 'artefactDigest', 'agents', 'identity', 'gates', 'defaultJury', 'roles', 'freeProviders', 'companyTimeZone'] as const

/** The Loader's own view: the plain fields, plus one stable reference per live field. */
export type LiveConfig = Omit<Config, typeof LIVE_FIELDS[number]> & { [K in typeof LIVE_FIELDS[number]]: Volatile<Config[K]> }

/**
 * Read every live reference once and hand back the plain configuration the company is written against.
 *
 * A reference returns the same frozen snapshot until the value behind it changes, so a caller that holds the
 * result can tell a changed configuration from an unchanged one by identity, without comparing any of it.
 */
/**
 * Validate one configuration and read it straight back as a plain snapshot.
 *
 * What the Loader does in two steps, for a caller that holds the whole input and wants the whole value: a test, or
 * anything outside the plugin's own lifecycle. Inside it, the two steps stay apart — the references are what make a
 * committed edit visible without a remount.
 */
export function plainConfig(input: unknown): Config {
  return configSnapshot(Config(input as never))
}

export function configSnapshot(live: LiveConfig): Config {
  const out = { ...live } as Record<string, unknown>
  for (const field of LIVE_FIELDS) out[field] = (live[field] as Volatile<unknown>).get()
  return out as unknown as Config
}


export interface ResolvedModels {
  /** Head route of the default tier; the route the plain calls use. */
  primary: ModelRoute
  /** Second Candidate of the default tier, when there is one — what a failed primary falls over to. */
  fallback?: ModelRoute
  /** Head route of the utility tier. */
  utility?: ModelRoute
  /** Ordered small → large by rank. */
  tiers: ModelTier[]
  defaultTier: ModelTier
  utilityTier: ModelTier
}

/** Tier entries as written, normalized to `{ key, cfg }` pairs from either the dict or the legacy array form. */
function tierEntries(tiers: Config['models']['tiers']): { key: string; cfg: TierConfig; order: number }[] {
  if (Array.isArray(tiers)) return tiers.map((cfg, i) => ({ key: cfg.name ?? `tier-${i + 1}`, cfg, order: i + 1 }))
  return Object.entries(tiers ?? {}).map(([key, cfg], i) => ({ key, cfg, order: i + 1 }))
}

const sameRoute = (a: ModelRoute, b: ModelRoute): boolean => a.provider === b.provider && a.model === b.model

/**
 * Resolve the routing table from either config shape.
 *
 * A Tier's Candidates are `{ endpoint, model }` pairs; a Tier written the old way (`provider` + `model`,
 * no `candidates`) reads as a one-Candidate list, and a config with no Tiers at all is built from the legacy
 * `models.primary` / `models.fallback` routes. The legacy `fallback` route, when it names something the default
 * tier does not already list, is appended to that tier's Candidates — which is where a fallback now lives.
 */
export function resolveModels(models: Config['models']): ResolvedModels {
  const has = (r: ModelRoute | undefined): r is ModelRoute => Boolean(r && r.provider && r.model)
  const tiers: ModelTier[] = tierEntries(models.tiers).map(({ key, cfg, order }) => {
    const candidates: ModelRoute[] = (cfg.candidates ?? []).filter(c => c.endpoint && c.model).map(c => ({ provider: c.endpoint, model: c.model }))
    if (!candidates.length && cfg.provider && cfg.model) candidates.push({ provider: cfg.provider, model: cfg.model })
    const name = cfg.name || key
    return { name, rank: cfg.rank || order, ...(cfg.description ? { description: cfg.description } : {}), candidates, provider: candidates[0]?.provider ?? '', model: candidates[0]?.model ?? '' }
  }).filter(t => t.candidates.length > 0).sort((a, b) => a.rank - b.rank)

  if (!tiers.length) {
    if (!has(models.primary)) throw new Error('companai config: no model tiers — set models.tiers, or models.primary.provider and models.primary.model')
    const candidates = [models.primary, ...(has(models.fallback) && !sameRoute(models.fallback, models.primary) ? [models.fallback] : [])]
    tiers.push({ name: 'default', rank: 1, candidates, provider: candidates[0]!.provider, model: candidates[0]!.model })
  }

  const byName = (name: string): ModelTier | undefined => (name ? tiers.find(t => t.name === name) : undefined)
  const holding = (route: ModelRoute | undefined): ModelTier | undefined => (has(route) ? tiers.find(t => t.candidates.some(c => sameRoute(c, route))) : undefined)
  const defaultTier = byName(models.defaultTier) ?? holding(models.primary) ?? tiers[0]!
  const utilityTier = byName(models.utilityTier) ?? holding(models.utility) ?? defaultTier

  // The legacy fallback route is a Candidate of the default tier, appended when the tiers do not name it already.
  if (has(models.fallback) && !defaultTier.candidates.some(c => sameRoute(c, models.fallback))) defaultTier.candidates.push(models.fallback)

  const fallback = defaultTier.candidates[1]
  const utility = has(models.utility) ? models.utility : utilityTier.candidates[0]
  return {
    primary: defaultTier.candidates[0]!,
    ...(fallback ? { fallback } : {}),
    ...(utility ? { utility } : {}),
    tiers, defaultTier, utilityTier,
  }
}

/**
 * Per-Endpoint policy for one route: the `endpoints` map, with the legacy `freeProviders` list read as
 * `free: true`. An Endpoint nobody wrote a row for is enabled and metered.
 */
export function endpointPolicy(config: Pick<Config, 'endpoints' | 'freeProviders'>, route: string): EndpointPolicy {
  const row = config.endpoints?.[route]
  // The two sources are OR-ed, not overridden: the schema materializes `free: false` on every row, so `??` would
  // make any row at all silence the legacy list and start metering local tokens — which blocks runs on a budget
  // cap for hardware that costs nothing. To stop treating a route as free, take it out of `freeProviders`.
  const free = (row?.free ?? false) || config.freeProviders.includes(route)
  return { enabled: row?.enabled ?? true, free, ...(row?.displayName ? { displayName: row.displayName } : {}), schedule: endpointSchedule(row?.schedule) }
}

/**
 * A schedule as the Allowances read it. A closed Window carrying limits is a contradiction — "do not use this
 * Endpoint" and "use it this hard" — and the closed half wins, because that is the half somebody made a promise
 * about; the numbers are dropped so the console cannot show a rate on a Window that admits nothing.
 */
export function endpointSchedule(schedule: ScheduleWindow[] | undefined): ScheduleWindow[] {
  return (schedule ?? []).map(w => (w.closed ? { ...w, rate: 0, total: 0, concurrency: 0 } : w))
}

/** Every Endpoint route CompanAI knows about: the ones a Tier names, plus the ones a policy row names. */
export function endpointRoutes(config: Pick<Config, 'endpoints' | 'freeProviders'>, models: ResolvedModels): string[] {
  const routes = new Set<string>()
  for (const tier of models.tiers) for (const c of tier.candidates) routes.add(c.provider)
  for (const route of Object.keys(config.endpoints ?? {})) routes.add(route)
  for (const route of config.freeProviders) routes.add(route)
  return [...routes].sort()
}

/** `mode`, with the old `provider` field read when `mode` is empty. */
export function embeddingMode(embeddings: Config['embeddings']): EmbeddingMode {
  return embeddings.mode || embeddings.provider || 'lexical'
}
