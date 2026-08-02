// apps/api/services/policy/meso.js
//
// Multiple Equivalent Simultaneous Offers. docs/NEGOTIATION-ENGINE.md
// §"MESO": two or three packages of equal utility to us but different
// shape, presented when the supplier resists. It concedes nothing and it
// reveals which issue the supplier actually cares about, from which
// package they reach for.
//
// Constructed in UTILITY space, not value space. To hold the weighted
// package utility constant while shifting shape, give up `shift` bp on
// one issue and recover `shift * w_k / (W - w_k)` bp spread across the
// rest — that identity is exact by construction, whereas nudging raw
// prices and hoping the weighted sum lands in the same place is not.
//
// Requires at least two issues. A single-issue negotiation has no shape
// to vary, so generateMesoPackages returns an empty array and the caller
// falls through to another move rather than presenting one "choice".

import { issueUtilityBp, packageUtilityBp, valueForIssueUtilityBp } from './utility.js';
import { clampToFloor } from './concession.js';

/** How far each variant leans, in utility bp, before compensation. */
const DEFAULT_SHIFT_BP = 1200;

/** A package whose utility drifts further than this from the base is dropped. */
const EQUIVALENCE_TOLERANCE_BP = 150;

/**
 * @param issues  current issue rows
 * @param baseValues  { [issueKey]: value } — the package to vary around
 * @returns array of { label, values, utilityBp } of length 0..3
 */
export function generateMesoPackages(issues, baseValues, { shiftBp = DEFAULT_SHIFT_BP } = {}) {
  if (issues.length < 2) return [];

  const baseUtility = packageUtilityBp(issues, (i) => baseValues[i.issueKey]);
  if (baseUtility === null) return [];

  const weightOf = (i) => (i.weightBp > 0 ? i.weightBp : 1);
  const totalWeight = issues.reduce((sum, i) => sum + weightOf(i), 0);

  const packages = [];

  for (const lead of issues) {
    const leadWeight = weightOf(lead);
    const othersWeight = totalWeight - leadWeight;
    if (othersWeight <= 0) continue;

    // Concede `shiftBp` on the lead issue, recover it across the others
    // in proportion to their weight so the weighted sum is unchanged.
    const recovery = (shiftBp * leadWeight) / othersWeight;

    const values = {};
    let clamped = false;

    for (const issue of issues) {
      const baseU = issueUtilityBp(issue, baseValues[issue.issueKey]);
      if (baseU === null) return [];

      const targetU = issue.issueKey === lead.issueKey ? baseU - shiftBp : baseU + recovery;
      const raw = valueForIssueUtilityBp(issue, targetU);
      const value = clampToFloor(issue, raw);
      if (value !== raw) clamped = true;
      values[issue.issueKey] = value;
    }

    const utilityBp = packageUtilityBp(issues, (i) => values[i.issueKey]);
    if (utilityBp === null) continue;

    // Clamping to a floor can only have made the package better for us,
    // never worse — but a package that drifted outside the equivalence
    // band is no longer an equivalent offer, and presenting it as one
    // would be a real concession disguised as a choice.
    if (Math.abs(utilityBp - baseUtility) > EQUIVALENCE_TOLERANCE_BP) continue;

    packages.push({
      label: `lean_${lead.issueKey}`,
      leadIssueKey: lead.issueKey,
      values,
      utilityBp,
      clamped,
    });

    if (packages.length === 3) break;
  }

  // One package is not a MESO — it is just an offer. Two is the minimum
  // that reveals a preference.
  return packages.length >= 2 ? packages : [];
}
