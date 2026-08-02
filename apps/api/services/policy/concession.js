// apps/api/services/policy/concession.js
//
// The concession schedule: Boulware curve, diminishing increments, and
// the per-issue floor clamp. Pure arithmetic — numbers in, numbers out.
//
// docs/NEGOTIATION-ENGINE.md asks for three things that do not fully
// agree with one another, and the disagreement is resolved here rather
// than papered over:
//
//   Boulware says concede little early and accelerate toward the
//   deadline. Diminishing increments say every step must be strictly
//   smaller than the last. Near the deadline the curve's step size is
//   growing at exactly the moment the increment rule requires it to
//   shrink.
//
// Resolution: the curve sets the CUMULATIVE position we would like to
// hold at round t; the step is the difference between that and where we
// actually stand; and the step is then clamped to strictly below the
// previous step. The bot therefore falls behind its own Boulware curve in
// the closing rounds and ends up firmer than the curve alone would be.
// That is the safe direction to err — it concedes less, never more — and
// it is a deliberate choice, not an artifact.

import { UTILITY_AT_TARGET_BP } from '@procurebot/shared';
import { valueForIssueUtilityBp } from './utility.js';

/**
 * Fraction of the concession budget the curve says should be spent by
 * elapsed fraction t. α(t) = t^e.
 *
 * e > 1 is Boulware: α stays near zero for most of the negotiation and
 * rises steeply at the end. e = 1 is linear and e < 1 is Conceder — the
 * strategy docs/AUDIT.md N5/N6 measured in production. The profile
 * validator in packages/shared refuses e <= 1, so this function is never
 * legitimately called with one.
 */
export function boulwareFraction(elapsedFraction, exponent) {
  const t = Math.max(0, Math.min(1, elapsedFraction));
  return t ** exponent;
}

/**
 * The opening position: better than target, never at it.
 *
 * "Anchors below target" in docs/NEGOTIATION-ENGINE.md means below in
 * PRICE terms for a lower_is_better issue, which is ABOVE target in
 * utility terms — a lower price is worth more to the buyer. Working in
 * utility space rather than raw value keeps that from inverting on a
 * higher_is_better issue (warranty months, say), where "a better opening"
 * means a larger number.
 */
export function anchorValueFor(issue, profile) {
  return valueForIssueUtilityBp(issue, UTILITY_AT_TARGET_BP + profile.anchorBelowTargetBp);
}

/** Clamp a value so it never sits past the issue's walk-away floor. */
export function clampToFloor(issue, value) {
  return issue.direction === 'lower_is_better'
    ? Math.min(value, issue.walkAwayValue)
    : Math.max(value, issue.walkAwayValue);
}

/**
 * Where the curve says we should stand at this point in the clock,
 * measured from the anchor and bounded by both the concession budget and
 * the floor.
 */
export function scheduledPosition(issue, profile, elapsedFraction) {
  const anchor = anchorValueFor(issue, profile);
  const spend = boulwareFraction(elapsedFraction, profile.boulwareExponent) * issue.concessionBudget;
  const moved = issue.direction === 'lower_is_better' ? anchor + spend : anchor - spend;
  return clampToFloor(issue, Math.round(moved));
}

/** Concession size as basis points of this issue's budget. */
export function magnitudeBpOfBudget(magnitude, budget) {
  if (!budget || budget <= 0) return 0;
  return Math.round((UTILITY_AT_TARGET_BP * magnitude) / budget);
}

/**
 * A concession smaller than this is not made at all — the bot holds
 * instead.
 *
 * This exists because of a genuine interaction between the two rules,
 * caught by test/policy-engine.test.js rather than by reading the code.
 * Boulware's whole point is that early steps are nearly zero; on a 1500-
 * unit budget at 10% of the clock the curve wants to move about 1 unit,
 * which is ~7 bp of budget. Because diminishing increments then require
 * every later step to be STRICTLY SMALLER than that, a single 7 bp
 * opening move would cap every remaining concession for the rest of the
 * negotiation at 6 bp — the bot would be permanently frozen by its own
 * first twitch, and would look like it was haggling in loose change.
 *
 * So: below this threshold there is no concession, there is a hold. The
 * first concession the bot actually makes is a material one, and the
 * diminishing sequence descends from a number that meant something. That
 * is also how a person negotiates — nobody opens by moving 0.07%.
 */
const MIN_CONCESSION_BP = 100;

/**
 * Propose this round's concession on one issue, or null if no legal
 * concession exists.
 *
 * Returns null — never a zero-sized concession — when the curve has
 * nothing to give, when the floor is already reached, when the step
 * would be immaterial, or when the diminishing-increment rule has
 * squeezed the allowance to nothing. A caller that receives null must
 * choose a different move (hold, probe, trade); it must not "concede
 * zero", which would write a meaningless ledger row and reset the
 * reciprocity counter for free.
 */
export function proposeConcession({
  issue, currentValue, profile, elapsedFraction, lastGivenBpOfBudget,
}) {
  const from = currentValue ?? anchorValueFor(issue, profile);
  const scheduled = scheduledPosition(issue, profile, elapsedFraction);

  const raw = Math.abs(scheduled - from);
  if (raw <= 0) return null;

  // Never spend more than the budget has left.
  const remainingBudget = issue.concessionBudget - issue.concessionUsed;
  if (remainingBudget <= 0) return null;

  let magnitude = Math.min(raw, remainingBudget);

  // Diminishing increments, enforced in bp of budget so issues with
  // different scales and budgets remain comparable (db/schema.js's
  // magnitudeBpOfBudget exists for exactly this comparison).
  if (lastGivenBpOfBudget !== null && lastGivenBpOfBudget !== undefined) {
    const allowedBp = lastGivenBpOfBudget - 1;
    if (allowedBp <= 0) return null;
    const allowedMagnitude = Math.floor((allowedBp * issue.concessionBudget) / UTILITY_AT_TARGET_BP);
    if (allowedMagnitude <= 0) return null;
    magnitude = Math.min(magnitude, allowedMagnitude);
  }

  if (magnitude <= 0) return null;

  const toValueRaw = issue.direction === 'lower_is_better' ? from + magnitude : from - magnitude;
  const toValue = clampToFloor(issue, toValueRaw);

  // Clamping may have eaten the whole step (we were already at the floor).
  const finalMagnitude = Math.abs(toValue - from);
  if (finalMagnitude <= 0) return null;

  const bp = magnitudeBpOfBudget(finalMagnitude, issue.concessionBudget);

  // Immaterial steps are held, not made — see MIN_CONCESSION_BP above on
  // why one tiny early move would otherwise cap every later concession.
  if (bp < MIN_CONCESSION_BP) return null;
  if (lastGivenBpOfBudget !== null && lastGivenBpOfBudget !== undefined && bp >= lastGivenBpOfBudget) {
    return null;
  }

  return { fromValue: from, toValue, magnitude: finalMagnitude, magnitudeBpOfBudget: bp };
}

/**
 * Acceptance threshold at elapsed fraction t, decaying from the target's
 * utility toward the floor package's utility.
 *
 *   thr(t) = floorU + (targetU - floorU) * (1 - t^d)
 *
 * At t = 0 the bar is the target itself; at t = 1 it is the floor —
 * anything above walk-away beats no deal once the clock is out, which is
 * correct.
 *
 * The `(1 - t^d)` form is deliberate and was arrived at by fixing a bug:
 * the intuitive-looking `(1 - t)^d` decays FASTER than linear for d > 1
 * (at half time with d = 2 it has already dropped to a quarter of the
 * span), which is the opposite of firm — it would have made the bot
 * accept mediocre packages halfway through. `1 - t^d` is the mirror of
 * the Boulware concession curve α(t) = t^e in this same file: both hold
 * their ground early and give way only as t approaches 1. The acceptance
 * bar and the concession schedule now bend on the same principle instead
 * of fighting each other.
 */
export function acceptanceThresholdBp(floorUtilityBp, elapsedFraction, profile) {
  const t = Math.max(0, Math.min(1, elapsedFraction));
  const span = UTILITY_AT_TARGET_BP - floorUtilityBp;
  return Math.round(floorUtilityBp + span * (1 - t ** profile.acceptanceDecayExponent));
}

/** Earliest round at which acceptance is permitted at all. */
export function minAcceptRound(plannedRounds, profile) {
  return Math.max(2, Math.ceil(plannedRounds * profile.minAcceptRoundFraction));
}
