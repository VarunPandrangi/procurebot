// apps/api/services/policy/utility.js
//
// Multi-issue weighted utility. Pure arithmetic over numbers — no LLM, no
// database, no message text.
//
// THE ZERO POINT. Per-issue utility is 10000 bp at the buyer's target and
// 0 bp at `refValue = quotedValue ?? walkAwayValue` — the supplier's own
// opening quote, i.e. what the buyer would get by not negotiating at all.
// The alternative (0 at the walk-away) was rejected for a concrete
// reason: db/schema.js defines negotiations.utilityAtAllFloorsBp as "the
// utility of the package that sits exactly at every per-issue floor" and
// states it "may be negative". Anchoring zero at the floor makes that
// column identically zero for every negotiation ever created, which would
// make the wizard warning it exists to power impossible. Anchoring at the
// quote makes it a real number: negative exactly when a buyer has set
// floors worse than the price the supplier already offered, which is the
// misconfiguration worth warning about before a supplier is contacted.
//
// A consequence worth stating plainly: utility above 10000 is possible
// (better than target) and below 0 is possible (worse than the opening
// quote). Neither is an error. Values are clamped only at +/-30000 to
// keep bad imported data from producing meaningless magnitudes.

import { UTILITY_AT_TARGET_BP } from '@procurebot/shared';

export const UTILITY_FN_VERSION = 'utility-v1';

const CLAMP_BP = 30000;

function clamp(bp) {
  const rounded = Math.max(-CLAMP_BP, Math.min(CLAMP_BP, Math.round(bp)));
  // Normalise -0 to 0. Not cosmetic: JSON.stringify(-0) is "0", so a -0
  // in a state snapshot becomes 0 after the round-trip through
  // policy_decisions.stateSnapshot, and a replay would then score a
  // value the original decision did not. Determinism across the JSON
  // boundary is the whole point of that column.
  return rounded === 0 ? 0 : rounded;
}

/** The no-negotiation reference point for an issue. */
export function referenceValue(issue) {
  return issue.quotedValue ?? issue.walkAwayValue;
}

/**
 * Per-issue utility in basis points.
 *
 * Degenerate span (refValue === targetValue) is handled explicitly rather
 * than left to divide-by-zero: the legacy importer sets
 * walkAwayValue = targetValue by design (scripts/import-legacy-sqlite.js
 * documents why it refuses to invent a walk-away), and a quoted value is
 * often absent, so this case reaches the function with real data. It
 * scores a binary 10000/0 — at least as good as target, or not.
 */
export function issueUtilityBp(issue, value) {
  if (value === null || value === undefined) return null;

  const ref = referenceValue(issue);
  const { targetValue, direction } = issue;
  const span = targetValue - ref;

  if (span === 0) {
    const meetsTarget = direction === 'lower_is_better'
      ? value <= targetValue
      : value >= targetValue;
    return meetsTarget ? UTILITY_AT_TARGET_BP : 0;
  }

  // (ref - value) / (ref - target) for lower_is_better; the
  // higher_is_better form is the same expression with both differences
  // negated, so a single formula covers both once span carries the sign.
  return clamp(UTILITY_AT_TARGET_BP * ((value - ref) / span));
}

/**
 * Weighted package utility in basis points.
 *
 * `valueOf(issue)` supplies the value to score for each issue. Issues
 * with no value yet are skipped entirely rather than scored as zero:
 * scoring an unmade offer as "utility 0" would make a partial package
 * look like a bad package, and the acceptance rule would then refuse
 * offers on the strength of terms the supplier has not yet spoken to.
 */
export function packageUtilityBp(issues, valueOf) {
  let weighted = 0;
  let weightSum = 0;

  for (const issue of issues) {
    const u = issueUtilityBp(issue, valueOf(issue));
    if (u === null) continue;
    // A zero-weight issue still has to count for something or a buyer who
    // leaves the default weight at 0 gets a utility of NaN; equal weights
    // are the documented fallback when nothing sums.
    const w = issue.weightBp > 0 ? issue.weightBp : 0;
    weighted += w * u;
    weightSum += w;
  }

  if (weightSum === 0) {
    const scored = issues.map((i) => issueUtilityBp(i, valueOf(i))).filter((u) => u !== null);
    if (scored.length === 0) return null;
    return Math.round(scored.reduce((a, b) => a + b, 0) / scored.length);
  }

  return Math.round(weighted / weightSum);
}

/** Utility of the package sitting exactly at every per-issue floor. */
export function utilityAtAllFloorsBp(issues) {
  return packageUtilityBp(issues, (i) => i.walkAwayValue);
}

/** Utility of the package sitting exactly at every target. */
export function utilityAtAllTargetsBp(issues) {
  return packageUtilityBp(issues, (i) => i.targetValue);
}

/**
 * The value that achieves a given per-issue utility — the inverse of
 * issueUtilityBp. The concession scheduler works in utility space (so
 * issues with different scales stay comparable) and converts back to a
 * concrete number here.
 */
export function valueForIssueUtilityBp(issue, utilityBp) {
  const ref = referenceValue(issue);
  const span = issue.targetValue - ref;
  if (span === 0) return issue.targetValue;
  return Math.round(ref + (span * utilityBp) / UTILITY_AT_TARGET_BP);
}
