// packages/shared/negotiation-policy.js
//
// The move vocabulary and the numeric profiles that shape the concession
// curve. In packages/shared, not apps/api/services/policy/, for one
// reason: the web wizard lets a buyer pick a policy profile, and the
// buyer deserves to see what the profile actually does before a supplier
// is contacted. A profile whose numbers live only in the backend is a
// setting the user chooses blind.
//
// These are NOT plan limits — they are negotiation behaviour, not
// entitlements — so they belong here rather than in plans.js, the same
// distinction negotiation-defaults.js already draws.

/**
 * The complete move set from docs/NEGOTIATION-ENGINE.md §3. The policy
 * engine returns exactly one of these, or a review variant that is
 * deliberately NOT a move (see NEEDS_HUMAN_REVIEW below).
 */
export const MOVES = Object.freeze([
  'anchor',
  'hold',
  'concede',
  'trade',
  'bundle',
  'probe',
  'deadline_pressure',
  'escalate',
  'accept',
  'walk_away',
]);

/**
 * Not a move — an outcome. docs/NEGOTIATION-ENGINE.md is explicit that
 * "when policy can't determine a move, that's an error state for human
 * review, not a stall message." It is a distinct string (and, in the
 * policy engine, a distinct return variant) precisely so that it cannot
 * be handled by the same branch that renders a move. It is persisted to
 * policy_decisions.move so the audit trail survives, but nothing renders
 * it.
 */
export const NEEDS_HUMAN_REVIEW = 'needs_human_review';

/** Moves that hand the negotiation to a terminal state. */
export const TERMINAL_MOVES = Object.freeze(['accept', 'walk_away']);

/** Moves that move our own position and therefore write a concession_ledger row. */
export const CONCEDING_MOVES = Object.freeze(['concede', 'trade']);

/**
 * Utility is expressed in basis points against a scale where the buyer's
 * target is 10000 and the supplier's opening quote is 0. See
 * apps/api/services/policy/utility.js for why the quote is the zero point
 * rather than the walk-away.
 */
export const UTILITY_AT_TARGET_BP = 10000;
export const UTILITY_AT_QUOTE_BP = 0;

/**
 * Policy profiles.
 *
 * `boulwareExponent` is the one number that decides whether this system
 * negotiates like a veteran or like the bot the audit measured. With
 * α(t) = (t/T)^e as the fraction of concession budget spent by round t:
 * e > 1 holds firm and concedes late (Boulware), e = 1 is linear, and
 * e < 1 concedes most of the budget in the opening rounds (Conceder —
 * what docs/AUDIT.md finding N5/N6 measured in production). Every profile
 * here is > 1 by construction; a profile with e <= 1 would be a
 * regression to the behaviour this engine exists to replace, and
 * assertProfile() below refuses it.
 */
export const POLICY_PROFILES = Object.freeze({
  aggressive: Object.freeze({
    key: 'aggressive',
    name: 'Aggressive',
    description: 'Anchors far below target, concedes very late, walks away readily.',
    boulwareExponent: 5,
    // Opening anchor, as a fraction of the target-to-quote span placed
    // BELOW target (docs/NEGOTIATION-ENGINE.md: "the opening anchors
    // below target"). 2500 bp = anchor a quarter of the span past target.
    anchorBelowTargetBp: 2500,
    // Acceptance threshold decay exponent: thr(t) = floorU + (10000-floorU)*(1-t/T)^d.
    // d > 1 keeps the bar high for most of the negotiation.
    acceptanceDecayExponent: 3,
    // Never accept before this fraction of planned rounds has elapsed.
    minAcceptRoundFraction: 0.3,
    // Package utility below this is refused even when every per-issue
    // floor passes — the second of the two walk-away rules.
    walkAwayPackageUtilityBp: 1500,
    // How far below the acceptance threshold `escalate` is available.
    escalateBandBp: 800,
    // Consecutive rounds of no supplier movement before MESO fires.
    mesoAfterStallRounds: 2,
    // Rounds of no supplier movement, while we have conceded, before we
    // walk mid-negotiation. Must exceed mesoAfterStallRounds — MESO is
    // the constructive answer to a stall and gets to fire first.
    stalemateRounds: 3,
    // Second, faster route out: their offer is this far below our floor
    // in utility terms AND they are not moving. A supplier parked deep
    // below the floor is not a negotiation, and waiting for the deadline
    // to notice wastes the buyer's remaining rounds.
    hopelessGapBp: 2000,
  }),
  balanced: Object.freeze({
    key: 'balanced',
    name: 'Balanced',
    description: 'Holds firm early, softens near the deadline, trades rather than gives.',
    boulwareExponent: 3,
    anchorBelowTargetBp: 1500,
    acceptanceDecayExponent: 2,
    minAcceptRoundFraction: 0.2,
    walkAwayPackageUtilityBp: 500,
    escalateBandBp: 1000,
    mesoAfterStallRounds: 2,
    stalemateRounds: 4,
    hopelessGapBp: 3000,
  }),
  accommodating: Object.freeze({
    key: 'accommodating',
    name: 'Accommodating',
    description: 'Protects the relationship: concedes earlier, still never past the floor.',
    // Still > 1. "Accommodating" changes how early the curve softens, it
    // does NOT make the bot a Conceder — the floor and the diminishing-
    // increment rule bind identically on every profile.
    boulwareExponent: 1.6,
    anchorBelowTargetBp: 800,
    acceptanceDecayExponent: 1.4,
    minAcceptRoundFraction: 0.15,
    walkAwayPackageUtilityBp: 0,
    escalateBandBp: 1200,
    mesoAfterStallRounds: 3,
    // Slower to walk, but it still walks. "Accommodating" changes the
    // patience, not the existence of the exit.
    stalemateRounds: 6,
    hopelessGapBp: 4500,
  }),
});

export function getPolicyProfile(key) {
  return POLICY_PROFILES[key] || POLICY_PROFILES.balanced;
}

/**
 * Throws if a profile would negotiate worse than the system it replaces.
 * Called by the policy engine at decision time rather than only at config
 * time: a profile object can reach the engine from a database column, and
 * a bad value there should fail loudly instead of quietly conceding.
 */
export function assertProfile(profile) {
  if (!profile || typeof profile !== 'object') {
    throw new Error('policy profile missing');
  }
  if (!(profile.boulwareExponent > 1)) {
    throw new Error(
      `policy profile "${profile.key}" has boulwareExponent ${profile.boulwareExponent}; `
      + 'values <= 1 are Conceder strategies (docs/AUDIT.md N5/N6) and are not permitted',
    );
  }
  if (!(profile.acceptanceDecayExponent > 0)) {
    throw new Error(`policy profile "${profile.key}" has a non-positive acceptanceDecayExponent`);
  }
  if (!(profile.stalemateRounds > profile.mesoAfterStallRounds)) {
    // MESO is the constructive response to a stall: present equivalent
    // packages and see which one they reach for. A profile that walks
    // before it has tried that is abandoning a negotiation it never
    // actually tested.
    throw new Error(
      `policy profile "${profile.key}" has stalemateRounds ${profile.stalemateRounds} <= `
      + `mesoAfterStallRounds ${profile.mesoAfterStallRounds}; the bot would walk before trying MESO`,
    );
  }
  if (!(profile.hopelessGapBp >= 0)) {
    throw new Error(`policy profile "${profile.key}" has a negative hopelessGapBp`);
  }
  return profile;
}
