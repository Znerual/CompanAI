/**
 * Rating — what a person says about the work, as a comparison rather than a score.
 *
 * A `Gate` says whether work may go on. A Rating says which of two pieces of work was better, which is a
 * different question and the only one a preference dataset can use directly. It is deliberately not a star
 * rating: one rater cannot calibrate a five-point scale, and nothing downstream needs them to — what a
 * preference pair needs is an order between two things, and what the rest needs is who said so.
 *
 * A Rating with no `rejected_id` is a bare endorsement: this work was good. It is weaker evidence and it is kept
 * separately for that reason, not folded into the comparisons.
 */
import { z } from 'zod'

/** Who said it. `human` is a person at the console; everything else is the company judging its own work. */
export const RatingProvenance = z.enum(['human', 'role', 'policy'])
export type RatingProvenance = z.infer<typeof RatingProvenance>

export const Rating = z.object({
  id: z.string(),
  /** The artefact the rater preferred, or simply endorsed. */
  preferred_id: z.string(),
  /** What it was preferred over. Absent when the rater endorsed one artefact with nothing to compare it to. */
  rejected_id: z.string().optional(),
  /** Why, in the rater's own words. Empty is allowed; a reason is what makes the pair teachable. */
  reason: z.string().default(''),
  rated_by: z.string(),
  provenance: RatingProvenance,
  run_id: z.string().optional(),
  stage_id: z.string().optional(),
  project_id: z.string().optional(),
  created_at: z.number(),
})
export type Rating = z.infer<typeof Rating>

/**
 * Who a decider is, in the words `Label provenance` uses. The console records its own decisions as `human`
 * (and `human:<name>` when the seat is named); a role instance id is a persona; `policy` is the company's own rule.
 */
export function ratingProvenance(ratedBy: string): RatingProvenance {
  if (ratedBy === 'human' || ratedBy.startsWith('human:')) return 'human'
  if (ratedBy === 'policy' || ratedBy.startsWith('policy:')) return 'policy'
  return 'role'
}

/** A Rating that orders two artefacts — the only shape a preference pair can be built from. */
export function isComparison(rating: Rating): rating is Rating & { rejected_id: string } {
  return rating.rejected_id !== undefined
}
