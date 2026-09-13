/**
 * Counts the preference pairs the company has already produced, without writing anything.
 *
 * A pair is one stage judged twice: an Attempt that a gate blocked, and the Attempt that followed it and was
 * approved. The blocked one is the rejected side, the approved one is the chosen side, and the blocking
 * decision's reason is why. Nothing here is derived from a Trace — this reads only what runs, stage runs,
 * decisions and artefacts already hold, which is the point: it says whether the dataset exists before any
 * trace capture is built.
 *
 * Usage: node scripts/rework-pairs.mjs [--db <path>] [--json <out>] [--human-only]
 */
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const dbPath = resolve(flag('--db', 'dsh_home/companai/companai.sqlite'))
const jsonOut = flag('--json', null)
const humanOnly = argv.includes('--human-only')

const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = table => {
  try {
    return db.prepare(`SELECT data FROM ${table}`).all().map(r => JSON.parse(r.data))
  } catch {
    return []
  }
}

const runs = new Map(rows('runs').map(r => [r.id, r]))
const artefacts = new Map(rows('artefacts').map(a => [a.id, a]))
const stageRuns = rows('stage_runs')
const decisions = rows('decisions')

/** Stage runs and decisions both belong to one stage of one run; that pair is the key everything groups by. */
const key = r => `${r.run_id} ${r.stage_id}`
const groupBy = (list, fn) => {
  const out = new Map()
  for (const item of list) {
    const k = fn(item)
    const bucket = out.get(k)
    if (bucket) bucket.push(item)
    else out.set(k, [item])
  }
  return out
}

const attemptsByStage = groupBy(stageRuns, key)
const decisionsByStage = groupBy(decisions, key)
for (const list of attemptsByStage.values()) list.sort((a, b) => a.attempt - b.attempt)
for (const list of decisionsByStage.values()) list.sort((a, b) => a.created_at - b.created_at)

/**
 * A decision carries no attempt number, so an attempt claims the first decision of its stage that was taken
 * after it started and before the next attempt did. An attempt that claims none was never judged.
 */
function judge(attempt, next, pool, taken) {
  const until = next ? next.started_at : Infinity
  for (const d of pool) {
    if (taken.has(d.id)) continue
    if (d.created_at < attempt.started_at || d.created_at >= until) continue
    taken.add(d.id)
    return d
  }
  return null
}

const BLOCKING = new Set(['blocked', 'amended'])
const APPROVING = new Set(['approved', 'auto_approved'])
/**
 * A human wrote this decision. The console records its own decisions as `human` (api.ts:87, and `human:<name>`
 * when the seat is named); everything else is a role instance, a jury, or policy — the company judging its own
 * work, which is a label the company must be able to filter out before it learns from it.
 */
const isHuman = d => d.decided_by === 'human' || d.decided_by.startsWith('human:')

const pairs = []
const stats = {
  runs: runs.size, stages: attemptsByStage.size, attempts: stageRuns.length,
  decisions: decisions.length, judged: 0, unjudged: 0,
  outcomes: {}, deciders: {}, reworked_stages: 0,
  pairs_total: 0, pairs_human_blocked: 0, pairs_with_artefacts_both_sides: 0,
  pairs_with_reason: 0,
}

for (const [k, list] of attemptsByStage) {
  if (list.length > 1) stats.reworked_stages++
  const pool = decisionsByStage.get(k) ?? []
  const taken = new Set()
  const judged = list.map((a, i) => ({ attempt: a, decision: judge(a, list[i + 1], pool, taken) }))
  for (const j of judged) {
    if (j.decision) {
      stats.judged++
      stats.outcomes[j.decision.outcome] = (stats.outcomes[j.decision.outcome] ?? 0) + 1
      stats.deciders[j.decision.decided_by] = (stats.deciders[j.decision.decided_by] ?? 0) + 1
    } else stats.unjudged++
  }
  for (let i = 0; i + 1 < judged.length; i++) {
    const rejected = judged[i]
    const chosen = judged[i + 1]
    if (!rejected.decision || !chosen.decision) continue
    if (!BLOCKING.has(rejected.decision.outcome)) continue
    if (!APPROVING.has(chosen.decision.outcome)) continue
    const human = isHuman(rejected.decision)
    if (humanOnly && !human) continue
    const jury = rejected.decision.jury
    const fixes = Array.isArray(jury?.votes) ? jury.votes.map(v => v.fix).filter(Boolean) : []
    const bothSides = rejected.attempt.artefact_ids.length > 0 && chosen.attempt.artefact_ids.length > 0
    const run = runs.get(rejected.attempt.run_id)
    pairs.push({
      run_id: rejected.attempt.run_id,
      process_id: run?.process_id ?? null,
      process_version: run?.process_version ?? null,
      project_id: run?.project_id ?? null,
      stage_id: rejected.attempt.stage_id,
      rejected: {
        stage_run_id: rejected.attempt.id, attempt: rejected.attempt.attempt,
        artefact_ids: rejected.attempt.artefact_ids,
        titles: rejected.attempt.artefact_ids.map(id => artefacts.get(id)?.title ?? null),
      },
      chosen: {
        stage_run_id: chosen.attempt.id, attempt: chosen.attempt.attempt,
        artefact_ids: chosen.attempt.artefact_ids,
        titles: chosen.attempt.artefact_ids.map(id => artefacts.get(id)?.title ?? null),
      },
      reason: rejected.decision.reason,
      fixes,
      // Label provenance: a pair blocked by the company teaches the company its own opinion.
      decided_by: rejected.decision.decided_by,
      human,
      decided_at: rejected.decision.created_at,
    })
    stats.pairs_total++
    if (human) stats.pairs_human_blocked++
    if (bothSides) stats.pairs_with_artefacts_both_sides++
    if (rejected.decision.reason || fixes.length) stats.pairs_with_reason++
  }
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}%` : 'n/a')
console.log(`db                             ${dbPath}`)
console.log(`runs / stages / attempts       ${stats.runs} / ${stats.stages} / ${stats.attempts}`)
console.log(`stages reworked at least once  ${stats.reworked_stages} (${pct(stats.reworked_stages, stats.stages)} of stages)`)
console.log(`attempts judged / unjudged     ${stats.judged} / ${stats.unjudged}`)
console.log(`outcomes                       ${JSON.stringify(stats.outcomes)}`)
console.log(`deciders                       ${JSON.stringify(stats.deciders)}`)
console.log('')
console.log(`PAIRS (blocked attempt, then approved redo)  ${stats.pairs_total}`)
console.log(`  blocked by a human                         ${stats.pairs_human_blocked}`)
console.log(`  with artefacts on both sides               ${stats.pairs_with_artefacts_both_sides}`)
console.log(`  with a written reason or fix               ${stats.pairs_with_reason}`)

if (jsonOut) {
  writeFileSync(resolve(jsonOut), JSON.stringify({ stats, pairs }, null, 2))
  console.log(`\nwrote ${pairs.length} pairs to ${resolve(jsonOut)}`)
}
